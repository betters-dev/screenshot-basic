# 1.3.0 - 29 Dec 2026

- Fix a failed upload leaving the screenshot queue stuck, which silently dropped every later request until the resource restarted.
- Release the screenshot queue as soon as the frame is captured, so encoding and uploading no longer delay the next screenshot.
- Encode screenshots straight from the WebGL canvas with `convertToBlob` and remove the `readPixels` / `putImageData` round trip and its buffer pool.
- Add `maxWidth` / `maxHeight` options to screenshots and video to downscale before encoding.
- Video now records at most 720p by default (override with `maxHeight`), uses a VP9 level that matches the resolution, inserts a keyframe every 2 seconds instead of every second, and drops frames when the encoder falls behind.
- Fix WebM files breaking after 65.5 seconds of recording, and EBML sizes of 127 / 16383 / 2097151 bytes being written as "unknown size".
- Build each WebM cluster in one buffer instead of copying every frame several times.
- Open the WebGL context at the first capture instead of when the resource starts, and shrink its canvas to 1x1 after about 10 seconds idle. The context stays open after that, so the next capture reuses it.
- Wait up to 1 second for a game frame after opening the context and after an idle period, so the capture is not black.
- Bind the game image once after the window stops resizing, instead of on every resize event.
- Restore the WebGL pipeline after the browser restores a lost context.
- **Behavior change:** the callback now receives `nil` when a screenshot or video fails (context lost, encoder error, no frame captured, upload error, or an upload longer than 2 minutes). Before, it was never called.
- Create the capture canvas inside the worker, so draws are no longer sent to the page compositor.
- Close every `VideoFrame` on error paths, stop feeding an encoder that has failed, and queue at most 5 frames for a slow encoder, so recording cannot fill up GPU memory.
- Keep recording when capturing one frame fails, and keep the screenshot queue moving while the page is not rendering.
- Use `https://` for the NUI callback URL.
- Build the NUI callback URL from the resource name, so callbacks also work when the resource folder is renamed.
- Downscale video frames on the GPU before encoding. The browser read every full-screen frame back to system memory and shrank it on the CPU.
- **Behavior change:** add a `format` option to `requestRecordVideoUpload`, with `'auto'` as the default. It records MP4 (H.264) when the GPU can encode it, and WebM otherwise, to cost the player as little as possible. Set `format = 'webm'` if the upload endpoint only accepts WebM.
- **Behavior change:** limit the memory a client can use. At most 4 screenshots are encoded or uploaded at once with 16 more waiting, and at most 2 videos record at once. Requests over a limit receive `nil` right away. Videos are cut at 5 minutes.
- Close an encoder that does not finish within 10 seconds, and keep at most 4 downscale canvases.
- Answer `nil` and release the Lua callback when the UI never answers, for example because it was not loaded yet.
- WebM uses VP8 instead of VP9 when the GPU cannot encode VP9, which takes 35-50% less CPU time.

# 1.2.1 - 24 Mar 2026

- Improve FiveM export compatibility by correctly handling cases where `options` is omitted and the callback is passed in its place.

# 1.2.0 - 23 Mar 2026

- Re-implement **video recording** using `WebCodecs` (`VideoEncoder`) and a custom lightweight WebM muxer (`MiniWebMMuxer`) to fully offload video processing from the main thread.
- Move the entire video encoding and muxing pipeline into the Web Worker, eliminating the need for `MediaRecorder` or `canvas.captureStream()` on the main UI thread.
- Added `ui/src/webm-muxer.ts` for efficient, low-overhead WebM container generation.
- Improved build script with a more robust string replacement for the worker blob.
- Fixed an issue where the main thread was still involved in frame-by-frame video capture.

# 1.1.1 - 22 Mar 2026

- Move image compression and HTTP uploads from main thread to Web Worker.
- Simplify main thread logic to focus on UI events and video capture orchestration.
- Implement 'u_flipY' uniform in WebGL shader for flexible coordinate handling.
- Refactor client-side Lua for improved request preparation and callback handling.
- Update build script to minify worker code and remove debug statements.
- Update documentation diagrams to reflect the new asynchronous worker flow.
- Update MediaRecorder to use 'video/webm;codecs=vp9' as default.
- additional fields for upload request.
- Fix the black screen issue after window resizing.
- Remove unused DOM elements

# 1.1.0 - 21 Mar 2026

- Implemented **video recording** functionality (`requestRecordVideoUpload`) using `MediaRecorder` and `ImageBitmap` frame transfers.
- Added `duration` option for video recording (defaults to 5 seconds).

# 1.0.2 - 21 Mar 2026

- **Completely removed Three.js**, rewriting the rendering pipeline in raw WebGL (`main.ts` / `webworker.ts`) to drastically reduce bundle size and execution time.

# 1.0.1 - 20 Mar 2026

- Updated client.lua to use JPG as the default format to support legacy systems.
- Fixed an error in client.lua.

# 1.0.0 - 20 Mar 2026

- Removed all TypeScript source files (`src/client/client.ts`, `src/server/server.ts`) and legacy typing files.
- Removed complex build configurations (`client.config.js`, `server.config.js`, `ui.config.js`).
- Updated `package.json` to focus on build/release scripts and removed legacy dependencies.
- Updated `.gitignore` to reflect the new project structure.
- Simplified `fxmanifest.lua` by removing Webpack builds, server-side logic and replace Client with Lua script.
- Heavily optimized screenshot capture using **Web Workers** and **OffscreenCanvas** for non-blocking processing.
- Implemented **zero-copy data transfers** to the worker for improved performance.
- Updated `client.lua` to use `webp` as the default encoding and improved variable scoping.
- Refactored `main.ts` for full TypeScript type safety and modernized Three.js syntax.
- Optimized window resize logic in the UI to reuse resources and prevent memory leaks.
- Implemented request queuing to handle multiple rapid screenshot requests without data loss.
- Added on-demand animation loop that only renders when requests are pending, saving GPU idle cycles.
- Reusable `OffscreenCanvas` in the Web Worker to reduce garbage collection pressure.
- Added `ArrayBuffer` recycling between worker and main thread for minimal memory allocation.
- Moved Base64 conversion into the Worker using `FileReaderSync` to fully offload the main thread.
- Simplified `ui/index.html` by removing inline styles.
- Changed build output from `dist/ui.html` to `ui.html` at project root.
- Added a new build script (`scripts/build.ts`) using Bun.
- Added a new GitHub Actions release workflow (`.github/workflows/release.yml`).
