# better screenshot-basic for FiveM

## Description

`screenshot-basic` is a high-performance resource for making screenshots of clients' game render targets using FiveM. It uses the same backing WebGL/OpenGL ES calls as the `application/x-cfx-game-view` plugin (see the code in [citizenfx/fivem](https://github.com/citizenfx/fivem/blob/b0a7cda1007dc53d2ba0f638c035c0a5d1402796/data/client/bin/d3d_rendering.cc#L248)).

Unlike the original resource, this version completely removes heavy dependencies like Three.js. It utilizes **raw WebGL** and **Web Workers** for highly optimized, non-blocking captures that operate entirely off the main UI thread.

## Performance Optimization

The screenshot capture process is heavily optimized to ensure minimal impact on game performance:

| Metric               | Before   | After   | Reduce    |
|:---------------------|:---------|:--------|:----------|
| **CPU msec Idle**    | ~0.03 ms | 0.00 ms | **100%**  |
| **Main Thread Time** | ~240 ms  | < 1 ms  | **99.5%** |
| **ui.html Size**     | ~530 KB  | < 15 KB | **97%**   |

### ✨ Features

**🎨 Rendering & Pipeline**

- **On-Demand Rendering:** The WebGL context is opened by the first screenshot or video and draws only while capturing. After about 10 seconds without work its canvas shrinks to 1x1, which frees the full-screen buffers. The context itself stays open, so the next capture reuses it.
- **Robust Request Queuing:** Rapid, concurrent screenshot requests are safely queued and captured one per frame. Up to 4 screenshots are encoded and uploaded at the same time, so one slow upload does not delay the next screenshot, and a failed upload never blocks later requests.
- **Video Recording:** High-performance video capture support (MP4/H.264 or WebM) at 30 FPS, allowing for short gameplay clips to be recorded and uploaded directly to remote endpoints. By default it picks the encoder that costs the player the least: H.264 on the GPU, or VP8 when the GPU has no encoder. Frames are downscaled on the GPU, and the encoder drops frames instead of queueing them when it falls behind.

**⚡ Threading & Memory Optimization**

- **Off-Main-Thread Processing:** All heavy image operations—including WebGL rendering, compression, encoding, and Base64 conversion—are now entirely offloaded to a dedicated Web Worker. This ensures the main UI thread remains buttery smooth during captures.
- **Worker-Owned Canvas:** The capture canvas is an `OffscreenCanvas` created inside the Web Worker. The worker captures and processes frames directly from the GPU, completely bypassing the main thread and the page compositor.
- **No Pixel Readback:** Screenshots are encoded straight from the WebGL canvas with `convertToBlob`, with no `readPixels`, `ImageData`, or `putImageData` round trip through JavaScript memory. Optional `maxWidth` / `maxHeight` downscale the image before encoding, which cuts encode time and upload size.

## Installation

