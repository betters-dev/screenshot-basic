import { Mp4Muxer } from "./mp4";
import { WebCodecMuxer } from "./webcodec";

interface WorkerRequest {
  taskId: string;
  encoding: string;
  quality: number;
  targetURL: string;
  resultURL?: string;
  targetField?: string;
  headers?: Record<string, string>;
  correlation?: string;
  fields?: Record<string, string>;
  maxWidth?: number;
  maxHeight?: number;
  duration?: number;
  format?: "auto" | "webm" | "mp4";
}

let gl: WebGLRenderingContext | null = null;
let canvas: OffscreenCanvas | null = null;
let tex: WebGLTexture | null = null;
let captureWidth = 0;
let captureHeight = 0;
let contextLossCount = 0;
let gameFrameReady = false;
let gameFrameDeadline = 0;
/** When the window last changed size, until the game image is bound again. */
let resizedAt: number | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

const requestQueue: WorkerRequest[] = [];
let isProcessing = false;
let pendingCaptures = 0;
let activeScreenshots = 0;

// A screenshot is active from its capture until its upload has ended, and holds
// a full-screen image or an encoded file all that time. Without a limit a slow
// upload lets them pile up. client.lua derives its own timeout from these.
const MAX_ACTIVE_SCREENSHOTS = 4;
const MAX_QUEUED_SCREENSHOTS = 16;

// The context opens at the first capture and then stays open. FiveM never frees
// the memory of a game image binding (about 8 MB at 1600x900), not even when the
// texture is deleted, so opening a context per capture leaks. While idle only
// the canvas shrinks. The delay lets a burst share one full-size canvas.
const CANVAS_IDLE_MS = 10_000;

// Each binding costs that memory, and dragging a window edge sends many resizes.
// The game also needs a moment to create its image in the new size.
const RESIZE_SETTLE_MS = 250;

const GAME_FRAME_TIMEOUT_MS = 1_000;
const FRAME_POLL_MS = 16;
const LOST_CONTEXT_POLL_MS = 250;
const PROBE_SIZE = 16;

// Without a limit a stalled request holds the encoded file, and the Lua
// callback, until the connection gives up. Long enough for a slow upstream.
const UPLOAD_TIMEOUT_MS = 120_000;
const CALLBACK_TIMEOUT_MS = 5_000;

const VIDEO_FPS = 30;
const VIDEO_KEYFRAME_INTERVAL = VIDEO_FPS * 2;
const VIDEO_DEFAULT_MAX_HEIGHT = 720;
// Every queued frame holds a GPU buffer, so keep this small.
const VIDEO_MAX_ENCODE_QUEUE = 4;
const VIDEO_MAX_RECORDINGS = 2;
// The whole clip stays in memory until it is uploaded. client.lua has the same limit.
const VIDEO_MAX_DURATION_MS = 5 * 60_000;
const VIDEO_FLUSH_TIMEOUT_MS = 10_000;

interface RecordingSession {
  taskId: string;
  videoEncoder: VideoEncoder;
  muxer: WebCodecMuxer | Mp4Muxer;
  width: number;
  height: number;
  frameCount: number;
  recordingStartTime: number;
  expectedNextFrameTime: number;
}

const activeRecordings = new Map<string, RecordingSession>();
let recordingLoopRunning = false;
/** Recordings from request to closed encoder, so it also counts those still starting. */
let openRecordings = 0;

// By size, so a screenshot during a recording does not rebuild the recording's
// canvas on every frame. Least recently used first.
const MAX_SCALED_CANVASES = 4;
const scaledCanvases = new Map<string, OffscreenCanvasRenderingContext2D>();

const vsSource = `
    attribute vec2 a_position;
    attribute vec2 a_texcoord;
    varying vec2 vUv;

    void main() {
        vUv = a_texcoord;
        gl_Position = vec4(a_position, 0.0, 1.0);
    }
`;

const fsSource = `
    precision mediump float;
    varying vec2 vUv;
    uniform sampler2D tDiffuse;

    void main() {
        gl_FragColor = texture2D(tDiffuse, vUv);
    }
`;

function setupWebGL() {
  if (!gl) return;

  const makeShader = (type: number, src: string) => {
    const shader = gl!.createShader(type);
    if (!shader) return null;
    gl!.shaderSource(shader, src);
    gl!.compileShader(shader);

    if (!gl!.getShaderParameter(shader, gl!.COMPILE_STATUS)) {
      throw new Error(gl!.getShaderInfoLog(shader)!);
    }
    return shader;
  };

  const vertexShader = makeShader(gl.VERTEX_SHADER, vsSource);
  const fragmentShader = makeShader(gl.FRAGMENT_SHADER, fsSource);

  const program = gl.createProgram();
  if (!program || !vertexShader || !fragmentShader) return;

  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);
  gl.useProgram(program);

  tex = gl.createTexture();
  const texPixels = new Uint8Array([0, 0, 0, 0]);

  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, texPixels);

  gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);

  bindGameImage(gl);

  const vertexBuff = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuff);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

  const texBuff = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, texBuff);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);

  const vloc = gl.getAttribLocation(program, "a_position");
  gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuff);
  gl.vertexAttribPointer(vloc, 2, gl.FLOAT, false, 0, 0);
  gl.enableVertexAttribArray(vloc);

  const tloc = gl.getAttribLocation(program, "a_texcoord");
  gl.bindBuffer(gl.ARRAY_BUFFER, texBuff);
  gl.vertexAttribPointer(tloc, 2, gl.FLOAT, false, 0, 0);
  gl.enableVertexAttribArray(tloc);

  gl.uniform1i(gl.getUniformLocation(program, "tDiffuse"), 0);
}

/**
 * Asks FiveM to put the game image into the bound texture: it looks for exactly
 * this sequence. Never call it per capture, see CANVAS_IDLE_MS.
 */
function bindGameImage(gl: WebGLRenderingContext) {
  gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
  gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);

  gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  resizedAt = null;
}

/** Opens the capture context if there is none yet. False if it cannot. */
function openContext(): boolean {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(shrinkCanvas, CANVAS_IDLE_MS);
  if (gl) return true;

  // Created here, not transferred from a DOM canvas: a transferred canvas
  // sends every draw to the compositor, and this one is never shown. For the
  // same reason desynchronized, which allocates a swap chain, stays off.
  const opened = new OffscreenCanvas(captureWidth, captureHeight);
  // preserveDrawingBuffer is off: every copy of the canvas is taken in the same
  // task as its drawArrays, so the buffer never needs to outlive it.
  gl = opened.getContext("webgl", {
    antialias: false,
    depth: false,
    stencil: false,
    alpha: false,
    failIfMajorPerformanceCaveat: false,
    preserveDrawingBuffer: false,
  });
  if (!gl) return false;
  canvas = opened;

  // preventDefault lets the browser restore a context the GPU process dropped.
  // The restored one has no program, texture or buffers, so build them again.
  // A closed canvas must stay lost.
  opened.addEventListener("webglcontextlost", (event) => {
    if (canvas !== opened) return;
    event.preventDefault();
    contextLossCount++;
    // The 2d canvases live on the same GPU process.
    scaledCanvases.clear();
  });
  opened.addEventListener("webglcontextrestored", () => {
    if (canvas !== opened) return;
    try {
      setupWebGL();
      awaitGameFrame();
    } catch (e) {
      console.error("WebGL setup failed after a restore", e);
      closeContext();
    }
  });

  try {
    setupWebGL();
  } catch (e) {
    console.error("WebGL setup failed", e);
    closeContext();
    return false;
  }
  awaitGameFrame();
  return true;
}

/** Frees the full-screen buffers while idle. hasGameFrame brings the size back. */
function shrinkCanvas() {
  const busy = isProcessing || requestQueue.length > 0 || pendingCaptures > 0 || activeRecordings.size > 0;
  // A lost context is left to the browser, which is restoring it.
  if (busy || gl?.isContextLost()) {
    idleTimer = setTimeout(shrinkCanvas, CANVAS_IDLE_MS);
    return;
  }
  scaledCanvases.clear();
  if (!canvas) return;
  canvas.width = 1;
  canvas.height = 1;
}