1. Backup your existing `screenshot-basic` and remove it from your resources folder.
2. Download the latest release from the [GitHub Releases](https://github.com/betters-dev/screenshot-basic/releases) page.
3. Extract the contents into your server's `resources` folder.
4. Add `ensure screenshot-basic` to your `server.cfg`.

## Building the ui.html

The UI is built using [Bun](https://bun.sh/). If you modify the files in the `ui/` directory, you need to rebuild the `ui.html` file:

```bash
bun install
bun run build
```

## API

### Client

#### Limits

These keep a script that calls too often, or a slow connection, from filling up the player's memory. Over a limit, the callback receives `nil` right away.

| Limit                                         | Value                              |
|:----------------------------------------------|:-----------------------------------|
| Screenshots being encoded or uploaded at once | 4                                  |
| Screenshots waiting behind those              | 16                                 |
| Videos recording at once                      | 2                                  |
| Video duration                                | 5 minutes, longer clips are cut    |
| Upload time                                   | 2 minutes, then it counts as failed |

For repeated screenshots, request the next one from the callback of the previous one.

#### requestScreenshot(options?: any, cb: (result: string) => void)

Takes a screenshot and passes the data URI to a callback. Please don't send this through _any_ server events.

```mermaid
sequenceDiagram
    participant Lua as Client (Lua)
    participant NUI as NUI (JS)
    participant Worker as Web Worker (JS)

    Lua->>NUI: SendNUIMessage({ request })
    NUI->>Worker: postMessage({ request })
    Worker->>Worker: Render Screen to RT
    Worker->>Worker: Snapshot Canvas
    Worker->>Worker: Image Compression
    Worker->>Worker: FileReader (Base64)
    Worker-->>NUI: postMessage({ dataURI })
    NUI->>Lua: Trigger NUI Callback
    Lua->>Lua: Execute cb(dataURI)
```

Arguments:

| Argument           | Type       | Required | Default | Description                                                |
|:-------------------|:-----------|:---------|:--------|:-----------------------------------------------------------|
| **options**        | `object`   | -        | `{}`    | An object containing options.                              |
| `options.encoding` | `string`   | -        | `'jpg'` | The target image encoding (`'png'`, `'jpg'`, or `'webp'`). |
| `options.quality`  | `number`   | -        | `0.92`  | The quality for lossy encoders (0.0 to 1.0).               |
| `options.headers`  | `object`   | -        | `{}`    | HTTP headers to send to the internal callback.             |
| `options.maxWidth` | `number`   | -        | -       | Downscale the image to at most this width, keeping aspect. |
| `options.maxHeight`| `number`   | -        | -       | Downscale the image to at most this height, keeping aspect.|
| **cb**             | `function` | Yes      | -       | A callback invoked with the `base64` data URI, or `nil` if the capture failed. |

Example:

```lua
exports['screenshot-basic']:requestScreenshot(function(dataURI)
    TriggerEvent('chat:addMessage', { template = '<img src="{0}" style="max-width: 300px;" />', args = { dataURI } })
end)
```

#### requestScreenshotUpload(url: string, field: string, options?: any, cb: (result: string) => void)

Takes a screenshot and uploads it as a file (`multipart/form-data`) to a remote HTTP URL.

```mermaid
sequenceDiagram
    participant Lua as Client (Lua)
    participant NUI as NUI (JS)
    participant Worker as Web Worker (JS)
    participant Server as Remote Server

    Lua->>NUI: SendNUIMessage({ request })
    NUI->>Worker: postMessage({ request })
    Worker->>Worker: Render Screen to RT
    Worker->>Worker: Snapshot Canvas
    Worker->>Worker: Image Compression
    Worker->>Server: fetch(POST multipart/form-data)
    Server-->>Worker: HTTP 200 (Response)
    Worker-->>NUI: postMessage({ taskId })
    NUI->>Lua: Trigger NUI Callback
    Lua->>Lua: Execute cb(responseText)
```

Arguments:

| Argument           | Type       | Required | Default | Description                                                          |
|:-------------------|:-----------|:---------|:--------|:---------------------------------------------------------------------|
| **url**            | `string`   | Yes      | -       | The URL to a file upload handler.                                    |
| **field**          | `string`   | Yes      | -       | The name for the form field to add the file to.                      |
| **options**        | `object`   | -        | `{}`    | An object containing options.                                        |
| `options.encoding` | `string`   | -        | `'jpg'` | The target image encoding (`'png'`, `'jpg'`, or `'webp'`).           |
| `options.quality`  | `number`   | -        | `0.92`  | The quality for lossy encoders (0.0 to 1.0).                         |
| `options.headers`  | `object`   | -        | `{}`    | HTTP headers to include in the upload request.                       |
| `options.fields`   | `object`   | -        | `{}`    | Additional form fields to include in the `multipart/form-data` body. |
| `options.maxWidth` | `number`   | -        | -       | Downscale the image to at most this width, keeping aspect ratio.     |
| `options.maxHeight`| `number`   | -        | -       | Downscale the image to at most this height, keeping aspect ratio.    |
| **cb**             | `function` | Yes      | -       | A callback invoked with the remote server response, or `nil` if the capture or upload failed. |

Example:

```lua
exports['screenshot-basic']:requestScreenshotUpload('https://discord.com/api/webhooks/...', 'files[]', function(responseText)
    if not responseText then return end -- capture or upload failed
    local data = json.decode(responseText)
    TriggerEvent('chat:addMessage', { template = '<img src="{0}" style="max-width: 300px;" />', args = { data.attachments[1].url } })
end)
```

#### requestRecordVideoUpload(url: string, field: string, options?: any, cb: (result: string) => void)

Takes a short video recording of the game and uploads it to a remote HTTP URL.

```mermaid
sequenceDiagram
    participant Lua as Client (Lua)
    participant NUI as NUI (JS)
    participant Worker as Web Worker (JS)
    participant Server as Remote Server

    Lua->>NUI: SendNUIMessage({ request: recordVideo })
    NUI->>Worker: postMessage({ type: start_video })
    loop Video Capture (WebCodecs)
        Worker->>Worker: Render Frame (WebGL)
        Worker->>Worker: videoEncoder.encode(frame)
    end
    Worker->>Worker: duration elapsed
    Worker->>Worker: videoEncoder.flush()
    Worker->>Worker: muxer.finalize() (Blob)
    Worker->>Server: fetch(POST multipart/form-data video.webm / video.mp4)
    Server-->>Worker: HTTP 200 (Response)
    Worker-->>NUI: postMessage({ type: video_uploaded })
    NUI->>Lua: Trigger NUI Callback
    Lua->>Lua: Execute cb(responseText)
```

Arguments:

| Argument           | Type       | Required | Default | Description                                                          |
|:-------------------|:-----------|:---------|:--------|:---------------------------------------------------------------------|
| **url**            | `string`   | Yes      | -       | The URL to a file upload handler.                                    |
| **field**          | `string`   | Yes      | -       | The name for the form field to add the file to.                      |
| **options**        | `object`   | -        | `{}`    | An object containing options.                                        |
| `options.duration` | `number`   | -        | `5000`  | The duration of the recording in milliseconds, at most `300000`.     |
| `options.format`   | `string`   | -        | `'auto'`| The video format: `'auto'`, `'webm'` or `'mp4'`. See below.          |
| `options.maxWidth` | `number`   | -        | -       | Downscale the video to at most this width, keeping aspect ratio.     |
| `options.maxHeight`| `number`   | -        | `720`   | Downscale the video to at most this height, keeping aspect ratio.    |
| `options.headers`  | `object`   | -        | `{}`    | HTTP headers to include in the upload request.                       |
| `options.fields`   | `object`   | -        | `{}`    | Additional form fields to include in the `multipart/form-data` body. |
| **cb**             | `function` | Yes      | -       | A callback invoked with the remote server response, or `nil` if the capture or upload failed. |

| `format`           | Records                                                                              |
|:-------------------|:-------------------------------------------------------------------------------------|
| `'auto'` (default) | MP4 (H.264) when the GPU can encode it, otherwise WebM. The lowest cost for the player. |
| `'mp4'`            | MP4 (H.264), on the CPU if needed. WebM only if the client cannot encode H.264 at all. |
| `'webm'`           | Always WebM: VP9 when the GPU can encode it, otherwise VP8.                          |

With `'auto'` and `'mp4'` the upload endpoint must accept both formats. It can tell them apart by the file name (`video.mp4` / `video.webm`) or the content type. Use `'webm'` if it only accepts WebM. MP4 records at 2 Mbps and WebM at 1 Mbps.

Example:

```lua
exports['screenshot-basic']:requestRecordVideoUpload('https://discord.com/api/webhooks/...', 'files[]', {
    duration = 3000
}, function(responseText)
    if not responseText then return end -- capture or upload failed
    local data = json.decode(responseText)
    TriggerEvent('chat:addMessage', { template = '<video controls src="{0}" style="max-width: 300px;" />', args = { data.attachments[1].url } })
end)
```