/** Only for a context that failed to set up. */
function closeContext() {
  const closing = gl;
  const texture = tex;
  // Cleared first, so the lost event of this canvas is ignored.
  gl = null;
  canvas = null;
  tex = null;
  scaledCanvases.clear();

  if (!closing || closing.isContextLost()) return;
  // FiveM drops its handle on the game image when the texture is deleted, not
  // when the context goes away. readPixels waits until the delete has run.
  closing.deleteTexture(texture);
  closing.readPixels(0, 0, 1, 1, closing.RGBA, closing.UNSIGNED_BYTE, new Uint8Array(4));
  // An intentional loss frees the GPU memory now and is not logged.
  closing.getExtension("WEBGL_lose_context")?.loseContext();
}

function awaitGameFrame() {
  gameFrameReady = false;
  gameFrameDeadline = performance.now() + GAME_FRAME_TIMEOUT_MS;
}

/**
 * Gets the canvas ready to capture, and tells whether it is. FiveM starts copying
 * the game image only once a texture asks for it, so a new context can be black
 * for the first frames. Gives up at the deadline, because the game itself can be
 * black (loading, fades).
 */
function hasGameFrame(): boolean {
  if (!gl || !canvas) return true;

  if (resizedAt !== null) {
    if (performance.now() - resizedAt < RESIZE_SETTLE_MS) return false;
    bindGameImage(gl);
    awaitGameFrame();
  }
  if (canvas.width !== captureWidth || canvas.height !== captureHeight) {
    canvas.width = captureWidth;
    canvas.height = captureHeight;
    gl.viewport(0, 0, captureWidth, captureHeight);
    awaitGameFrame();
  }
  if (gameFrameReady) return true;

  const pixels = new Uint8Array(PROBE_SIZE * PROBE_SIZE * 4);
  gl.viewport(0, 0, PROBE_SIZE, PROBE_SIZE);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.readPixels(0, 0, PROBE_SIZE, PROBE_SIZE, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  gl.viewport(0, 0, canvas.width, canvas.height);

  // Alpha is always 255 on this canvas; only the colors tell.
  gameFrameReady = pixels.some((value, i) => i % 4 !== 3 && value !== 0) || performance.now() >= gameFrameDeadline;
  return gameFrameReady;
}

interface CaptureContext {
  gl: WebGLRenderingContext;
  canvas: OffscreenCanvas;
}

async function openReadyContext(): Promise<CaptureContext> {
  if (!openContext() || gl?.isContextLost()) throw new Error("WebGL context unavailable");

  while (!hasGameFrame()) {
    await new Promise((resolve) => setTimeout(resolve, FRAME_POLL_MS));
  }

  if (!gl || !canvas) throw new Error("WebGL context closed while waiting for a game frame");
  return { gl, canvas };
}

async function processQueue() {
  if (isProcessing || activeScreenshots >= MAX_ACTIVE_SCREENSHOTS) return;
  const req = requestQueue.shift();
  if (!req) return;
  isProcessing = true;
  activeScreenshots++;

  let capture: Promise<Blob>;
  try {
    capture = captureScreenshot(await openReadyContext(), req);
  } catch (e) {
    capture = Promise.reject(e);
  }

  // Not awaited: the queue waits for the capture, and for encoding and upload
  // only once too many are active.
  void finishScreenshot(req, capture).finally(() => {
    activeScreenshots--;
    void processQueue();
  });

  isProcessing = false;
  // Not requestAnimationFrame: in a worker it waits for frames from the GPU
  // process, which stop while the page is hidden or that process restarts.
  if (requestQueue.length > 0) {
    setTimeout(processQueue, FRAME_POLL_MS);
  }
}

function fitSize(width: number, height: number, maxWidth?: number, maxHeight?: number) {
  const limit = (max: number | undefined, size: number) => (typeof max === "number" && max > 0 ? max / size : 1);
  const scale = Math.min(1, limit(maxWidth, width), limit(maxHeight, height));

  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

async function captureScreenshot({ gl, canvas }: CaptureContext, req: WorkerRequest): Promise<Blob> {
  const lossesBefore = contextLossCount;
  pendingCaptures++;

  try {
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    const blob = await encodeCanvas(canvas, req);

    // A context lost during the capture leaves the image blank. The browser
    // reports that loss in a later task, so check after the await; the count
    // also catches a context already restored by now.
    if (gl.isContextLost() || contextLossCount !== lossesBefore) {
      throw new Error("WebGL context lost during capture");
    }
    return blob;
  } finally {
    pendingCaptures--;
  }
}

/** Resizes on the GPU. Returns the source itself when it already has that size. */
function scaleCanvas(source: OffscreenCanvas, width: number, height: number, quality: ImageSmoothingQuality) {
  if (width === source.width && height === source.height) return source;

  const key = `${width}x${height}`;
  const ctx = scaledCanvases.get(key) ?? new OffscreenCanvas(width, height).getContext("2d", { alpha: false });
  if (!ctx) throw new Error("2d context unavailable");

  scaledCanvases.delete(key);
  scaledCanvases.set(key, ctx);
  for (const oldest of scaledCanvases.keys()) {
    if (scaledCanvases.size <= MAX_SCALED_CANVASES) break;
    scaledCanvases.delete(oldest);
  }

  ctx.imageSmoothingQuality = quality;
  ctx.drawImage(source, 0, 0, width, height);
  return ctx.canvas;
}

// convertToBlob and drawImage copy the canvas synchronously, so the next draw cannot overwrite this capture.
async function encodeCanvas(source: OffscreenCanvas, req: WorkerRequest): Promise<Blob> {
  let type = "image/png";
  if (req.encoding === "jpg") type = "image/jpeg";
  else if (req.encoding === "webp") type = "image/webp";

  const options = { type, quality: req.quality || 0.92 };
  const { width, height } = fitSize(source.width, source.height, req.maxWidth, req.maxHeight);

  return scaleCanvas(source, width, height, "high").convertToBlob(options);
}

async function finishScreenshot(req: WorkerRequest, capture: Promise<Blob>) {
  try {
    await deliver(req, await capture, `screenshot.${req.encoding}`);
  } catch (e) {
    console.error(`Screenshot task ${req.taskId} failed`, e);
    notifyFailure(req);
  }

  self.postMessage({ taskId: req.taskId, type: "screenshot_done" });
}

function postResult(url: string, req: WorkerRequest, data: string | null) {
  fetch(url, {
    method: "POST",
    mode: "cors",
    body: JSON.stringify({ data, id: req.correlation }),
    signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
  }).catch((e) => console.error(`Failed to answer task ${req.taskId}`, e));
}

/** Answers the Lua callback with nil, or it would wait forever. */
function notifyFailure(req: WorkerRequest) {
  // Without a resultURL the image itself goes to the callback, at targetURL.
  postResult(req.resultURL ?? req.targetURL, req, null);
}

async function upload(req: WorkerRequest, body: BodyInit) {
  const response = await fetch(req.targetURL, {
    method: "POST",
    mode: "cors",
    headers: req.headers,
    body,
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });

  const text = await response.text();
  if (req.resultURL) postResult(req.resultURL, req, text);
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function deliver(req: WorkerRequest, blob: Blob, filename: string) {
  if (req.targetField) {
    const formData = new FormData();
    formData.append(req.targetField, blob, filename);

    if (req.fields) {
      for (const [key, value] of Object.entries(req.fields)) {
        formData.append(key, value);
      }
    }

    await upload(req, formData);
  } else {
    const dataUrl = await blobToBase64(blob);
    await upload(req, JSON.stringify({ data: dataUrl, id: req.correlation }));
  }
}

function startRecordingLoop() {
  if (recordingLoopRunning) return;
  recordingLoopRunning = true;
  recordingTick();
}

function recordingTick() {
  if (activeRecordings.size === 0 || !gl || !canvas) {
    recordingLoopRunning = false;
    return;
  }

  let delay = LOST_CONTEXT_POLL_MS;
  try {
    // While the context is lost the canvas has no frames; wait for the restore.
    if (!gl.isContextLost()) {
      if (hasGameFrame()) {
        captureVideoFrame({ gl, canvas }, performance.now());
        const nextTime = Math.min(...Array.from(activeRecordings.values()).map((s) => s.expectedNextFrameTime));
        delay = Math.max(0, nextTime - performance.now());
      } else {
        delay = FRAME_POLL_MS;
      }
    }
  } catch (e) {
    // Keep ticking: a loop that died would leave its recordings without frames.
    console.error("Failed to capture a video frame", e);
  }
  setTimeout(recordingTick, delay);
}

/** Hands one game frame to every recording that is due. */
function captureVideoFrame({ gl, canvas }: CaptureContext, now: number) {
  const frameInterval = 1000 / VIDEO_FPS;
  const due: RecordingSession[] = [];

  for (const session of activeRecordings.values()) {
    if (now < session.expectedNextFrameTime) continue;

    session.expectedNextFrameTime += frameInterval;
    if (now > session.expectedNextFrameTime + frameInterval) {
      session.expectedNextFrameTime = now;
    }

    // Drop the frame when the encoder has died or falls behind, instead of queueing it.
    const { state, encodeQueueSize } = session.videoEncoder;
    if (state !== "closed" && encodeQueueSize <= VIDEO_MAX_ENCODE_QUEUE) due.push(session);
  }
  if (due.length === 0) return;

  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

  for (const session of due) {
    let frame: VideoFrame | null = null;
    try {
      // Given a full-screen frame, Chromium reads all of it back to system memory
      // and shrinks it on the CPU. This also keeps the size when the window changes.
      const scaled = scaleCanvas(canvas, session.width, session.height, "medium");
      frame = new VideoFrame(scaled, { timestamp: (now - session.recordingStartTime) * 1000 });
      session.videoEncoder.encode(frame, { keyFrame: session.frameCount % VIDEO_KEYFRAME_INTERVAL === 0 });
      session.frameCount++;
    } catch (e) {
      console.error(`Failed to encode video frame for task ${session.taskId}`, e);
    } finally {
      // A VideoFrame holds its GPU buffer until close(); GC does not see that
      // memory, so a frame missed on an error path fills up the GPU.
      frame?.close();
    }
  }
}

function vp9Codec(width: number, height: number) {
  const pixels = width * height;
  const level = pixels <= 983_040 ? "31" : pixels <= 2_228_224 ? "41" : pixels <= 8_912_896 ? "51" : "61";
  return `vp09.00.${level}.08`;
}

function h264Level(width: number, height: number) {
  const macroblocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  return macroblocks <= 3_600 ? "1f" : macroblocks <= 8_192 ? "28" : macroblocks <= 36_864 ? "33" : "3c";
}

async function isEncoderSupported(config: VideoEncoderConfig): Promise<boolean> {
  try {
    return (await VideoEncoder.isConfigSupported(config)).supported === true;
  } catch {
    return false;
  }
}

interface VideoPlan {
  codec: "h264" | "vp8" | "vp9";
  config: VideoEncoderConfig;
}

/**
 * Picks the codec that costs the player the least. Measured at 720p with
 * Chromium's encoder settings, CPU time per frame: H.264 on the GPU about 1 ms,
 * VP8 4-6 ms, VP9 8-9 ms.
 *
 * The GPU is only asked for in the support check. The returned config leaves
 * the choice open, so Chromium moves to the CPU if the GPU encoder fails to start.
 */
async function pickVideoPlan(format: WorkerRequest["format"], width: number, height: number): Promise<VideoPlan> {
  const base = {
    width,
    height,
    framerate: VIDEO_FPS,
    latencyMode: "realtime", // no B-frames, which Mp4Muxer does not handle
  } as const;
  const hasGpuEncoder = (config: VideoEncoderConfig) =>
    isEncoderSupported({ ...config, hardwareAcceleration: "prefer-hardware" });

  if (format !== "webm") {
    const h264 = (profile: string): VideoEncoderConfig => ({
      ...base,
      codec: `avc1.${profile}${h264Level(width, height)}`,
      // H.264 needs more bits than VP9 for the same picture.
      bitrate: 2_000_000,
      avc: { format: "avc" },
    });
    const high = h264("6400");
    const baseline = h264("42e0");

    if (await hasGpuEncoder(high)) return { codec: "h264", config: high };
    if (await hasGpuEncoder(baseline)) return { codec: "h264", config: baseline };
    if (format === "mp4" && (await isEncoderSupported(baseline))) return { codec: "h264", config: baseline };
  }

  const vp9: VideoEncoderConfig = { ...base, codec: vp9Codec(width, height), bitrate: 1_000_000 };
  if (await hasGpuEncoder(vp9)) return { codec: "vp9", config: vp9 };
  return { codec: "vp8", config: { ...base, codec: "vp8", bitrate: 1_000_000 } };
}

async function startRecording(req: WorkerRequest) {
  const { canvas } = await openReadyContext();

  const taskId = req.taskId;
  const fitted = fitSize(canvas.width, canvas.height, req.maxWidth, req.maxHeight ?? VIDEO_DEFAULT_MAX_HEIGHT);
  // Every codec encodes 4:2:0, which needs even dimensions.
  const width = Math.max(2, fitted.width & ~1);
  const height = Math.max(2, fitted.height & ~1);

  const { codec, config } = await pickVideoPlan(req.format, width, height);
  const sessionMuxer =
    codec === "h264" ? new Mp4Muxer({ width, height, fps: VIDEO_FPS }) : new WebCodecMuxer({ width, height, codec });

  const sessionVideoEncoder = new VideoEncoder({
    output: (chunk, metadata) => {
      sessionMuxer.addVideoChunk(chunk, metadata);
    },
    error: (e) => console.error(`VideoEncoder error for task ${taskId}:`, e),
  });

  sessionVideoEncoder.configure(config);

  const now = performance.now();
  const session: RecordingSession = {
    taskId,
    videoEncoder: sessionVideoEncoder,
    muxer: sessionMuxer,
    width,
    height,
    frameCount: 0,
    recordingStartTime: now,
    expectedNextFrameTime: now,
  };

  activeRecordings.set(taskId, session);
  startRecordingLoop();

  // Timed from here rather than from the request, so encoder setup does not shorten the clip.
  setTimeout(() => stopRecording(req, session), Math.min(req.duration || 5000, VIDEO_MAX_DURATION_MS));
}

/** Rejects when the encoder does not finish in time, as one stuck on the GPU never does. */
async function flushEncoder(encoder: VideoEncoder) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The encoder did not finish in time")), VIDEO_FLUSH_TIMEOUT_MS);
  });

  try {
    await Promise.race([encoder.flush(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function stopRecording(request: WorkerRequest, session: RecordingSession) {
  activeRecordings.delete(request.taskId);

  try {
    try {
      await flushEncoder(session.videoEncoder);
    } finally {
      openRecordings--;
      // An encoder that failed has closed itself, and closing it again throws.
      if (session.videoEncoder.state !== "closed") session.videoEncoder.close();
    }
    if (session.frameCount === 0) throw new Error("No frame was captured");

    await deliver(request, session.muxer.finalize(), session.muxer.filename);
  } catch (e) {
    console.error(`Video task ${request.taskId} failed`, e);
    notifyFailure(request);
  }

  self.postMessage({ type: "video_uploaded", taskId: request.taskId });
}

self.onmessage = (e: MessageEvent) => {
  const { type, payload } = e.data;

  if (type === "init") {
    captureWidth = payload.width;
    captureHeight = payload.height;
  } else if (type === "resize") {
    captureWidth = payload.width;
    captureHeight = payload.height;
    // The game makes a new image for the new size, and the old one stays black.
    // hasGameFrame binds it before the next capture.
    if (gl) resizedAt = performance.now();
  } else if (type === "request") {
    if (requestQueue.length >= MAX_QUEUED_SCREENSHOTS) {
      void finishScreenshot(payload, Promise.reject(new Error("Too many screenshots are waiting")));
      return;
    }
    requestQueue.push(payload);
    void processQueue();
  } else if (type === "start_video") {
    const failToStart = (e: unknown) => {
      console.error(`Failed to start video task ${payload.taskId}`, e);
      notifyFailure(payload);
      self.postMessage({ type: "video_uploaded", taskId: payload.taskId });
    };

    if (openRecordings >= VIDEO_MAX_RECORDINGS) {
      failToStart(new Error("Too many recordings are running"));
      return;
    }
    openRecordings++;
    startRecording(payload).catch((e) => {
      openRecordings--;
      failToStart(e);
    });
  }
};
