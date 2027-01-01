# Hybrid ray tracing for three.js WebGPURenderer

[Status and reason values](../docs/HYBRID-REFERENCE.md) · [Shared GPU services](../gpu/README.md) · [Sample](sample/hybrid.ts)

![Solar orrery, neon circuit, porcelain gallery and Kaleido. Shadow maps on the left and matched hybrid lighting on the right.](../docs/images/hybrid-comparison.jpg)

Three.js r188 draws the main image, evaluates TSL and runs post-processing. A native compute pass uses hardware ray queries to supply shadows, ambient occlusion, indirect diffuse light and reflections. The path tracer and the hybrid host share wgpu 31, triangle acceleration structures, several shading functions and reconstruction providers. Hybrid keeps the three.js render loop.

[Nightline 04](sample/nightline.ts) uses a standard Three.js render pipeline, two output textures, bloom, shadow nodes and material-local lights.

## Run the examples

Use Node 24, a Rust compiler that supports this workspace and a current GPU driver. The measured desktop target is Windows x64, MSVC Build Tools with Desktop development with C++, and Vulkan. On Linux the sample uses X11 and the JavaScriptCore GTK development package. On macOS it uses the system JavaScriptCore.

```sh
npm ci
npm run build:hybrid
./out/hybrid/threert-hybrid
```

On Windows, open `out\hybrid\threert-hybrid.exe`. The [development host](../tools/windows-jsc.ts) downloads the WebKit revision pinned by playwright-core into `out/windows` once, builds an import library with `dumpbin` and `lib`, then copies JavaScriptCore and ICU DLLs alongside the executable. Set `THREERT_JSC_DIR` to a compatible directory with those DLLs to reuse an existing build. Keep the JS bundles, assets and libraries with the executable. The x64 host and JavaScriptCore also import the Microsoft C++ runtime. Install the [Visual C++ Redistributable for x64](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist) if Windows reports a missing MSVCP140 or VCRUNTIME140 library. Review runtime servicing and redistribution requirements before shipping an application.

The default window opens the circuit at 1280 × 800. To open the orrery, run `./out/hybrid/threert-hybrid --scene orrery --size 1920x1080 --live --ray-scale 0.5`. The startup line includes `hardware ray queries: true` when the native extension is enabled. Set `THREERT_HWRT=0` to test fallback to the ordinary three.js draw. The window title identifies the active mode. The bundled demos support resizing.

To test a specific desktop device, set `WGPU_ADAPTER_NAME` to part of its name and optionally set `WGPU_BACKEND` to `vulkan` or `dx12` on Windows. On DirectX 12, rays also need `dxcompiler.dll` next to the executable. [The build of the Windows client](../windows/build.ts) names the release that it takes this file from. An explicit device stays selected even if it lacks ray queries. Check the startup line for the actual adapter and feature status. Clear both variables to restore automatic selection. The hybrid desktop application asks wgpu to use smaller memory blocks for its persistent HDR and history textures.

On Windows the script heap may grow to about twice what the page keeps before JavaScriptCore collects all of it. The engine's own rule for computers with 16 GB of memory or more is close to four times. A value of `JSC_aggressiveHeapThresholdInMB` in the environment takes the place of ours.

| Keys | Action |
| --- | --- |
| 1, 2, 3, 4, 5 | Neon circuit, porcelain gallery, Kaleido, original TSL studio, solar orrery |
| A / D or ← / →, W or ↑ | Steer and boost on the circuit, orbit and zoom in the orrery |
| P | Freeze the simulation for a matched comparison |
| Space | Switch between tracing and the selected raster baseline |
| M | Select and display either plain raster or three.js shadow maps |
| Q | Switch ray grid width and height between full and half |
| F8 | Cycle hardware, screen-first and hit-reuse reflections |
| F9 | Cycle fixed, adaptive and Sobol sampling independently of the reflection path |
| F | Switch the studio floor and camera |
| Esc | Close the window |

The [studio](sample/studio.ts) shares the original WebGPU knot, TSL materials and four-frame reference pose. The [gallery](sample/demos/gallery.ts) loads the repository’s [CC0 Horse Statue 01 by Rico Cilliers](../showcase/museum/CREDITS.md) with GLTFLoader, its maps and its original morph. [Kaleido](sample/demos/kaleido.ts) reuses the [game timeline](../games/kaleido/sim.ts) for 288 orbs. The [circuit](sample/demos/circuit.ts) keeps the rails and lights instanced. Add `--merged` to test merging rigid groups by material with the same geometry. The [orrery](sample/demos/orrery.ts) uses a procedural sun, orbiting planets, glass, animated rings and a reflective floor. Camera, exposure and bloom are held fixed between comparison methods.

### Animated geometry and surface coverage

[Astral Tide](sample/astral-tide.ts) is a standalone three.js application. The whale uses a traveling vertex wave and wireframe, the shoal uses per-instance attributes and independent material groups, and the glints use a fragment cutout and RGB blending. Use `1`–`3` to change views, arrow keys to orbit, Space to pulse, `P` to pause and `R` to reset.

```sh
node cli/threert.ts build webgpu/sample/astral-tide.ts --renderer hybrid --out out/astral --quality medium --render-scale 1 --effects world --ray-sampling sobol --reflection-samples 4 --denoiser temporal
```

## Package an existing source entry

New applications can [construct HybridRenderer](../packages/three/README.md#hybrid-ray-tracing-for-webgpurenderer) directly. Both entry styles use the same native window and renderer.

```sh
node cli/threert.ts build --renderer hybrid --entry webgpu/sample/circuit-app.ts --quality medium --out out/hybrid-app
./out/hybrid-app/threert-hybrid --window --size 1920x1080
```

The [browser-style example](sample/circuit-app.ts) imports `WebGPURenderer` from `three/webgpu`, appends the default canvas, awaits initialization, listens for keyboard and resize events, and runs `setAnimationLoop`. Its source has no ThreeRT calls. A project with a `threert.json` manifest can provide `entry` and `assets` there. Explicit paths are also supported.

```sh
node cli/threert.ts build desktop --renderer hybrid --project ../my-game --entry src/main.ts --assets assets --quality medium
```

Entry and asset paths are relative to the project. The CLI defaults to `.threert/desktop` under the project, with a separate `desktop-vendor` directory for opted-in SDKs. An explicit `--out` is relative to the shell's current directory. A JS-only build refreshes the bundles for a previously built host. The alternate command `npm run build:hybrid -- --entry webgpu/sample/circuit-app.ts` uses `out/hybrid-app`.

The desktop build uses `--bundler auto`. A project declaring Vite as a dependency or dev dependency and providing a Vite config or a `vite build` script runs its own installed Vite in production mode. Use this with trusted projects only. The config and plugins execute as local code. Choose `--bundler esbuild` to skip them, or `--bundler vite` to force Vite. An explicit `--project` or ThreeRT manifest sets the project root. For a standalone entry, detection stops at the closest package.

Vite resolves aliases, globs and imported assets before the native linker substitutes Three.js. The build packs the project's public directory, generated assets and imported CSS, using a temporary output directory. The desktop host requires a single JS chunk, and so does each [worker](#workers): the build asks Vite for that. Plugins that depend on a server may need adaptation.

Packages and phone apps [run it the same way](../docs/PROJECTS.md#a-project-of-vite). The entry of a Vite project can be its page, as it is for Vite itself: `--entry index.html`, or `"entry": "index.html"` in `threert.json`. The page's modules, its linked and imported styles and its own scripts then all take part, and nothing has to be repeated for the native build:

```sh
node cli/threert.ts build ../my-game/index.html --renderer hybrid
```

- Inline scripts and packaged classic scripts run first, in document order, and share their top-level declarations. Deferred scripts and the modules follow, then `DOMContentLoaded` and `load`. A script that fails is reported and does not stop the next one. The whole page is parsed before the first script, so a script can already find the elements below it.
- Scripts on another server are not loaded. Install the library as a dependency or put the file in Vite's public directory.
- With a TypeScript or JavaScript entry, Vite's `index.html` supplies the initial markup unless you pass `--html`, and only the selected entry runs.

- The [bundler](../tools/hybrid-entry.ts) substitutes the [WebGPURenderer export](entry/renderer.ts) and shares the pinned three.js modules with the pass. It recognizes scene draws to a single native canvas and the scene behind a supported presentation pass. Omit the canvas, use `document.querySelector("canvas")`, or pass a fresh `document.createElement("canvas")` before it acquires another context. Existing event listeners stay on that element. Separate scratch canvases can hold 2D or offscreen WebGPU contexts. Nested draws and auxiliary targets remain under three.js control.
- The entry adapter and `enableHybridRayTracing` follow a unique current color `pass(scene, camera)` or its `getTextureNode("output")` inside a presented `RenderPipeline`. For an earlier full-size scene draw, detection takes one successful presentation. The next draw must use the same target, scene and camera. Full-size post-processing quads can carry the color through depthless targets. A `QuadMesh` can use `fragmentNode`, `outputNode`, `colorNode` or a basic material's `map`. A named MRT beauty attachment can occupy any slot. Straight-alpha `mix(bg, fg, fg.a)` and premultiplied `fg + bg * (1 - fg.a)` identify the background when the same foreground sample supplies its own alpha. Independent masks and additive blends with multiple candidates remain ambiguous. Previous-frame reads and depth alone do not select a view.
- To opt into the first draw or disambiguate sources, set `target.texture.userData.threeRTMainView = true`. Set it to `false` to keep a target on raster. For a second overlay draw into the same target, set the hint to `false` before the overlay, keep the depth attachment and disable automatic clearing. Use an ordinary colour pass without reconstruction when later draws need its original scene depth. With the same attachment formats, two cameras that see different light sets can evict each other's render objects in Three.js r188. ThreeRT gives the tagged main view its own draw ID for both hybrid lighting and raster fallback. It preserves any custom render hook. In a browser a mirror pass can supply its own stable ID via `renderer.setRenderObjectFunction` and the last argument of `renderer.renderObject`. Restore the previous hook after the draw.
- Source assets can be inlined by importing a GLB as bytes or a PNG, JPEG or WebP as a data URL. `--assets` packs a dedicated project directory as opaque SHA-256 files. The host resolves local relative URLs, data URLs and blobs. A file that a module names with `new URL("./name", import.meta.url)` is packed without being declared, also when the module is a dependency's: the decoders of `DRACOLoader` and `KTX2Loader` come along this way. The [loader fixture](sample/loader-test.ts) exercises a glTF file, texture maps, controls and resizing. The page reaches [other servers](#the-network) as well.
- The host forwards keys, mouse pointers, wheel events, controllers and viewport changes, as [the window](#the-window) describes. Launch with `--shortcuts` to compare how the application is drawn: **F6** switches tracing, **F7** ray resolution, **F8** reflections and **F9** sampling, and the title shows the choice. Without it every key is the application's. Handle `resize` and update your camera and renderer as on the web. OrbitControls works with the window canvas.
- A project can render once, on demand, or in a continuous animation loop. The native host counts completed canvas frames, so multiple draws inside a single callback count once. A packaged application's headless screenshot captures the first completed image by default. Use `--frames N` for a later frame or `--sequence existing-directory --frames N` to save each one. Supply a target count the application will actually draw.
- Multiple presentation canvases, WebGL-only code and arbitrary downloaded bundles are outside this desktop adapter. Custom composers and multiple views may require explicit integration.

### Desktop DOM overlay

[Knot studio](sample/dom-controls.ts) uses a [page](sample/dom-controls.html) with a select, a slider and two buttons. Change the finish, adjust the speed, pause, or drag on the canvas. Choose **Lock pointer** to turn the knot without holding a button or hitting the screen edge. Click or press **Esc** to release it.

```sh
node cli/threert.ts build webgpu/sample/dom-controls.ts --renderer hybrid --html webgpu/sample/dom-controls.html --quality medium --out out/knot
./out/knot/threert-hybrid --window --size 960x600@2
```

On Windows run `out\knot\threert-hybrid.exe`. Keep `runtime.js`, `sample.js`, `hud.js`, any `_assets` directory and the Windows DLLs together. Windows needs the WebView2 Runtime for windows with a DOM overlay. macOS uses system WebKit. A canvas-only application can run without opening a WebView.

- Create elements from your entry with `document.createElement`, or supply an initial document with `--html path/to/page.html`. The path is relative to `--project`. The JS or TS entry supplies the application logic and the script tags of such a page are inert. A page that is itself the entry runs them. HTML event attributes such as `onclick` are always inert. Register listeners in a script.
- Import CSS in the entry to bundle it and inline supported images and fonts. For a linked stylesheet or relative image, include the file in a dedicated `--assets` folder and reference it relative to the HTML page. Without a page, document-relative paths start at the project root. The view can load packaged images, stylesheets, fonts and embedded images. It blocks external navigation, scripts, frames and network resources.
- Every element is of its standard class (`HTMLDialogElement`, `HTMLVideoElement`), and its properties stand for its attributes as in browsers: `inputMode`, `maxLength`, `inert`, `tabIndex`, `min`. They come from the published standards ([standard.ts](../runtime/dom/standard.ts), written by `node tools/dom-standard.ts`). `value` and `checked` are what a control has now, `defaultValue` and `defaultChecked` what the page gave it. `select()`, `setSelectionRange()` and `form.reset()` reach the view. Popovers and form validation are not available, and `"popover" in element` is `false`.
- Forms, `<details>` and `<dialog>` act as in browsers. A click on the submit button or **Enter** in a field gives the form its `submit` event. Read the fields there and call `preventDefault()`: the form itself is not sent anywhere. `showModal()` puts a dialog and its `::backdrop` above the page, keeps the focus inside, and **Esc** closes it after `cancel`. `requestSubmit()`, `method="dialog"`, `returnValue` and the `toggle` event work too. On a phone, **Enter** on the screen keyboard does not reach the page.
- The scene occupies the full native window. Use a full-window canvas and position controls above it with CSS. The view keeps the page background and presentation canvas transparent. A small auxiliary 2D canvas can display a meter or map. Use `pointer-events: none` on decorations that should pass presses through to the scene.
- The entry runs once in JavaScriptCore. The [shared document](../runtime/dom/document.ts) sends its markup once and then [what has changed](../runtime/dom/changes.ts) to the [presentation view](sample/src/window/hud.rs). WebGPU draws directly to the native surface. The system view handles CSS layout, hit testing, text editing and controls. It sends pointer, wheel, keyboard, focus, IME composition, input, change and scroll events back.
- On Windows a script reads how the page looks at once, as in browsers: `getBoundingClientRect()`, `offsetWidth` and the rest of `offset*`, `client*` and `scroll*`, `getComputedStyle()` with custom properties and pseudo-elements, `elementFromPoint()` and the boxes of a `Range` that holds an element's contents. The pending changes go to the view with the question and the script waits for the answer ([layout.ts](../runtime/dom/layout.ts), [wait.rs](sample/src/window/hud/wait.rs)), which takes about half a millisecond for a small page. What was read holds until the page changes something, so read together and then write together. What a script reads again every time is fetched in one question. An element that is added sends its own markup, not that of the page. The first question opens the view if it is not there yet. `scrollTop`, `scrollTo()`, `scrollBy()` and `scrollIntoView()` scroll, and `ResizeObserver` and `IntersectionObserver` tell what the view's own observers see. The page itself does not scroll, only the elements in it.
- On macOS the measurements arrive later, by themselves. Until then sizes are estimates, computed styles are only those in the element's `style`, and scripts cannot scroll. Use `ResizeObserver` when a control's exact dimensions matter.
- `element.animate()`, `getAnimations()`, `document.timeline` and the events of CSS animations and transitions (`animationend`, `transitionend` and the others) work as in browsers. The page keeps the time of an animation and tells its script when it ends ([animations.ts](../runtime/dom/animations.ts)), and the view draws it ([plays.ts](../runtime/dom/plays.ts)). The view keeps the last frame until the page has been told, so what is removed at the end is not seen again before. A CSS animation that a script gets from `getAnimations()` goes on by the page's time: that its styles pause or end it later shows when `getAnimations()` is called again. An element that is no longer in the page gets no `animationcancel`. On macOS `getAnimations()` has only what a script has started, and taking a class off and on again in one turn does not start its CSS animation anew. Phones play what a script starts, without the events of CSS animations.
- The canvas of the scene always has the size of the window.
- Interactive builds on macOS and Windows display the overlay. Headless captures (`--shot`, `--sequence`), material reports and `--window-bench` operate on the GPU image alone. Linux currently has no system overlay. The entry can still access its in-memory document.

Run `node tools/check-dom-browser.ts` to compare what elements answer with an installed browser, `node tools/check-dom-view.ts` to type, drag and click in the real presentation script, `node tools/check-dom-actions.ts` to compare what clicks and keys do to forms, details and dialogs with the browser, `node tools/check-dom-layout.ts` to compare what scripts read of sizes, styles and scrolling, `node tools/check-dom-animation.ts` to compare animations and to see that nothing flashes when one ends, and `node tools/check-dom-changes.ts` to see that a view which is told of random changes shows the same as one that is given the whole page. None of them needs a native build.

Run `npm run check:hybrid:dom -- --out out/knot` from an interactive desktop to exercise real system views at 1×, 1.25× and 2×. The test uses a separate fixture under the output directory and closes each test window automatically. On Windows, keep the test window visible. The check samples three pixels in its client area to verify an opaque control, a translucent control over the scene and the unobstructed GPU surface in the same frame. A WebView2 child requires the owner to paint behind it, so the Windows host disables `WS_CLIPCHILDREN` for application entries.

### The window

The window behaves as a browser's page does.

- **Title.** The `name` in `threert.json`, or the page's `<title>`.
- **Size and scale.** `--size WxH` is in page pixels, 1280 × 800 by default. `devicePixelRatio` is the monitor's scale. When the window moves to a monitor of another scale, or the player changes the setting, the page gets `resize`, and then `matchMedia` lists send `change`. Choose the drawing resolution as in browsers, for instance with `renderer.setPixelRatio(Math.min(devicePixelRatio, 2))`. On Windows a new window is made to fit beside the taskbar. `--size WxH@D` fixes the ratio at `D`. Captures, tests and benchmarks use 1 when they give none.
- **Full screen.** Call `element.requestFullscreen()` from a key, click or controller button handler. The promise resolves, then the page gets `resize` and `fullscreenchange`. The scene occupies the whole window, whichever element is asked for. `document.exitFullscreen()` returns to the window.
- **Esc.** One press ends pointer lock and full screen together, and the page does not see that press. At any other time the key is the page's. After `navigator.keyboard.lock(["Escape"])` a full-screen page receives the key, and holding it for 1.5 seconds leaves.
- **Visibility.** A window that is minimised, or covered where the system reports it, sets `document.hidden` and sends `visibilitychange`. So does a locked Windows session. Animation frames stop until the window can be seen. Timers continue.
- **Controllers.** `navigator.getGamepads()` lists the connected controllers in the standard layout, each from its first button press or stick movement, with `gamepadconnected` and `gamepaddisconnected`. `pad.vibrationActuator` is present where the controller and system can vibrate. It is not available on macOS.
- **Loading again.** `location.reload()`, a new query (`location.search`, `assign`, `replace`, a link) and `history.back()` start the entry again in the same window and on the same GPU device. `sessionStorage`, the history and its states carry over. A change of the fragment loads nothing and sends `popstate` and `hashchange`. The new page starts outside full screen and pointer lock. An application has one page: another `.html` file or another origin is not opened.
- **Close.** `window.close()` ends the application. The page gets `beforeunload`, `pagehide` and `visibilitychange` first, as it does before it loads again. There is no dialog that asks the player to stay.

### Pointer lock

In a foreground application window, request pointer lock from a click or key handler. This works with a bare canvas and with the macOS and Windows overlays. The host hides the cursor and delivers relative device motion to the locked element. Its `pointermove` and `mousemove` events bubble to the document with fixed client coordinates. Read `movementX` and `movementY`, in page pixels, from one of those events. Three.js `PointerLockControls` can use the same canvas.

```js
const canvas = renderer.domElement;
canvas.addEventListener("click", async () => {
  if (!document.pointerLockElement) {
    try { await canvas.requestPointerLock(); }
    catch (error) { console.warn(error.message); }
  }
});
document.addEventListener("mousemove", event => {
  if (document.pointerLockElement === canvas) camera.rotation.y -= event.movementX * 0.002;
});
```

Listen for `pointerlockchange` to show or hide a menu. `document.exitPointerLock()`, **Esc**, focus loss and removal of the locked element release the cursor. A refused request rejects the promise and fires `pointerlockerror`. Headless builds and hidden window tests cannot grab the system cursor. For ordinary dragging with a visible cursor, use `setPointerCapture(event.pointerId)`.

### The network

`fetch` and `WebSocket` work as in a browser, with nothing to declare. A relative address, or any other at the page's own origin, is a file of the package. Every other address goes to the network.

- **Trust.** The system judges certificates, with the authorities the player or their company added. The player's proxy settings apply, except on this machine's own addresses.
- **Servers.** Nothing is checked against the CORS headers of an answer. Requests name `http://localhost` as their origin, so a server that admits only its own site has to admit that one too.
- **Bodies.** `response.body` gives the whole body as one chunk after it has arrived. Use a `WebSocket` for what comes piece by piece.
- **Leaving.** When the page loads again or the application closes, its requests end and its sockets close with code 1001. Sockets stay open while the window is hidden.
- **Not there.** Cookies, an HTTP cache, `XMLHttpRequest`, `EventSource` and WebRTC. Keep a session's token in `localStorage` and send it with the request.

`ThreeRT.capabilities.network` lists what the host has ([capabilities](../docs/CAPABILITIES.md)).

### Workers

`Worker` is that of a browser: a script on a thread of its own. Nothing is declared, and the game's code stays as it is. It is the same on the desktop, on Android and on iOS, but for a game that is [compiled for an iPhone](../iphone/README.md#one-game-as-its-own-app), as one with a page or ray tracing is: that has none.

```ts
const solver = new Worker(new URL("./solver.ts", import.meta.url), { type: "module" });
```

- **What is there.** Timers, `fetch`, `WebSocket`, `importScripts`, `MessageChannel`, `BroadcastChannel`, `WebAssembly`, `crypto` and `Worker` itself. three.js runs in a worker as far as it draws nothing.
- **Packaging.** The build makes one script of a worker's module and all it imports. A worker can also start from a packaged file, a blob or a data URL. Such a script has to be in one piece: the host loads no modules, and `import()` finds nothing.
- **Messages.** They are copied as by `structuredClone`. The bytes of a buffer are copied once on the way, also of one in the transfer list, which is empty at the sender from then on. That takes 0.1 ms for 1 MB on an Apple M6. The page hears its workers between frames.
- **Cost.** Each worker has a JavaScript engine to itself, which takes about 5 MB. Its script begins about 10 ms after `new Worker` on an Apple M6, of which the page spends 0.3 ms. Keep a worker for the next task.
- **The end.** `terminate()` returns at once, and the workers of a page end with it. On a Mac a loop that never ends and calls nothing cannot be interrupted, and on an iPhone no script that never returns. It keeps its core busy until the application closes, though nobody hears it any more.
- **Not there.** `SharedArrayBuffer`, `SharedWorker`, and in a worker a canvas, `createImageBitmap`, WebGPU and `requestAnimationFrame`. A `blob:` address is known only to the thread that made it: send the blob.

### Verify a game build

```sh
npm run check:hybrid -- --app out/hybrid-app --window
npm run check:hybrid -- --app out/hybrid-app --require-rt --frames 8 --size 1280x720
```

This runs the built application directly. It writes automatic, raster and forced fallback PNGs and a JSON report to the application's `validation` folder (override with `--out dir`). The first command also checks that the app can present a frame in a hidden native window. The second requires an active traced view. Timing, randomness and application state can differ across launches, so the checker does not assume matching pixels. Use deterministic inputs when comparing results.

Inspect `stats.rasterReason` to distinguish a disabled effect, missing device support, an incompatible view or a scene without eligible geometry. Check `skippedMeshes`, `skippedCopies` and `skippedTextures` for scene coverage. The separate `reconstructionFallback` field describes changes to image reconstruction.

### Inspecting a game

```sh
node cli/threert.ts build webgpu/sample/material-lab.ts --renderer hybrid --quality medium --reflection-samples 4 --ray-sampling sobol --out out/orbit --analyze-frame 24
```

[Orbit 07](sample/material-lab.ts) is a standalone WebGPURenderer entry. Look at the stencil panels, lettering and lacquer in the floor. Space pauses, the arrow keys orbit and C swaps the light colors. See the [coverage colors](../docs/HYBRID-REFERENCE.md#coverage-colors).

`--analyze` runs the staged application and inspects frame 1. `--analyze-frame N` warms up the preceding frames and inspects frame N instead. Use `--analyze-frames N` to track frames 1 through N. The timeline lists each main view's findings by object, group, material and state with the first and last occurrences and a count of frames. The coverage preview always shows the selected final frame. Disable these options for benchmarks. Find `compatibility.html` (offline, searchable by object, material and reason), `compatibility.json` and `coverage.png` next to the executable. Coverage counts draws per main view including eligible off-screen objects. In the pass API call `pass.setDiagnostics("report")` before drawing and read `pass.diagnostics` afterwards. Use `"coverage"` to display the colors, then `"off"` to stop collecting. Coverage replaces the surface color for inspection and can pass through postprocessing. Green means no known omission was detected, yellow partial, orange raster only, red needs inspection, blue separately composited.

Native WebGPU records explicit render bundles at `finish()` and reuses their GPU handles. Ordinary raster and hybrid passes can also reuse a complete sequence of at least 32 direct draws when the commands and attachment layout repeat exactly. Viewport and scissor setup may precede the draws. Changes to ordering, bindings, offsets or formats take the ordinary path. Buffer writes still execute in queue order. Each replay context retains up to 16 sequences and 1 MiB of command words. This limit excludes driver memory. Set `THREERT_WEBGPU_BUNDLES=off` before launch to disable automatic recording while keeping explicit bundles. The native counters `cachedDraws` and `bundleDraws` distinguish automatic reuse and explicit bundle draws.

For a persistent Vulkan pipeline cache across desktop launches, set `THREERT_PIPELINE_CACHE` to an application cache directory. This cache is local to the adapter and driver. A rebuild after a native shader library change needs a matching executable. `rasterReason: "native-library"` means to rebuild without `--js-only`.

### Materials at ray hits

The camera keeps the Three.js material. Ray hits can use diffuse color, emission, roughness, metalness, normal and bump maps, local cube probes with explicit LOD and the [physical hit model](../packages/three/src/hybrid/tables/materials/physical.ts). The latter includes a separate clearcoat normal, specular color and intensity, sheen, anisotropy, iridescence, rough diffuse and retroreflection, AO, baked light, absorption, thickness, transmission and dispersion. Three-band dispersion approximates its camera counterpart. Normal and bump maps are described [below](#normal-and-bump-maps-at-ray-hits). Supported lit TSL outputs share a single node flow. If a slot needs screen coordinates, a framebuffer, derivatives or another missing input, the compiler retries slots separately and retains the usable ones. `partialMaterials` includes materials with dropped slots, incomplete lighting lists or missing model inputs. `fallbackMaterials` includes unsupported lighting models and failed surface programs. Inspect individual draws for texture details and other approximations. Neither counter measures pixels.

A rough surface is as bright at a hit as it is in front of the camera. Light that bounces between its facets several times is counted, which more than doubles what a white metal with a roughness of 1 reflects. The [check scene](sample/reflected-brightness-test.ts) compares 23 materials at up to six roughnesses with what a mirror shows of them, each color channel for itself: under a sun they differ by less than 5%, under an even sky by up to 6%. Dark gloss, clearcoat, sheen, thin films, rough diffuse surfaces and AO maps follow the rules of the camera. A bright surface sends light into its own creases, so an AO map darkens it less than a dark one, and direct light not at all. Only a dark thin film at a flat angle differs more, by up to 7%.

The light and the shadow side of a surface are the same at a hit as in front of the camera, also where a smooth surface has few triangles or a `displacementMap` is steep. A light without shadows only asks for the shading normal. For a light with shadows, a triangle that faces away from it lies in its own shadow. A mesh without `receiveShadow`, which is the default of three.js, shows no shadows in reflections either, and sends on as much light as if it had none. Set `receiveShadow` on the walls and the floor of a room, or bounced light will be too bright there. Another [check scene](sample/reflected-shadows-test.ts) holds this against what a mirror shows.

The hit programs of all materials are cases of the same shaders. When one of them does not compile, the pass finds it, logs the error once and puts the view together again without it, so that everything else keeps its light. Rays see such a material with its plain fields, or black if it is unlit. They do not see what they cannot evaluate without it: a cutout, a volume, particles or displaced vertices. The camera's own picture does not change.

[Material Studio](sample/material-studio.ts) exercises the [secondary lighting models](../packages/three/src/hybrid/tables/materials/models.ts). Use `1`–`4` to focus on a sculpture, `R` to point the camera down at its reflection, `L` to change finishes and Space to pause. Use `0` for the gallery and `5` for a tour. The report's optional `hitModel` names the shading model on secondary surfaces. Ordinary and node materials share the Phong specular, Toon gradient and view-dependent MatCap inputs. The SSS model adds the six r188 thickness inputs to physical shading when `thicknessColorNode` is active. This approximates thin backlit surfaces. The default Toon edge lacks screen derivatives, and classic Phong and Lambert environment blending is incomplete. Custom lighting methods can trigger a `material-model` warning.

A scalar material follows `drawRange`. A material array follows the intersection of each visible group with that range. The records that hits read for each triangle are only there for that range too, so levels of detail can share one long index. A change of the range costs as much as the triangles it adds. The hit's geometry index selects a material within one instance. Standard `alphaTest` uses opacity, texture alpha, the r188 WebGPURenderer alpha-map channel and vertex alpha at candidate hits for direct shadows, AO, diffuse and specular paths. A compilable `maskNode`, `alphaTestNode`, `colorNode` or `opacityNode` can also control the intersection. Alpha hashing, wireframe and alpha-to-coverage use approximate ray footprints. A supported TSL `Discard` rejects the candidate. A fragment-only WGSL include can invalidate its dependent slot. The report identifies these cases. A final `outputNode` expression using `output` can run after hit lighting. Normal and Shadow materials have view-dependent and shadow-visibility responses respectively.

Opt in on a mesh or material with `userData.threeRTDecal = true` for markings, or supply `{ depth: 0.02, minNormalDot: 0.5, order: 1 }`. Each projected layer must be within `depth` world units of the hit along the receiver normal. Defaults use the object's `renderOrder`. Up to four normal-blended layers contribute to secondary surface shading. A decal casts no independent shadow. Set `userData.threeRTComposite = true` for objects drawn as independent effects. Both tags are application choices.

`sampledTextures` includes eligible 2D images and cube views. Up to 8 `cubeTextures` bind static cubes or live CubeCamera targets with their mip levels. Where the device can index textures by number, rays read all 2D textures of the view as they are, up to 1,024, from [one table](../packages/three/src/hybrid/tables/textures/surface.ts). Another texture then changes no shader. That takes argument buffers of tier 2 on Metal, and descriptor indexing or its like on Vulkan and DirectX 12.

Without the table, up to 12 2D bindings are available within the remaining device budget, after reserving inputs for depth, normals and history. For overflow, the last 2D binding becomes an array with up to 1,024 layers, subject to the device limit. The first images in scene traversal order stay at full resolution. A GPU render pass filters the rest into linear RGBA16F layers within a 128 MiB texel budget. Allocations of up to 256 layers retain 256 × 256 texels per layer. Larger arrays reduce the side length to a multiple of eight, down to 128 × 128 for 1,024 layers. Fine lettering and high-frequency normals can lose detail. UV transforms and wrapping remain per texture. The layers have no mip levels.

`packedTextures` counts slots in that array, and is zero with a table. `textureCopies` counts actual layer draws in the current frame. Image replacement, version changes and capacity growth can trigger copies. Moving objects and editing texture transforms do not invalidate pixels. For changed pixel data, set `texture.needsUpdate = true` as usual. Video and copies of the screen are outside this path.

Array layers, 3D, depth and integer textures, and 32-bit floats where the device does not filter them, are not in the table. A view can have eight of them, each with [a binding of its own](../packages/three/src/hybrid/tables/materials/fields.ts) that all programs share. Every read that Three.js has for them works at a hit: `.depth(layer)`, `.level()`, `.offset()`, `.load()`, `.compare()` and `.gather()`, with the ray's footprint, the filter, the wrapping and, for layers, the anisotropy of the texture. The layers and the depth of a finished render target are live. The depth of the target that the pass draws into is not available, nor is the depth of the screen. A material beyond the eighth texture loses the slot that reads it, and `skippedTextures` counts it. The shader has only the reads that its programs use, so other scenes do not pay for them.

The [TSL compiler](../packages/three/src/tsl.ts) stores 32 parameter floats and 8 textures inline. Hybrid mesh surfaces can extend that layout on demand to 1,024 vec4 slots and 16 texture references within device limits. It can read `uniformArray` elements, `instanceIndex`, `batchIndirectIndex`, `frontFacing`, `userData`, per-object uniforms, explicit texels, texture dimensions and CPU-readable `attribute` or `bufferAttribute` data. Named UVs and texture channels 0 through 3 are supported. Each extra input uses one vec4 per source vertex or instance plus shared index and layout data. Update attributes with `needsUpdate` or use `DynamicDrawUsage`. A program can read normalized and interleaved data. A regular mesh using `InstancedBufferGeometry` respects its instance count, including zero.

A `wgslFn` or a `Fn` with a layout can take textures and samplers. At a hit a texture is a number in the table that all materials share, so [the function's reads](../packages/three/src/tsl-textures.ts) become reads of that table. Sampled, array, 3D, integer and depth textures have all their functions there, `textureGather` with a constant channel. `texture_cube<f32>` has sampling with a level. A texture keeps its own filter and wrapping there, also if the function is given the sampler of another one. `textureSample` reads level 0, because nothing tells what a pixel covers of the coordinates inside of such a function. Multisampled, external and storage textures as parameters drop the slot that uses them. A vertex program binds its textures and leaves the function alone.

A program can have `struct()` types, and a `Fn` with a layout can use a variable from outside of it. The programs of many materials share a shader module, so [whatever a program declares there](../packages/three/src/tsl-names.ts), also in the code of a `wgslFn`, gets the name of the program in front. Two materials can use the same names, and a function can call its own parameters and variables whatever it likes.

Surfaces and particles can read up to eight WebGPU storage buffers per program at a hit, by any index: `storage(attribute, type, count)`, `instancedArray` or `attributeArray` with `element(index)`. An element is a 32-bit scalar, a vector, a matrix or a `struct()` of these, and [the program finds each value](../packages/three/src/tsl-buffers.ts) where WGSL has it. `.toReadOnly()` is not needed. A material that writes a buffer or reads an atomic one loses the slot that does so. An instanced storage attribute works also with `.toAttribute()` or by its name in the geometry. An application can swap the attribute of a node between frames. Compute writes queued before rendering stay on the GPU. All shaders of a view share the bindings, so a view has room for the device's `maxStorageBuffersPerShaderStage` less eleven, at least four. Slots that read other buffers keep the base values of their material. A completed filterable 2D color target can supply an atlas, also by its texels, and so can a storage texture that a compute shader has written. The active output and framebuffer feedback remain restricted. Overflow layers backed by GPU writes need a fresh GPU copy.

The values of an object's own space are those of Three.js. `positionGeometry`, `normalLocal` and `attribute("position")` are what the geometry has, also on a mesh with a skin, morph targets, a displacement map or a `positionNode`, where they are attributes of the program. `positionLocal` and a varying of `normalLocal` are what the vertex stage leaves. On an `InstancedMesh` they have the matrix of the instance, and `modelWorldMatrix`, its inverse and `modelScale` are those of the object. A normal stays as the mesh has it on the back of a triangle.

`texture()` reads the [level that a pixel covers](#textures-at-ray-hits) at a hit, for coordinates that are an expression of `uv()` to `uv(3)`, positions and other inputs, also through a function like `spritesheetUV()`. On particles these are `uv()` and the values of each particle. It reads level 0 where that is unknown, for example with a variable that the program changes afterwards. An offset in texels, a level, a bias and gradients work as in the camera view.

Pure expressions over positions, UVs and vertex attributes can estimate derivatives on the local surface plane. Diagnostics record the approximation. An independently computed RGB value can use this estimate on a cutout when the opacity program uses no such approximation. A ray has no matching group of neighboring raster fragments to evaluate arbitrary derivatives. The normal prepass suppresses ordinary application render callbacks. Update transforms and parameters before rendering to make them available during the same frame's ray tracing work.

A local medium uses an ordinary object in the scene. Its transform places a unit sphere or a box with half-extents of one. Set `field.userData.threeRTVolume = { shape: "sphere", density: 0.1, color: 0xaadfff, intensity: 0.5 }`. With secondary rays enabled, the camera integrates to participating mesh surfaces and rays integrate along their actual segments. Three.js still applies its built-in scene fog to the camera. Reflections can also use `Fog` or `FogExp2`. Up to eight active fields are integrated in ray order. Homogeneous fields use a closed form in each span. Overlapping sampled fields share the finest requested spacing, bounded to 64 samples per span. Read `volumes` and `skippedVolumes`. The model omits multiple scattering, noise fields, empty sky composition and arbitrary volume shaders.

### Sides of a surface

Rays keep to `material.side`. What the camera would not draw from where a ray comes, the ray passes: the outside of a room with `BackSide`, the hull around a figure with an outline, a wall with `FrontSide` seen from behind. This goes for reflections, for the indirect light of a pixel or of a screen probe, and for ambient occlusion. A mesh with several materials keeps to a side if all of them are `FrontSide`. If they differ, or if a vertex program places its copies, rays meet both sides. A mirrored mesh shows the side that Three.js draws. Three.js does not support copies of an `InstancedMesh` or `BatchedMesh` with a negative scale: the camera shows their other side, and rays do not follow it.

Three things meet both sides whatever the material says:

- **Shadow rays.** Three.js draws the back of a `FrontSide` caster into the shadow map to avoid shadow acne, so a plane lets light through on one side. Rays have no acne, and a plane blocks light from both. `material.shadowSide` has no effect.
- **Glass.** Light needs the way in and the way out.
- **The radiance cache and the world probes.** The hidden side of a surface is black to them, as they can stand inside a wall.

The visible side of the hull around a figure faces the figure, so rays that leave the figure would end there and bring it no light. Therefore only the camera sees an outline, and reflections are without it. The pass takes back faces for an outline if another mesh with as many triangles is in the same place and they lie around it, by a larger scale, by larger vertices or by a vertex program of their own. Copies are compared by their first one. `diagnostics` has the reason `outline`. With `castShadow` the hull still blocks the light of the lamps, as in Three.js. `userData.threeRTTraced` decides instead: `false` keeps any mesh out of all rays, for hulls that are not found, and `true` keeps an outline in them. The [check scene](sample/outlines-test.ts) has six kinds of outlines.

### Vertices from data on the GPU

A `positionNode` can read whatever the vertex stage of Three.js can: `storage` and `instancedArray` buffers, also with a `struct` or as `toAttribute()`, storage attributes of the geometry by their name, `buffer` and long `uniformArray` uniforms, and up to 16 textures of any kind, such as volumes, layers, integers, depths, render targets and storage textures. The same goes for a geometry whose `position` or `normal` is a storage attribute that compute shaders write, without any `positionNode`. So a cloth, water or a generated mesh is in reflections and shadows where the camera shows it. Three.js itself writes the reads, and the pass only binds what the nodes have at the moment.

The vertices are computed again, and their acceleration structure is updated, after a compute shader, a pass or a copy has written one of the buffers or textures, after a new version of it from the CPU, and when a node gets another one. Other work of the renderer costs nothing. Three.js knows what a shader can write by its access, so mark a buffer that it only reads as `toReadOnly()`. Commands that go to the device past the renderer are not seen.

A hit cannot read the buffers by the number of a vertex. Where the `normalNode` does, or where the `positionNode` sets it, the normal is computed for each vertex and the hits interpolate it, also for a clearcoat. Other slots of the material that read such data by the vertex keep to the material's fields. Atomics, videos, copies of the screen and nodes that render something before the draw, such as reflectors, leave the mesh to the camera. The [check scene](sample/gpu-vertices-test.ts) compares twelve ways with the same vertices from the CPU.

### Relief from maps

`displacementMap` moves the vertices that a mesh has, for the camera and for rays. [Adaptive tessellation](../packages/three/README.md#adaptive-tessellation) makes the vertices that the map needs, and writes the records of the hits together with them. The acceleration structures of the cells that have changed are built anew within the frame, and the history of their light goes on. The [check scene](sample/tessellation-test.ts) looks for holes, and compares the picture without it bit by bit.

### Vertices from a vertexNode

A `vertexNode` returns where a vertex is on the screen. The pass runs it once more in a compute shader and takes its result back through the projection of the camera, so rays meet the mesh where the camera shows it. The camera itself keeps drawing with the `vertexNode`. The program can read what a `positionNode` can. For both that includes the matrices, positions and normals of the view, such as `modelViewMatrix` and `positionView`. It runs after skinning, morphs, instance matrices, the displacement map and the `positionNode`. The distance comes from the fourth component of the result under a perspective, so a program may write the depth.

- A program that does not use `cameraProjectionMatrix` or `modelViewProjection` draws straight to the screen, such as a triangle over the whole picture. It has no place in the world, and only the camera sees it. The reason in `diagnostics` is `vertexNode`.
- A shape that depends on the camera, such as a quad that faces it or a line as wide as so many pixels, is the same one in reflections and shadows. The vertices are computed again when the camera or the object moves, and otherwise as for a `positionNode`.
- `positionLocal`, `positionWorld` and the normals of the material are those from before the `vertexNode`, as in Three.js. With a skin, morph targets or instances, a hit has its own place for the two positions. A `varyingProperty` that the program writes is computed at the hit.
- Shadows of rays have the shape that the camera shows. A `castShadowPositionNode` still gives them one of their own.
- Back faces (`side: BackSide`) are taken for a sky or for the outline around another mesh, which would keep the light from it. Only the camera sees them.
- Copies with blending are treated as particles: only sharp reflections show them without a `userData.threeRTEffect`.

The [check scene](sample/vertex-node-test.ts) compares eight programs with the same vertices from the CPU.

### Dynamic lighting across views

The native entry renderer and the ThreeRT project client expose `renderer.rayTracingEnabled` for the current switch setting before drawing. A project can use it to budget a conventional shadow map while tracing is off. It does not guarantee hardware support. Read `renderer.getHybridStats()?.active` and `rasterReason` after rendering to inspect actual coverage. Both wrappers also expose `createExposureMeter`, `createWhiteBalance`, `createMotionResolve`, `reserveGpuTime`, `setIndirectDiffuseVisible` and `setIndirectSpecularVisible`. Feature-test these optional methods for older clients and standard Three.js.

When a render pipeline passes the same view's HDR output, depth, velocity and perspective camera to `createMotionResolve`, one temporal upscaler reconstructs to the drawing buffer. `renderScale` and the dynamic pixel budget apply to that final size once. The scene pass keeps its declared attachment sizes, including alpha, depth and motion. The built-in temporal path reads the original scene velocity and depth, including surfaces absent from ray lighting. An independent resolve or a view with upscaling disabled keeps the standalone motion filter. Call `reset()` on the resolve for a camera cut.

An internal resolution change can preserve the display history if the provider accepts both sizes. Lighting samples move with their surface guides and pass the normal visibility checks again. A camera cut, a new output size, an incompatible provider or an invalid history restarts accumulation.

Use the same profile to exercise the native renderer on any Three scene.

```sh
node tools/build.ts --renderer hybrid --entry scene.ts --effects world --quality medium \
  --shadow-lights 11 --bounces 2 --diffuse-bounces 2 --ray-sampling sobol --denoiser temporal --out out/test
node tools/check-hybrid-relight.ts out/test/threert-hybrid
```

Pass the executable with its `.exe` extension on Windows. The check builds separate JavaScript entries and writes its captures into a fresh directory under `out/relight`. Its parts run side by side, each reports all that is wrong with it, and `--only room,turn,glass,furnace,range` selects some of them. It runs a divided room twice with the same order of the lights and once with the opposite one, which may differ no more than the two do, verifies a red diffuse return, closes and opens a shutter, turns the camera and changes roughness. A second scene puts two emissive colors behind the camera and checks their reflections on clear and rough glass. It also moves an occluder through each ray segment, removes the backdrop and toggles the feature. All entries construct ordinary Three.js objects and need no external assets.

The room also turns the camera away and back. In `turn.png`, compare the first frame after returning (left) with the settled view (right). The second row repeats the turn after switching the light off while the wall was out of view, and shows the wall once more when it is dark. The check verifies that the wall returns with its indirect light and that old illumination fades away.

For an independent transport check, build the path host once and append `--path`.

```sh
node tools/build.ts --renderer path
node tools/check-hybrid-relight.ts out/test/threert-hybrid --path
```

The default path host is the release build of `threert-path-sample` or its Windows copy in `out/path`. Set `THREERT_PATH_HOST` to override the executable and `THREERT_REFERENCE_SPP` to change the default of 512 samples per pixel. Each reference uses four segments, no denoising and a fresh process. Both renderers construct the same room and camera with AgX at exposure 1.19. In `room.png`, Hybrid is on the left and the reference on the right. The rows show the lamp off, on, and on behind a closed shutter. The check allows a 25% relative difference in the red channel change on the shadowed part of the white wall, both when switching on and when closing the shutter. This is a regression check for one indirect path in display space. Inspect the floor, balls, edges and noise separately.

**Lights and transport.** Up to 255 lights of a view can have traced shadows, wherever they shine. Each pixel traces those that reach it, up to `maxShadowLights`. A pass finds them from lists of 8×8 pixels, so lights that are far from each other cost little together. With more than 255, the selector tests finite point or spot influence volumes against the camera frustum, scores contribution and gives previous lights a small preference to reduce churn. A lamp outside the frame can light a visible receiver. All sources participate in camera shading and supported secondary illumination. Large worlds still need spatial light lists for secondary hits.

**Bright indirect light.** With explicit diffuse bounces and the native temporal denoiser, a bright path can retain energy supported by other samples on the receiver. The spatial resolve limits the strongest weighted diffuse sample against the remaining footprint, counting each unique ray cell once even at the image border. A single ray counts for at most 40 times white, after the exposure. The current frame's estimate borrows four taps from the temporal filter after checking the surface ID, normals, both tangent planes and contrast. These taps never spread old frames back onto the surface. The primary material and specular lobe stay independent. Strong isolated peaks are still biased low.

The fourth fixture, `relight-furnace.ts`, isolates a matte surface under a uniform sky. It increases sky intensity twelvefold and applies the reciprocal exposure to this test only. The centre and top left of both images should match. A third capture disables the diffuse term to check that the sky actually reached the plane through the tracer. The divided room and path comparison always keep the same fixed exposure.

**One source of indirect light.** Once a lobe is traced, its rays supply all of its indirect light: surfaces they hit, and the environment, hemisphere and ambient lights where they miss. The raster ambient terms no longer apply to that receiver, so blocked sky darkens it and nothing is counted twice. Every traced segment follows this rule, and its last vertex takes unoccluded hemisphere and ambient light in place of further bounces. A material with its own `environmentNode`, or a scene with one, keeps the raster result because rays cannot read that graph. Ambient occlusion only serves views that leave a lobe untraced. The `furnace` fixture checks this balance across materials, light sources and occlusion.

**An `envMap` on a standard or physical material.** In three.js a material sets its own strength for the environment by carrying the scene's texture as its `envMap`, with an `envMapIntensity`. That is still the sky of the scene, so it comes from the rays and walls block it. The rays bring it at `scene.environmentIntensity` together with all other light. Of what they bring, only as much as the open sky could give follows the strength of the material, so a lamp or its reflection does not grow with it. Where something blocks the sky, this estimate can still count light from other surfaces as sky. The rotation is that of the scene. A different texture, or any map while the scene has no environment or `environmentIntensity` is 0, is a picture the author chose for this material. It keeps the raster result, and nothing blocks it. An object seen in a reflection has the sky of the scene at the strength of the scene.

**An environment of its own at a hit.** A material that brings another picture looks the same in a reflection as in front of the camera, and the light it passes on to its surroundings follows from that too. For standard and physical materials a hit reads the copy that three.js filters for each roughness, with the strength and the rotation of the material, for the base, the diffuse light and the clear coat. That light stands for everything around, so no ray goes on from there. `MeshBasicMaterial`, `MeshLambertMaterial` and `MeshPhongMaterial` combine the sharp picture with their color: `combine`, `reflectivity`, `refractionRatio` and the `specularMap` count. An `envNode` that is a texture node works like the map. Any other `envNode` is evaluated once per hit without a direction, and takes no blur from the roughness. An object that only reflections show has its environment filtered as well, which takes about 4 MB for a cube map with faces of 256 pixels and up to 67 MB for a 4K panorama. A view reads up to eight cube maps, and every environment of a standard material is one. Those beyond that number are left out and reported as `envMap` in the diagnostics.

**Shared rays.** A diffuse ray and a reflection ray from the same pixel often look at the same surroundings. Above a roughness of 0.25, each of them lights both lobes, weighted by how likely either strategy was to choose its direction. Smoother surfaces keep separate rays for the reflection.

**History.** A light that changes takes no history from the others. The shadow of a lamp starts over when the lamp moves, turns or gets another size or reach. How bright it is does not matter for its shadow. The sun turns all day, so its shadow goes on, held to what the pixels around show now. So do diffuse light and reflections, and the light of the probes itself follows the change. A jump of the sun or of the sky renews the light of the [probes](#screen-and-world-probes) and nothing else. A rigid object that moves records its old and new bounds, where shadows shorten their history. Shadows, occlusion, diffuse light and reflections have a history each: if the way one of them is gathered changes, it starts over alone, while the others and the motion of the surfaces go on. Every traced lamp has a shadow history of its own. A lamp keeps it while it is among the traced ones, and a new one starts without. Inspect `historyFrames`, `localMotionRegions`, `radianceCacheBytes` and `tracedSky`. Use the renderer's `setIndirectDiffuseVisible(false)` and `setIndirectSpecularVisible(false)` to isolate indirect lobes without unloading the scene. Direct illumination, emissions and camera effects remain. To isolate direct highlights, call `setDirectSpecularVisible(false)`. This diagnostic hides the standard camera BRDF's direct specular, clearcoat and sheen contributions. It preserves diffuse light, secondary illumination and custom lighting graphs. Switching it rebuilds the camera lighting graph and resets accumulation.

**Local light highlights.** With `finiteLightSpecular: true`, standard isotropic base and clearcoat highlights use the shadow source radius on point and spot lights in the camera and reflected views. Set `lightRadius: 0` to size only lights with an explicit `light.userData.radius` in world units. The default option is off. Reflected views keep their minimum lobe width, so highlights below a roughness of about 0.19 are sharper in the camera than in a reflection. The projected disk has a wider footprint across the incidence plane at grazing angles. The shader approximates this ellipse for the distribution term only. Large nearby sources and partially visible disks remain approximations. Diffuse lighting, attenuation and the spot cone keep their original evaluation. Custom lighting models and anisotropy retain their original behavior.

**Specular filtering.** Set `specularAA: true` on the hybrid pass to broaden the base and clearcoat lobes independently using excess mapped normal variance during temporal upscaling. The variance is that of a pixel of the display. The camera and the reflection guide use the same widths. Procedural normal overrides retain their original width. There is no post-filter on scene color. Meshlet batches also keep their own lobe widths. Full resolution, joint and offline denoising bypass this option. Inspect `stats.specularAA` for view activation. The default is off.

**View continuity.** An input binding change, including movement buffer growth, preserves display history. Replacing the output, an incompatible size or projection change, and a camera cut restart it. The previous guide and its jitter transfer together on compatible resolution changes. Reflection interpolation checks the receiver plane at each contributing tap, including surfaces with a shared mesh ID.

**Joint reconstruction.** The geometry attachment carries world normals and motion row IDs. When a reflection surface is available, joint denoisers also use its shading normal and roughness. Unsupported pixels retain geometric normals and the material's scalar roughness. After the provider selects joint reconstruction, eligible opaque standard and physical materials supply per-pixel diffuse and directional specular albedo. The prepass includes maps, vertex color, repeatable material nodes and the clearcoat response. Keep application updates outside material graphs. Hidden side effects inside arbitrary function bodies cannot be detected reliably. If the provider fails while the view is running, the built-in filter takes over in the next frame. The light of the rays then starts new histories, and that of the probes goes on.

Such a denoiser removes the noise of single pixels, so shadows and reflections reach it as they were traced, with a ray for every pixel. It takes the place of a `rayScale` of 0.5, whose sample counts are spread over the four pixels, at least one for each. Light that four pixels share would stay in the picture as spots. The light of the [probes](#screen-and-world-probes) is an average of many rays already and keeps its history here, as with the built-in filter.

The [attachment layout](../packages/three/src/hybrid/passes/surfaces/gbuffer.ts) reserves geometry and motion first. A single optional RG32Uint attachment packs diffuse RGB with metalness and directional specular RGB with a validity byte. Each component is linear UNORM8. Valid black pixels are distinct from absent samples. Missing samples use the existing scalar material row. Ordinary upscaling, including negotiated fallback, allocates no albedo attachment. Inspect `materialGuideBytes` at the negotiated input dimensions and `materialGuideReason` for `attachment-limit` or `no-material`.

**Background motion.** A rotating perspective camera can supply motion vectors for a stable cube or equirectangular background. The projection removes camera translation and jitter. Changes of background source or orientation, screen-space textures, custom backgrounds and uncertain coverage such as transparent draws or bundles disable this path. Background samples retain their own identity and never inherit a receiver's lighting history.

**Environment and materials.** Set `scene.userData.threeRTEnvironmentTint` to a linear `THREE.Color`. An optional `threeRTEnvironmentGradient` adds a horizon and a sun-facing lobe. It takes a linear `horizon` color, positive `falloff`, optional linear `forward` color, world-space `direction` vector and positive `exponent`. The camera background remains under the application's control. To match it, mix tint and horizon with `exp(-abs(d.y)*falloff)`, then add `forward*pow(max(dot(d,direction),0),exponent)` for normalized directions. Multiply the HDR sample by this result and use the same environment intensity. The [receiver guide](../packages/three/src/hybrid/shared/receiver.ts) evaluates supported normal and bump maps, roughness and clearcoat inputs at the visible surface. Keep material graphs free of side effects because they can run in both the prepass and beauty pass. Inspect `reflectionGuide` and `reflectionGuideReason` in the render statistics.

**Mirrors.** Three.js draws no surface smoother than a roughness of 0.045. That lobe is half a metre wide at fifty metres, which blurs what a window shows of the street. Rays follow the roughness that the material has, also from a map or a `roughnessNode`, so a roughness of 0 is a true mirror. So does the `clearcoatRoughness`. At a `reflectionRayScale` of 0.5 one ray still stands for four pixels: set it to 1 where thin things in a mirror have to stay apart.

**Clear coat.** On car paint and varnish the rays are for the coat, and the surface under it takes its reflection from the [probes](#screen-and-world-probes). A base as smooth as the coat shares the rays. With a rougher one the probes take over, fully from a roughness 0.2 above that of the coat. They resolve less than rays do, so the reflections in a smooth metal under a mirror-like coat are softer than without the coat. The first coat in a view allocates one RGBA16F texture at render resolution. Without probes, or under a coat with a roughness of 0.3 and more, the two layers share their rays, whose width lies between both by how much each reflects.

**Glass and water.** A see-through surface with a standard or physical material gets its reflection from the rays without any setting. It can blend normally with `transparent` or have a `transmission`, move, bend and have maps or nodes. What counts is the roughness at each pixel: below 0.4 a ray looks for the reflection, above it the [light volume](#light-volume) gives it. Fully clear parts have none. Glass with an `envNode`, an `envMap` other than the environment of the scene, additive blending, `lightsNode` or a custom fragment keeps what it has, and so does all glass under a `scene.environmentNode`. Rays need hardware reflections, a diffuse bounce count and a reflection sample budget. `getHybridStats().thinReflections` tells whether they run.

The nearest sharp surface of a pixel has a depth and a normal guide of its own, so that the solid surface behind it keeps its motion and its light. Each of its pixels sends one ray in the mirror direction, whatever the sample count and the ray scales, and so sees objects beside and behind the camera too. With one ray for four pixels the reflections in ripples would flicker: the ray moves with the subpixel shift of the camera, and there is no history to average it. A mirror shows these rays as they are. For a rougher pane a filter widens the image to the lobe of the roughness, less where the reflected object is near. It works on the mean of 2×2 pixels, which the lobe is wider than. A few random rays would each find a small lamp or miss it, and without a history that shows as sparks around it. The light takes the place of the environment and ambient light in the reflection, and Three applies the material BRDF and opacity in its ordinary transparent pass. At missing samples and on deeper layers the light volume takes over. Without one the standard environment remains, in the color of the traced sky. The rays do not refract the background or trace nested glass volumes. `setIndirectSpecularVisible(false)` hides the whole reflection of glass, as on solid surfaces.

The first glass in a view allocates at render resolution a depth and RGBA16F guide, the RGBA16F rays and their filtered image, and two RGBA16F temporaries of half the width and height for the filter. The programs stay after it is gone, so that glass can come and go without compiling. It needs two sampled bindings and one storage binding in the tracer. If that layout cannot fit, the glass keeps its environment.

### Shadow nodes and lighting

The receiver hook `receivedShadowNode` runs as a per-light TSL callback in the camera graph. `receivedShadowPositionNode` supplies a world-space shadow origin. `castShadowPositionNode` changes the caster's local projection separately from its visible shape. `maskShadowNode` takes priority over `maskNode` on shadow rays. A transparent surface dims the light behind it by the luminance that it lets through. Enable `renderer.shadowMap.transmitted` for shadows in its color and for `castShadowNode` tint. The colors need a texture of their own and more filtering. Shadow alpha includes both the base map and the color node. Independent material groups can use different vertex and shadow projections. Implicit `materialReference` values in the shadow override resolve against the source material through a scoped, per-renderer r188 adapter. Check the adapter again when upgrading Three.

A pixel has traced shadows of up to seven lights by default, and `maxShadowLights` sets another number from one to eleven. Where more than that reach a pixel, the ones that give it the most light have a shadow there. Leave `renderer.shadowMap.enabled` on for surfaces that take no traced shadows, such as transparent ones. A light with traced shadows only draws its map for those. The materials with traced shadows do not bind the maps, so they have room for the samplers of their own textures however many lamps there are. Secondary hits also receive non-shadow lights and additional supported scene lights. The common case uses the shadow-light uniforms, ambient sum and one hemisphere. Longer lists share storage with per-material lighting. Rectangular lights use projected solid angle on secondary hits. The camera retains Three's own lighting model. Direct work per hit scales with the light count.

On secondary hits, `lights([...])` accepts directional, point, spot, hemisphere and ambient lights, including an empty selection. `backdropNode` and `backdropAlphaNode` mix the diffuse contribution. Hits, volumes and the fog also get what a spotlight projects, its `map` and the frame of a `ProjectorLight`. The picture takes a place among the textures of the hits. Where there is none left, or for a video, the report names `SpotLight.map`, and the rays see the light without it. Custom lighting functions, a `colorNode` of a light, per-receiver shadow callbacks on secondary surfaces and camera-only nodes have limits. Use the coverage report and a paired capture to review them.

### Program sharing and startup

`materialPrograms` counts active secondary TSL functions. `programmedMaterials` counts the records that use them. The same generated shader can be shared by several colors, materials or objects. Uniforms, textures and input sources stay separate. Use `uniform` for parameters that change, `material.needsUpdate = true` after replacing the graph, and `materialUploadBytes` to check changed buffer ranges. All surfaces share the shader that shades hits. It has the programs, the maps and the other traits that a view asks for, such as cutouts, layers, decals and vertex attributes. A shader that has more than a view asks for draws the same picture, so a surface that leaves the view and one that comes back need no other shader. A new shader also gets what was asked for lately, unless that would cost the view one of its effects. After 600 draws in which no surface asks for one of the traits that the shader has, a leaner one is made in the background. Depth of the paths, texture bindings, fog, volumes and the targets of the camera have to match exactly.

Every effect has a shader and passes of its own: ambient occlusion, shadows, the light and the reflections at the receivers, the probes, the radiance cache and the resolve. They share the scene and the per-pixel sample decisions. Only what shades a hit contains the material graphs, so shadow rays compile with the coverage tests alone. When a view changes, the pass compiles the shaders whose text changed and keeps the others. It waits for the complete set of pipelines before it switches to them.

Use `await renderer.compileAsync(scene, camera)` before the first draw. For a `PassNode`, finish configuring its attachments and texture nodes first, then call `await scenePass.compileAsync(renderer)`. The compile prepares every visible object of the scene, in the picture or not, for the camera passes of the view, together with the ray pipelines. Three spreads the work on the objects over the frames, so an animation loop can go on in the meantime. The native host validates the shaders of the rays and creates their pipelines on the page's compiler threads. Older hosts still prepare the modules synchronously. A call with a single object and its target scene uses Three's own compile. The first frame still has to upload the geometry for the rays and build the acceleration structures. `stats.pipelineSource` is `"compileAsync"` on a prepared first use, `"cache"` on reuse, `"render"` on synchronous creation and `null` when no RT pipeline ran. The pass keeps the current variant, up to three recent variants and one pending compile.

When a view asks for more than any shader that is there, the nearest one goes on while the next one is made in the background. Three still draws everything in the camera view. What needs something that the old shader does not have waits with all sections of its ray instance. A solid surface already blocks the rays of shadows and occlusion, which only ask where it is, and comes into reflections and indirect light with the new shader. A cutout, a layer or a decal stays out of all rays until then, so that no ray takes an unknown hole for a solid. An effect that is new to the view, such as the reflections in glass, also starts with the new shader. `stats.pendingMeshes` and `stats.pendingPrograms` report this temporary gap, and the coverage report marks the draws with `surface-compiling`.

This needs another draw after this one. Use `{ backgroundCompile: true }` with `setAnimationLoop`. A page with a `requestAnimationFrame` loop of its own can pass a function instead. It is called once for each draw and returns whether another one follows. The native entry does both in a window. A draw that nobody follows up, and the first one of a page with its own loop, makes its shaders at once.

With nothing to go on with, a loop of `setAnimationLoop` shows the whole view in raster, reports `pipeline-compiling` and resets temporal history. A later frame adopts the completed variant. A material program that does not compile is [left out](#materials-at-ray-hits). On any other failure the pass reports `pipeline-error` and logs the error. Retry with an explicit `compileAsync`. An explicit library pass compile always waits for readiness.

The first request starts immediately. Once a usable variant exists, the pass coalesces new variants that appear during loading. It submits the latest request after two unchanged main-view draw intervals or four intervals in total, whichever comes first. Driver compilation can take longer.

### Secondary hit scheduling

With hardware reflection queries, the indirect phase can separate the first ray intersection from material evaluation. The pass that traces also asks the radiance cache, and most rays end there. The GPU counts the other hits by surface program, builds a compact index, shades adjacent hits from the same bucket and combines results in the original pixel and sample order. Reflections in glass and water are another run of the same passes, with one ray for each pixel. The screen probes are a third, with 64 rays for each probe. All of them share one set of buffers. Subsequent crossings, transparent layers and bounces keep the inline shader. No hit list comes back to JavaScript.

- Leave `materialBinning` unset for automatic selection. The default separates the two with the radiance cache, where most rays need no shading and would wait for the few that do. Without the cache it does so once any material has a program of its own, as a node material has: its code slows down the rays that share a shader with it. When tiling is necessary, automatic selection also requires capacity for at least 131072 rays per tile. This limits repeated scan and dispatch overhead. Explicit selection bypasses both rules.
- Set `materialBinning: true` to separate them in every view, or `false` to keep inline shading. Visibility-only views, reflection reuse, ray counters, local media, dispersion and insufficient device limits or budget keep the inline shader. Sorting needs four extra storage bindings and a uniform binding.
- Check `stats.materialBinning` and `stats.materialBinningReason` for the selected strategy and any blocker. `stats.materialBinTiles` and `stats.materialBinBytes` report tiles and allocated buffer bytes used on this draw. In GPU profiles, include trace hits, hit offsets, group hits, shade hits and indirect light for every tile, and for the probes their rays, shade probe hits and probe light. Clears and copies can add time between these dispatches.

`materialBinBudgetMiB` limits scratch space per pass to 64 MiB by default. A smaller budget tiles the ray grid without reducing the sample ceilings, ray precision or output resolution. If even the minimum queue cannot fit, the pass shades inline. For a tile of P ray cells and S configured diffuse plus specular samples, reserve 32 bytes per hit record, 4 per sort index, 8 per sample for direction then radiance, and 16 per cell for the origin. The worst case is `P × (44 × S + 16)` bytes plus 112 bytes per allocated instance slot (rounded to the next power of two), 2064 bytes for header and histogram, 12 for indirect arguments and one aligned uniform record per tile. This covers the six active buffers, which have the size of the largest user. For the probes a cell is a probe with 64 samples, for glass and water a pixel with one. Acceleration structures, scene data, textures, render targets, driver allocation granularity and resources still in flight are separate.

The secondary shader omits unused standard map roles and shares the lookup when roughness and metalness always use the same texture slot. Changes to the set of roles can select a new variant. Texture IDs, transforms and uniform values remain runtime data. Direct secondary maps use shared sampler objects for magnification, minification, mip filtering, wrapping and anisotropy. The bind group rounds its direct map capacity up to a power of two within the device budget. Unused slots reference an active map. The engine creates no additional images for those slots. Diffuse and specular samples use one path call site with separate budgets so the driver can avoid duplicating the entire material graph.

### Textures at ray hits

A ray has no neighbors that tell how much of a texture its pixel covers, so the hit works that out. The two sides of the pixel start at the eye, turn with every reflection and grow with the whole way of the light. At the hit they are projected along the ray onto the triangle and then into its texture coordinates. `textureSampleGrad` does the rest: the level, the blend between two levels and the `anisotropy` of the texture are those of the hardware, as in the camera's view. A flat mirror shows a texture as sharp as the view itself does. A curved mirror or a rough surface spreads the light further, which this leaves out, so their textures are never blurrier than they should be.

Rays read the texture coordinates of a mesh with the same 32 bits as the camera. A wall whose texture repeats hundreds of times looks the same in a mirror.

How much of `uv` a unit of length of a triangle has stands next to its tangent, in bits that the record had to spare. It takes no memory of its own, and each triangle has its own number, so one mesh can mix large and small texels. It is there for skinned and morphed meshes too.

The tables for `uv1` to `uv3` have two unused numbers for each vertex. They say where the vertex is, in 21 bits for each axis of the geometry, and the hit works out from the three corners how much of the texture a unit of length has. The places are those without a pose: a skinned or morphed triangle can turn as it likes, but if it also grows, the level is that of its size at rest. A particle has the size of its quad in a word that its record had to spare.

These read level 0: maps on `uv1` to `uv3` of a mesh whose positions are only on the GPU, the packed layers of textures beyond the bindings, and the test of a cutout on a shadow or occlusion ray.

### Normal and bump maps at ray hits

A mirror shows the relief of a surface as the camera sees it, by the rules of three.js:

- **Tangents** follow `uv`, also for a map that reads another channel. Where a texture is stretched along one axis, its normals lean less that way. A mesh with a `tangent` attribute has tangents of equal length, along the channel of its normal map. A mesh with neither `uv` nor tangents shows no normal map, whatever channel the map reads.
- **From behind** a smooth surface turns the whole frame, a flat-shaded one turns the scale of the map, and a normal map in object space turns its result.
- **Bump maps** read `uv`, whatever the `channel` of the texture says. They take how much higher the next pixel is. So they are stronger from afar and weaker in a picture with more pixels, as in the camera's view.

The word next to the tangent keeps how fast `u` changes against `v` in steps of 6%, and how much a unit of length has in steps of 19%. A normal map only needs the first number. The strength of a bump map can be off by up to 9%. The frame takes the two axes as perpendicular, so a sheared texture leans its normals slightly differently.

### Objects outside the picture

Three makes the shader, the buffers and the textures of an object when it first draws it, which can take longer than a frame has. The first frame of a scene therefore takes every visible object through the camera passes, wherever it is. Outside the picture an object is drawn with zero vertices and without its render callbacks. Later frames do the same for objects that are new or have another material or geometry, for about 2 ms per frame. One shader can take longer than that, and the next frames then wait until it is paid off. `stats.earlyDraws` counts these draws and `stats.earlyMs` is their time.

The camera pass starts with the depth that the G-buffer has found, so the material of a surface only runs where nothing is in front of it. That needs both passes to agree on every surface. A frame goes without it, and `stats.depthReused` is false, while the picture shows a traced object with one of these:

- a render callback, on the object, its material or the scene, because only the camera pass calls it
- `colorWrite: false`, a blending other than normal, `stencilWrite`, or a depth test for what is behind
- a `polygonOffset` that pushes it back
- a node beside `colorNode`, `opacityNode`, `alphaTestNode`, `maskNode` and `fragmentNode` that discards, or an `outputNode` that rays cannot repeat

An object with `stencilWrite` that is not traced and a `BundleGroup` have the same effect. MSAA, a logarithmic depth buffer and `scene.overrideMaterial` do not use it either.

This makes the first frame of a scene longer. Use `compileAsync` to prepare it behind a loading screen. Another set of lights, another environment or another effect can need new shaders for everything. What is in the picture then gets them at once and the rest as time allows. An object that is added inside the picture is drawn right away and can hold up that frame. Objects with `visible = false` and those on layers that the camera does not show are not prepared. Neither are auxiliary cameras or views without rays.

Three draws an `InstancedMesh` as a whole: when one tree of a forest is in the picture, the vertex stage runs for all of them, in the G-buffer and again in the camera pass. Here the GPU asks every copy first and both passes draw only those whose sphere is in the picture. Rays still meet every copy, so shadows, reflections and indirect light do not change, and neither does the image. There is nothing to set. `stats.askedCopies` counts the copies that were asked. A mesh is drawn whole when

- all of its copies together have fewer than 4,096 triangles
- `frustumCulled` is `false`, as for every other object
- something other than the matrices places its vertices: `positionNode`, `vertexNode`, a displacement map, a morph target, or positions that change or are only on the GPU
- its material reads `instanceIndex`, which would be another number. A value for every copy in an `InstancedBufferAttribute` has no such limit
- it has several materials, a render callback, an indirect draw, or more than eight values for each copy

A mesh that is new, or that comes back after it was out of the picture, is drawn whole for a frame or two.

Try [Spectral Bloom](sample/spectral-bloom.ts) with `node cli/threert.ts build webgpu/sample/spectral-bloom.ts --renderer hybrid --out out/bloom --quality medium --ray-sampling sobol --render-scale 1 --analyze-frames 120`. Run the executable with `--window --mode hybrid --size 1280x720`. Use 1–3 for wide, macro and mirror views, 4 for the tour, M for selected material layers, V for local media, arrow keys to orbit and Space to pause.

### Changing visibility

Triangle normals, UVs and vertex colors retain their storage ranges by geometry and attribute layout. Gather first reserves the active ranges, then assigns the final offsets to instance rows. A traversal reorder needs no triangle upload. Newly visible objects take available gaps before the table grows. The pass compacts the table when gaps exceed a third of its size or would otherwise force allocation or a storage limit fallback. A genuinely oversized live view still falls back. An edited attribute needs its usual Three.js version change or dynamic usage. The vertex buffer, index buffer and material are tracked separately.

Use `normalUploadBytes` for the normal table. The corner records for UVs and vertex colors count towards `materialUploadBytes` with the instance, property and texture transform tables. These counters measure buffer writes. A new buffer or compaction can still cause a larger write. Texture layer copies are tracked separately.

For example, [Tide Garden](sample/tide-garden.ts) combines animated water, grass, cloth, glass, smoke and a moving character. Press W to switch the wind and water motion, F to switch the particle proxies and G to toggle glass.

- [Vertex deformation](../packages/three/src/hybrid/passes/prepare/deform.ts) evaluates a supported local `positionNode` or standard `displacementMap` on the GPU before building the ray scene. Both raster draws and ray queries share positions. Local displacement, skinning, morphs and instance placement can precede `positionNode`. Inputs include rest and current position, normals, UVs, vertex and instance attributes and indices, time, uniforms and [buffers and textures](#vertices-from-data-on-the-gpu). Instances with individual deformations need a vertex stream per copy. Relative `setMorphAt` position and normal targets work with two or more instances and CPU-readable data. Keep bounds large enough for animation and mark attributes and images for update. Smooth normals follow the original geometry. Whatever moves the vertices, a BLAS with stable topology is updated in place. That needs every vertex to have a place: one that a program sends to infinity or to no number stays where it was before the program, for the camera too. The [motion pass](../packages/three/src/hybrid/passes/history/temporal.ts) tracks previous positions for supported deformations. `deformedVertices` and `deformationUploadBytes` track the work and the parameter writes.
- Secondary rays composite transparent geometry in distance order up to `maxTransparentLayers`. World effects can use custom RGB add, subtract or reverse subtract when each layer is affine in background color. The pass then looks for opaque surfaces. Decals and dielectric transmission have separate limits. Ordinary thin shadow casters attenuate each direct light with a color approximation. Supported TSL opacity and cutout nodes contribute to these shadows. Glass caustics and light transport through heterogeneous media remain outside this approximation.
- Sprites, points, lines, volumes and meshes with additive or custom blending are effects. Reflections on surfaces with a roughness below 0.4 show them, as three.js does when it draws the scene again for a mirror. Set `userData.threeRTEffect` to `true` and all rays meet an effect, so that it also lights its surroundings, or to `false` and none does. An effect with more than 32,768 particles needs `true`. `--effects world` or `{ effects: "world" }` stands for `true` on every effect, and `marked` leaves out those without a setting. Object settings override material settings. `threeRTComposite` takes precedence. A native WebGPU point covers one physical pixel. For a larger ray proxy use `{ diameter: 0.025 }`, in world units.
- [Particle batches](../packages/three/src/hybrid/passes/prepare/particles.ts) can read floating-point storage attributes written by Three on the same device. Use `{ batch: true }` for a marked classic point cloud. Check `effectInstances`, `particleBatches`, `computedParticles`, `particleUploadBytes`, `volumes` and `volumeTextures`. The upload count covers the particle pass only. The camera draws the original objects.
- The emitters of a fire or a storm stand in the same place, and a ray enters every structure whose box it crosses. So [all emitters share one](../packages/three/src/hybrid/passes/prepare/particle-sets.ts), which is built again in each frame in which one of them changes. Emitters without a change for 30 frames move to a second one while others still move. An emitter has a structure of its own if its material reads the object's matrix, or if it draws copies of a mesh and has a transform. Emitters with `userData.threeRTEffect` set to `true` share another one. The [check scene](sample/shared-effects-test.ts) draws effects both ways.
- Sprites that are objects of their own (`count` of 1) and have the same material are one batch: a dispatch, a hit record and an upload of the places that changed, however many they are. `particleBatches` counts it once. A sprite has a batch of its own if the color of its material asks for the object, such as `userData()` in a `colorNode`, or reads geometry attributes other than `uv`. What only places the sprite may do so. So give sprites that look the same the same material. That also saves time on the CPU, because the questions about a material are asked once for all of its sprites. A `threeRTEffect` or `threeRTComposite` on the sprite itself asks them again, so set these on the material. The [check scene](sample/single-sprites-test.ts) draws them both ways.
- Sprites in the same place, such as a core and its halo or a bar and its background, or beside each other in a plane, show in reflections as they do in front of the camera. A ray goes on a little behind each sheet that it has passed, and would meet only one of several in a plane. Their quads therefore stand [in layers](../packages/three/src/hybrid/passes/prepare/particles.ts) 0.15 mm apart (0.075 times `normalBias`, and more far away). The order is that of the camera, by `renderOrder` and then by the object, also in a mirror that shows their other side. A sprite without another one at its distance from the camera stays where it is. The particles of an emitter take 32 layers in turn, up to 2.4 mm from their place. Each layer counts towards `maxTransparentLayers`. One query of a path finds all the sprites and lines up to the next other surface, so many of them on top of each other do not take a query each. (Meshes do, and so do sprites whose material asks for the object.) Lines and meshes have no layers: rays meet only one of several see-through meshes in the same plane. The [check scene](sample/same-place-test.ts) compares both sides with the camera.
- [Frostfire](sample/frostfire.ts) combines animated billboards, a flipbook, GPU simulation, soft particles, a dynamic line network, deformed ribbons and a volume. Run `node cli/threert.ts build webgpu/sample/frostfire.ts --renderer hybrid --effects world --quality medium --reflection-mode hardware --reflection-samples 4 --ray-sampling sobol --out out/frostfire`. Press `0` for the tour, `1` to `5` for cameras, Space for a burst, `H` for heat distortion, `P` to pause and `R` to rewind.

For billboard effects, keep the opaque scene depth and composite transparent draws with depth testing before bloom. The camera can then see rain or steam behind a foreground object. A secondary ray needs its own representation to see those particles. Render display-space UI after tone mapping.

## Explicit pass API

New applications create a `HybridRenderer`, which installs the pass itself. When you package your own runtime bundle around an existing `WebGPURenderer`, install the pass on that instance. Keep the application's existing draw calls.

```ts
import { enableHybridRayTracing } from "@threert/three/hybrid";

await renderer.init();
const rt = enableHybridRayTracing(renderer, {
  quality: "medium", shadows: true, ambientOcclusion: true,
  reflections: true, globalIllumination: true, denoiser: "temporal",
});
await renderer.compileAsync(scene, camera);
renderer.setAnimationLoop(() => renderer.render(scene, camera));
// rt.enabled = false bypasses the pass. rt.resetHistory() invalidates a cut.
// rt.dispose() restores the renderer's methods and releases the pass.
```

To select an offscreen view yourself, use `createHybridPass` and optionally call `await pass.compileAsync(scene, camera)` while that target is bound. Choose one integration per draw. An application that already calls the pass should use a normal bundle and the native executable's `--script app.js --window` options.

```ts
import { createHybridPass, rayTracingOptions } from "@threert/three/hybrid";

await renderer.init();
const pass = createHybridPass(renderer, rayTracingOptions({
  quality: "high", upscaler: "fsr", renderScale: 0.75
}));
renderer.setAnimationLoop(() => {
  renderer.setRenderTarget(hdr);
  pass.render(scene, camera);
  renderer.setRenderTarget(null);
  post.render();
});
// Stop the loop, call pass.dispose(), then renderer.dispose().
```

Use `light.castShadow`, `mesh.castShadow` and `mesh.receiveShadow` as in three.js. `available` describes hardware support. The explicit pass also exposes `bounceAvailable`. Read `stats.active` after each draw. Copy `stats` if you need to retain it. It reports `instances`, `skippedMeshes`, `skippedCopies`, `blasBuilds` (all BLAS commands), `blasRebuilds`, `blasQualityRebuilds` (a subset: their turn after many updates in place), `blasRefits`, `blasReused`, `instanceUpdates`, `tlasBuilt`, position and material upload counts, texture fallbacks, render and ray dimensions, `historyFrames`, `upscaler`, `denoiser` and `reconstructionFallback`. Create a new pass to change options. The automatic adapter and the per-instance API leave nested rendering alone.

## Ray sampling

Sampling and the [reflection path](#reflection-paths) are independent. Use `--ray-sampling` and `--reflection-samples 0..64` at build time or launch. The latter sets the number of first-segment samples per ray cell. Zero disables reflections. A launch flag wins over the bundled default. With `--shortcuts`, F9 recreates the pass and resets its history.

| `raySampling` | What changes |
| --- | --- |
| `sobol` (default) | The [shared Owen-scrambled sequence](../gpu/shaders/sequence.wgsl) jitters two dimensions of each stratified pattern. Shadow lights, AO, diffuse and specular have separate shifts. The sample counts stay fixed unless diffuse reuse is enabled, apart from [rough reflections](#rough-reflections). |
| `adaptive` | Use the Sobol pattern and classify each receiving ray cell before tracing. Shadow, AO, diffuse and specular counts can vary independently up to their configured ceilings. |

The [temporal filter](../packages/three/src/hybrid/passes/history/temporal.ts) looks for the history of a shadow or a smooth reflection on the same surface, so it checks the reprojected depth, normal and receiver identity. Diffuse light and what the probes give to rough reflections belong to the whole pixel, whatever part of it the jitter shows. They take the four nearest pixels of the last frame that are not apart in depth. Otherwise a wall with fine detail would lose its light in every frame. History loss restores the full counts for contributing lobes. Adaptive sampling skips reflections on fully rough standard materials with a known zero response. A roughness map, node-controlled roughness, custom fragment or clearcoat keeps the reflection path available. Broad, low-metalness lobes use fewer samples away from grazing angles when stable. In a warm frame, near-constant visibility can reduce shadow and AO work. An exponential estimate of relative diffuse and specular errors, motion and material properties guide the other two budgets. A sharp mirror can drop to one reflection. On smooth receivers the [virtual image](../gpu/shaders/reflection.wgsl) gives a second history coordinate, checked against the previous surface and ray distance. A clear miss on a mirror discards the old reflection. A moving reflected object can still disagree with this local approximation.

At low speed, diffuse light uses a wider neighborhood to bound history. Adjacent pixels in a reduced ray grid share samples, so the bound follows the spatial resolve radius. Nearly black neighborhoods also check four outer taps for sparse light. An entirely dark neighborhood clears the old signal. Fast motion keeps tight bounds. These taps only limit the old value while a signal is blended with its history. They add no extra dispatch or spatial averaging. Reflections have [bounds of their own](#reflection-filtering-and-diagnostics).

Feedback uses the existing velocity and diffuse history alpha channels. The reprojection dispatch runs before tracing. No per-pixel data goes back to JS in production. `stats.raySampling` is the effective mode, or `null` for a raster draw. Adaptive requests use `sobol` when the built-in lighting accumulation is off, including spatial filtering, OIDN and joint reconstruction such as active DLSS Ray Reconstruction. With no time accumulation or motion history, a still view keeps a stable pattern. Separate super-resolution can run after the built-in filter. Call `resetHistory()` on explicit cuts.

### Rough reflections

A wide lobe changes slowly across the picture, and above a roughness of 0.25 the diffuse rays sample it too. With diffuse rays and accumulated lighting history, `reflectionSamples` therefore falls from its full value at roughness 0.3 to a quarter at 0.4, and never below one. This holds in both sampling modes. The weights of the two kinds of rays follow their counts, so the brightness stays the same apart from the radiance limits. The count stays full with the `spatial` or `off` denoiser and with joint reconstruction.

Without diffuse light, surfaces from a roughness of 0.4 on send no reflection rays and keep the environment. That is where the [probes](#screen-and-world-probes) take over with diffuse light. Indoors, nothing then hides the environment from a rough surface but the ambient occlusion. [`reflectionRoughness`](#large-scenes-on-mobile-gpus) moves the bound.

### Small sources in glossy reflections

[Direction sampling](../packages/three/src/hybrid/passes/reflections/emitter-sampling.ts) can spend one of N reflection samples on a mixture of up to four small emissive regions. They lie within twenty widths of the lobe, because its tails are long and an ordinary ray that meets a lamp there by chance shows as a spot. The other N - 1 samples use the ordinary visible-normal distribution. With lighting history, a single ray randomly picks either strategy with equal probability on full and half grids. The spatial resolve combines weighted radiance and tap weights across compatible opaque receivers. A lone ray keeps its original distribution on transparent panes and whenever lighting history is disabled.

Both strategies account for the full mixture density, including overlaps. When there is no useful proposal, or the surface is a mirror, the original sequence runs unchanged. Every sample follows the configured tracing and shading path, including visibility through transparent layers. Proposals never supply colour or visibility. The renderer still limits radiance and normalizes the glossy response, so residual bias is possible at low sample counts.

The CPU fits connected components of rigid, single-section meshes with static vertex data and HDR emission (a linear colour component above one). It fits up to 4,096 triangles per geometry range. Instances share the local fit. Table capacity bounds the number of copies processed. A view without lighting accumulation or hardware support uses the 16-entry uniform budget without retaining a per-instance feedback table. Custom emission programs, deformations and other ineligible sources remain visible to ordinary rays.

On the inline path with lighting history and a spare storage binding, [GPU feedback](../packages/three/src/hybrid/passes/reflections/emitter-feedback.ts) uses ordinary reflection hits to prioritize sources in a 4 by 2 grid of screen tiles. The score favours high energy in a small solid angle. Decaying first and second moments of hit positions relative to each source refine the direction and aperture of partially visible emitters. Each tile shortlists up to 16 regions using the current transforms. A cold view, an unsupported device or a set of at most 16 regions uses the uniform shortlist.

Each view tracks at most 16,384 regions, 65,536 instance slots and 262,144 triangle indices. `stats.reflectionEmitterBytes` reports allocated GPU bytes. The feedback buffer grows on demand to at most 4.32 MiB. Feedback stays on the GPU and uses the existing reflection direction budget. A path that reaches a source behind glass can issue additional intersection queries.

Reflections other than mirrors are averaged in a compressed range, scaled by `toneMappingExposure`, so one bright ray in a broad lobe cannot outweigh its neighbours. What counts is the light that a ray adds to the mean, its weight included: a ray sent to a lamp is bright and has a small weight, so it is no outlier. The history keeps nearly all of their light. Only the displayed image is compressed hard, in the first frame after a surface comes into view.

**Ray limits.** A ray that finds a small lamp by chance is far brighter than its neighbours and shows as a spark. One ray of a reflection, or into a cell of the radiance cache, therefore counts for at most 40 times white, at any roughness. White is meant after the exposure, so lamps in candela with a small `toneMappingExposure` give the same picture as lamps near one with an exposure of one. The [probes](#screen-and-world-probes) have a lower limit and find the exposure in the same way.

### Independent ray resolutions

Each effect inherits `rayScale` unless its own scale is set. The presets [set that of the shadows](#quality-and-reconstruction). A joint denoiser gets full resolution for all of them. The CLI accepts the same values at build time and launch. This example keeps mirror detail while reducing the number of shadow, AO and diffuse receivers. With `low`, `medium` and `high`, a cell of four pixels has a single shadow ray for each light then, unless `shadowSamples` asks for more.

```sh
--shadow-ray-scale 0.5 --diffuse-ray-scale 0.5 --reflection-ray-scale 1
```

A scale of 0.5 traces one receiver per 2×2 block, including partial blocks at the right and bottom edges. Scales are relative to the primary render size after `renderScale`. Glass and water that see through have a reflection ray for every pixel, whatever the scale. The primary raster and output dimensions stay unchanged.

`stats.rayWidth` and `stats.rayHeight` give the finest active dispatch extent. Inspect `shadowRayWidth` and `shadowRayHeight`, `diffuseRayWidth` and `diffuseRayHeight`, or `reflectionRayWidth` and `reflectionRayHeight` for individual grids. Disabled signals do not raise the dispatch resolution. Counters measure scheduled samples on eligible surfaces.

Uniform grids share one spatial filter. Mixed grids use a separate neighbourhood for each resolution. Shadows and AO are dispatched on the finest active grid, and the rays for diffuse light and reflections together on the finer of their two, so finer shadows leave their cost as it is. The extra filtering and divergent ray workloads can outweigh the savings in a light scene. Compare GPU timestamps at the same render size, sample limits and camera path before changing a quality profile.

### Sampling and history ownership

- [Window settings](entry/lighting.ts) resolve launch and build preferences once, before input handling. Scene content never selects a preset.
- [Sampling options](../packages/three/src/hybrid/settings/options.ts) determine resource requirements when a pass is created. Motion guides can be required even without local lighting accumulation. Velocity is shared by feedback and reflection reuse.
- [Reconstruction](../packages/three/src/hybrid/passes/upscale/reconstruction.ts) can take over accumulation for a single view. The [temporal filter](../packages/three/src/hybrid/passes/history/temporal.ts) reports who owns lighting history for that draw. Pipeline selection and its feedback bindings use the effective sampling mode.
- On the GPU, a geometry match is only the first check. A shadow that starts over gets its full budget, while the other signals of the same receiver keep their history. For a glossy reflection, motion of at least one ray cell restores the full reflection budget unless the lobe is broad and weak. Motion excludes camera jitter. The [sampling mask](../packages/three/src/hybrid/shared/sampling.ts) travels in the existing velocity texture.

Native reconstruction receives depth and motion to test coverage. A ray history of one sample is common at static silhouettes and paving joints as subpixel sampling moves between surfaces. Treating every such pixel as fully reactive makes those edges shimmer. So the [native input packer](../gpu/crates/reconstruction/src/pack.wgsl) marks no pixel reactive, and only a camera cut resets the whole view.

### World radiance cache

Every view with indirect rays and a temporal or joint denoiser keeps a hash table of the light leaving the surfaces around it, and of the indirect light arriving there. A ray that lands on a known cell takes its light from there, with no material, light or shadow ray at the hit. Rays from every direction share a cell, so it holds the light of a surface at least 0.4 rough, and a mirror, coat or window is never stored. The table holds 262,144 cells in 21 MiB. `stats.radianceCache` tells whether it runs and `stats.radianceCacheBytes` its memory. `stats.radianceCacheReason` is `temporal-required` without such a denoiser and `storage-limit` when the device has no spare binding or buffer room. Rays then follow their own paths to the configured length. For a reference image use `denoiser: "off"`.

- **Keys.** A cell is a voxel of world space with one of six directions. It is 12.5 cm wide up to 5 m from the camera, 25 cm up to 10 m, and twice as wide for each further doubling of the distance, whatever the lens. Rays read up to half a cell beside their hit to hide the grid, on the side that they came from. Beside a thin wall that can still be the other room, which leaves less than one percent of its light. A cell that reads the light arriving at itself stays at its own point. A cell that no ray has looked at for 64 frames makes room for another.
- **Detail.** A ray looks a cell up only when its lobe has spread wider than the cell. Mirrors and nearby hits are shaded in full with their own material and direct light, and take only the arriving indirect light from the cell. Where no cell knows it yet, they show the scene's ambient light. Transmissive, unlit and blended surfaces never enter the table.
- **Renewal.** Rays of the picture only ask for cells, and the cells get their light themselves. A ray that finds a cell without light asks for it at once, and one in eight 8 x 8 tiles of the ray grid asks again for the cells it uses. The first ray to ask for a cell in a frame gives it a new point to trace from, so a cell that a wall divides does not stay on one side. The order of rays varies on a GPU, so two runs of a scene can differ in a few pixels. Set `radianceCache: false` to compare them exactly. Up to 8,192 cells a frame trace a short ray back to their own surface and shade it, with its material and shadow rays to the lamps. The result replaces the old light. If the surface has gone, the cell is empty. Gloss is spread over all directions, because every ray reads the same value.
- **Arriving light.** Up to 5,120 cells a frame trace 16 rays over the cosine lobe. Where the diffuse rays have half the resolution, as in all presets but `ultra`, those that no reflection ray has met trace eight. A cell remembers five turns, or about twelve frames where its turns are further apart, but at least two turns. Light goes from cell to cell, and each adds the time that it remembers. The rays read the table at their hits, so light gathers more bounces from frame to frame. A cell can lie inside a wall or behind it, so the hidden side of a solid surface is black to them. A cell keeps the light of the lamps apart from the light that arrives, and puts the two together again every frame.
- **Order.** For both kinds, new cells come first and then those that have waited longest. For arriving light, a cell seen in a mirror counts as waiting four times as long.
- **Sharing.** Sixteen rays are too few for a smooth mirror. So the arriving light is averaged with the cells next to it on the same plane, three by three, first along rows and then along columns. Each cell also traces a short ray to all four sides. A cell next to a wall can reach behind it, so it shares nothing in that direction. Outgoing light is not averaged, because it has the detail of textures and shadows.
- **Change.** Cells need no signal from lamps, objects or materials, because each takes its turn again within a few frames. The same holds for the sun and the sky. Bounced light takes one or two seconds to fade from a closed, bright room after the only lamp goes out. Cells belong to the world, so a camera cut keeps them, and another scene empties them. Call `resetHistory()` to empty the table.

`cacheHits` and `cacheMisses` count lookups by rays that may use the table, and `cacheUpdates` the cells renewed. `cacheCells` counts the cells in use: a table that is almost full has no room for new places, and their rays light every hit by themselves. `reflectionBypasses` counts adaptive receivers with a nonzero reflection limit that need no reflection ray.

```ts
const pass = createHybridPass(renderer, {
  ...rayTracingOptions({ quality: "medium", raySampling: "adaptive" }),
  samplingCounters: true, reflectionCounters: true,
});
pass.render(scene, camera);
console.log(pass.stats.raySampling, await pass.readSamplingCounters());
console.log(await pass.readReflectionCounters());
```

Counters require opt-in. Read them after an active render for diagnostics only. Sampling counters report scheduled samples and their limits on eligible receivers. `cold` counts cells with no validated history in adaptive mode. Reflection counters count directions after the hemisphere test and separate hardware queries from screen hits. Neither counts the complete secondary path. Both sets share one optional storage buffer. Each explicit read maps its own range and waits for GPU completion. Leave both options off when timing.

```sh
npm run build:hybrid
./out/hybrid/threert-hybrid --window --ray-scale 0.5 --scene orrery --ray-sampling adaptive
./out/hybrid/threert-hybrid --scene gallery --live --ray-scale 0.5 --frames 8 --ray-sampling adaptive --sampling-counters
npm run bench:hybrid:sampling
npm run profile:hybrid:cpu -- --sampling --warmup 30 --frames 90
npm run compare:hybrid:sampling
npm run reel:hybrid:sampling
```

Pass `--sampling --instances --spread` to `profile:hybrid:cpu` to check scattered edits with 1,024 and 16,384 instances. Use `--sampling --app <build directory>` to compare the two sampling modes with the application's own lighting settings. The profiler requires active tracing in each requested mode. Use a fixed simulation when comparing app runs.

The benchmark runs five rotated orders with separate processes for GPU timestamps, serialized frame time and counters. The comparison uses 90 measured frames per scene. It compares both a full-resolution spatial reference with 64 reflections and a half-resolution temporal reference with 48. Both have residual sampling error. The offline page at `out/hybrid/sampling.html` embeds lossless frame 119. Use `THREERT_FILM_DIR` to place the PNG sequences on a large drive. Use the same directory for comparison and video generation. Reuse captures with `--analyze` or rebuild only the page with `--html`. Video generation needs `FFMPEG` or an ffmpeg executable with libx264 on PATH.

### Screen and world probes

Diffuse light comes from probes, not from the rays of each receiver, so `diffuseSamples` only has to be at least one. Set `screenProbes: false` for rays of each receiver. The probes need the radiance cache. `stats.screenProbes` tells whether the probes run and `stats.screenProbeBytes` their memory. If they cannot run, `stats.screenProbesReason` tells why, and each receiver traces its own rays.

- **Screen probes.** One pixel of every 32 x 32 holds a probe, or of every 16 x 16 where diffuse rays run at full rate, as in the ultra preset. Up to half as many are added where a surface has none that fits. A probe sends 64 rays over the sphere. Directions that do not matter to the surface give their rays to those where light came from in the last frame. Three passes average each direction with the probes beside it. A pixel takes the light for its own normal from the four probes around it. Reflections rougher than 0.4 also come from the probes, and those of a rough surface under a [clear coat](#dynamic-lighting-across-views).
- **World probes.** Rays of the screen probes end after a few metres. Probes on a grid in the world hold the light from beyond. Four grids surround the camera, the finest with about one metre between probes, and each next one twice as wide. Only the probes beside a visible surface exist, and about 150 of them trace every frame, new ones first. Each sends 256 rays. Where diffuse rays run at full rate, those within 40 metres of the camera send up to 1024, most of them in the directions that matter. What a probe finds replaces what it had, so the light in the distance keeps up with a fast time of day. They take 163 MiB in one binding, more than the 128 MiB that WebGPU guarantees.
- **History.** A pixel averages the light of the probes over ten frames. Where more than 2% of the rays of the probes around it meet something in motion, it averages fewer, down to a single frame at 10%, and those probes share light with more of the others instead. So the light of a moving thing keeps up with it. When the sun or the sky gets more than four times as bright within a frame, or falls to less than a quarter, all world probes are traced anew and the average starts over. All directional lights count as one sun, the brightest of them, and the environment, hemisphere and ambient lights as one sky. What is too dark to see at `renderer.toneMappingExposure` does not count, so a sunset ends without noise.
- **Ceiling.** A single ray counts for at most ten times white, after the exposure. With `createExposureMeter()` this follows the metered gain. An application with a meter of its own should keep the exposure in `renderer.toneMappingExposure`.
- **Occlusion.** Between two probes, contacts and small creases are lost. With `aoSamples`, short rays from each receiver shade them. The rays end half way to the next probe, whatever `aoRadius` allows, because the probes already know what is wider. `material.aoMap` and `aoNode` darken the light of the probes too. The rays of receivers find the creases of the mesh by themselves and take neither.
- **Limits.** Without `aoSamples`, light changes over at least a few pixels, so contacts and small creases look flatter than with rays per receiver. A view less than about 200 pixels wide is too dark, or 100 with probes every 16 pixels, because few of them fit into it. World probes that have just appeared are too dark for a moment, because the cells they read are not filled yet. Their rays always leave in the same directions, so a small bright lamp can light a nearby wall too much. Distances are in metres. A scene in another unit still works, but the grids do not fit it. Behind something bright and fast, where few rays still meet it, its light trails for some frames.

### Light volume

Glass, water, smoke and other see-through surfaces take their indirect light from a grid of cells in the air: the diffuse light, and reflections rougher than 0.4 or on layers that no ray looks from. This holds for standard, physical, Phong, Lambert and toon materials without an environment, a `lightsNode` or a custom fragment of their own. It takes the place of the environment and of ambient light, so nothing glows with the sky in a closed room. The volume needs `diffuseSamples` of at least one and runs only while the camera sees such a surface or the scene has [lit fog](#lit-fog). `stats.lightVolume` tells whether it is in use and `stats.lightVolumeBytes` its memory, about 11 MiB. Set `lightVolume: false` to leave these surfaces the environment.

- **Cells.** A cell covers 64 x 64 pixels, or 32 x 32 where diffuse rays run at full rate, as in the ultra preset. There are 26 of them in depth, four for each doubling of the distance, up to some 90 metres. Cells behind the solid surfaces rest, so no light comes through a wall from outside. Each of the others sends nine short rays over the sphere. They end where the light of a small set of world probes of its own takes over.
- **Filter.** Every direction averages with the same one of the cells up to three steps away, then the light of a cell with that of the last frames. A cell keeps the light from all sides and the direction most of it comes from.
- **Limits.** Light in the air changes over several cells, and a cell knows only how much there is and its main direction. Where nearly all of it comes from one side, a surface that faces it is about a quarter too dark. A small object near a bright opening can be too bright, and a rough reflection shows where the light is but no shapes. The rays of its probes always leave in the same directions, so tiny bright things far away can be missed. Lamps that are three.js lights are not affected, because they light the surface directly.

### Lit fog

three.js gives fog one color for the whole scene. With `volumetricFog: true`, in the options or in the `hybrid` settings of a project, the lamps, the sun and the surroundings light `scene.fog`: a street lamp gets a halo, a window lets a shaft of light into a room, and the air in a shadow is dark. This works for `THREE.Fog` and `THREE.FogExp2`, without any change to the scene or its materials. A `scene.fogNode` keeps what it has. The fog needs the light volume, which then runs in every view with fog. `stats.volumetricFog` tells whether it is in use and `stats.volumetricFogBytes` its memory, which grows with the picture: 24 bytes for each cell.

- **Density.** three.js still decides how much of a surface the fog hides. Only the color of the fog is replaced, by the average light between the camera and the surface.
- **Cells.** A cell covers 16 x 16 pixels. There are 64 of them in depth, up to 60 metres, from under half a metre deep at the camera to almost two at the far end. Each one sends a shadow ray to the sun and to every lamp in reach, from another place in every frame, and averages with the last frames. The light from all other sides comes from the light volume. A light without `castShadow` shines through walls here too.
- **Far away.** Behind the cells the fog has the color of `scene.fog`. Choose one that suits the light of the scene.
- **Sky.** three.js leaves the background without fog, and so do most applications with a dome of their own. Both get the fog of the cells in front of them. A dome counts as sky if it shows its back side, has `fog: false` and is farther away than the cells.
- **Limits.** Reflections and diffuse rays see fog in its fixed color. Light that the fog has scattered does not light surfaces or other fog. Lights that calculate their light with nodes of their own do not light it. Shafts thinner than a cell are blurred. A little of the light outside, about one percent, shows in the fog of a closed room.

## Reflection paths

Use `--reflection-mode` when building or launching a desktop application. A launch override takes precedence over the bundled setting. With `--shortcuts`, F8 recreates the pass and resets history. The same options work with `enableHybridRayTracing` and `createHybridPass`. Keep the scene, camera, quality and bounce count fixed for a comparison.

| Mode | First specular segment | Cost that remains |
| --- | --- | --- |
| `hardware` (default) | Query the scene and evaluate the secondary material at the hit | Full hardware traversal and hit shading |
| `screen-first` | Follow a projected ray through 16×16 and 4×4 depth intervals. Accept a visible surface only after a pixel test, an edge check and history validation. On failure, trace the original ray in hardware | Depth reduction, up to 48 search steps, validation and hardware misses from the screen search |
| `hit-reuse` | Perform the hardware intersection. Reuse previous linear color when the current visible instance and surface match the hit | All hardware queries, projection, validation and remaining hit shading |

Both alternatives require hardware ray queries. Shadows, AO, diffuse rays, later specular segments and the scene update still use the original path. Zero reflection samples disable the added work. Neither strategy modifies three.js or the application's meshes. The renderer applies no automatic per-tile classifier.

A previous color lookup follows the **hit surface's** motion. Reprojection verifies identity, depth and orientation. The first frame, a detected camera cut, a resize, a changed output target, a history reset or an invalid projection will use the hardware path. For a complete RGBA16F target, the pass preserves resolved color with a GPU copy. Reconstruction and canvas rendering use the internal linear HDR target before its next clear. A partial draw that cannot provide a complete color view skips color reuse. In non-temporal modes, enabling either shortcut still needs motion and history textures.

These methods approximate reflected radiance. One depth layer cannot represent every transparent, hidden or thin object. Reprojected color was evaluated from a different view and time. Restrictions on glossy hits reduce mirror feedback. Ordinary material color, emissive, map version and instance tint edits invalidate the affected surface history. Node and physical hits evaluate current shading. Global fog and local volumes disable camera color reuse through the first clear frame. Indirect light changes, translucent layers and view-dependent highlights can still disagree. Call `resetHistory()` after discontinuous changes the renderer cannot detect. Use `hardware` when exact first intersections and current hit shading matter.

```ts
const pass = createHybridPass(renderer, {
  reflectionSamples: 4, reflectionMode: "hit-reuse", reflectionCounters: true,
});
pass.render(scene, camera); // Prime the history on the first frame.
// At the next animation frame, after the application updates the scene
pass.render(scene, camera);
console.log(pass.stats.reflectionMode, pass.stats.reflectionHistory);
const counts = await pass.readReflectionCounters();
pass.dispose();
```

`reflectionHistory` reports whether a previous view is available. Each lookup is validated independently. Optional counters report `rays`, `screenHits`, `hardwareQueries`, `hardwareHits`, `reusedHits` and `shadedHits` for the first segment after hemisphere rejection. The read returns `null` if counters are unavailable. Atomics and readback affect timing. Leave counters off in normal use. The headless demo prints one record per frame with `--reflection-counters`.

```sh
./out/hybrid/threert-hybrid --window --ray-scale 0.5 --scene gallery --reflection-mode screen-first
./out/hybrid/threert-hybrid --scene gallery --live --ray-scale 0.5 --frames 8 --reflection-mode hit-reuse --reflection-counters
npm run bench:hybrid:reflections
npm run profile:hybrid:cpu -- --reflections --warmup 30 --frames 90
npm run compare:hybrid:reflections
npm run reel:hybrid:reflections
```

The [benchmark](../tools/bench-hybrid-reflections.ts) runs all six orderings on a Vulkan ray-query adapter. It separates diagnostic counts, GPU timestamps and offscreen frame durations. The [comparison](../tools/compare-hybrid-reflections.ts) uses that same build, runs a 41-pose visibility test and writes `out/hybrid/reflections.html`, original stills and JSON measurements. Set `THREERT_FILM_DIR` to a volume with several GiB free before recording. Use the same location for the optional [movie](../tools/reel-hybrid-reflections.ts) and provide `FFMPEG` with libx264.

## Reflection filtering and diagnostics

The built-in temporal lighting filter gives reflections a history of their own and a spatial pass when reflection rays are enabled. Set `reflectionDenoising: false` on the pass to see them without the spatial pass. The history is the same. [Joint reconstruction](#dynamic-lighting-across-views) has a history of its own for them. A display upscaler can still run after the built-in filter.

The view keeps geometric motion across light edits. Up to three lights have a [channel of the shadow mask](../packages/three/src/hybrid/shared/shadow-channels.ts) each. With more, a second texture says which lights the channels have at each pixel. The filters look a light up there, so it keeps its history where a neighbour or the last frame has it in another channel. This layout stays once a view has had more than three lights, and all shadows start over when it begins. Ambient occlusion, diffuse light and reflections each remember how they were made, for example with rays or with probes. One that is made in another way starts over alone. An actual camera cut still discards screen history. A jump of the sun or of the sky discards the old light of the probes, a lamp that moves its own shadow, and motion can shorten history within its bounds.

A reflection has two possible pasts: that of its surface, and that of the place where the last frame showed the same image in the surface. The filter takes that of the image, unless that of the surface is closer to the light around the pixel in this frame. A fifth of the image stays even then. This light is the mean of 21 pixels, and with half as many rays in each dimension they stand two pixels apart, since the four of a cell share their rays and would agree on their noise. Below a roughness of 0.045 they stay side by side: a mirror has little noise, and wider surroundings would let through a past that no longer fits. The past may be one standard deviation away from it, or two at a pixel without a ray of its own. A past from farther away is held to this range and counts for fewer frames, so a reflection that changes soon follows while one that only has noise adds up. The reflections of a surface that stands still on the screen add up over 12 frames, or over fewer down to three when it is almost a mirror. What a moving surface shows moves in its own way, and the smoother the surface, the more that shows. So it keeps three frames when it is smooth, and up to 12 when it is rough. A light, an object or a material that changes therefore needs no signal. Adaptive sampling uses the variance of a visible reflection, and how well its past fits, to raise the budget of the next frame within its configured limit.

Two `r32uint` textures store the mean and standard deviation of log energy and the number of frames. `stats.reflectionDenoisingBytes` reports this allocation, eight bytes per internal pixel at steady state. A dynamic resize transfers the current record with the same nearest sample as its guide and radiance.

The display pass checks four neighbours, or twelve in a disk of up to 24 pixels while a rough reflection is noisy or new. The disk turns with every pixel and frame, so remaining noise is fine grain. It checks surface identity, plane separation, normals and lobe width. Narrow lobes also compare hit distance and brightness. In a noisy or new broad lobe these differences say little about the surface, so the pass ignores them. Misses can contribute to a broad lobe. Sharp mirrors bypass this pass. The next frame reads the temporal result, preserving the signed environment correction and the current hit distance.

Call `await hybrid.readReflectionDebug(view)` after an active draw. The native entry renderer exposes the same method. It returns `null` when no independent history is available, or `{ width, height, pixels }` with tightly packed RGBA8 data in render resolution, top row first. Only an explicit request compiles the diagnostic kernel and reads back a frame. Capture diagnostics separately from timing.

| View | Display |
| --- | --- |
| `motion` | Current-to-previous displacement without jitter. Red and green encode ±16 render pixels, blue shows magnitude. |
| `hit-distance` | Logarithmic distance, black for misses, white at 255 world units and beyond. |
| `roughness` | Resolved receiver roughness from zero to one. |
| `history-age` | Frames that the reflection stands for, divided by the configured history limit. |
| `disocclusion` | Red marks cold surface history, including resets. Amber marks a fresh reflection on a retained surface. |
| `variance` | Standard deviation of log energy, saturated at one stop. |
| `ray-budget` | Scheduled primary reflection samples per ray cell divided by the configured ceiling. Use reflection counters for executed queries. |

`reflectionDebugViews` lists the names. With `--gpu-profile`, inspect `ThreeRT reproject`, `ThreeRT shadow history`, `ThreeRT diffuse history`, `ThreeRT reflection history` and `ThreeRT reflection denoise`. A combined region carries more than one label and counts once. The last label measures the spatial pass.

## Quality and reconstruction

`enableHybridRayTracing`, `rayTracingOptions` and bundled applications use the same presets. The default is `high`. The profile sets a starting value for each field. An executable flag overrides the corresponding build flag, which overrides `threert.json` → `hybrid`. A change to `quality` only affects fields with no explicit value.

| Preset | Shadow / light | AO | Shadow and AO dimensions | Diffuse | Specular | Reflection segments | Ray dimensions | Render scale |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| low | 1 | 1 | 1 | 0 | 0 | 1 | ½ | ½ |
| medium | 1 | 2 | 1 | 2 | 2 | 1 | ½ | ⅔ |
| high | 1 | 3 | 1 | 4 | 2 | 1 | ½ | 0.87 |
| ultra | 4 | 24 | 1 | 8 | 4 | 2 | 1 | 1 |

The four sample counts are rays per ray cell. At ray dimensions of ½ a cell covers four pixels of the primary view, and at 1 a cell is a pixel. An explicit count replaces that of the preset and is one for the same cells: `shadowSamples: 4` is four rays per light for every pixel. Every preset sets `shadowRayScale` itself, so an explicit `rayScale` changes the grid of diffuse light and reflections only.

With `shadowRayScale: 0.5` four pixels share the shadow rays of one of them, which saves most of their time. On grass and leaves these four are often different blades, and their shadows flicker while the camera stands still. Handhelds trace this way.

```ts
import { rayTracingOptions, renderScales } from "@threert/three/hybrid";

const options = rayTracingOptions({
  quality: "high", renderScale: renderScales.quality, upscaler: "auto", targetFps: 60,
});
```

This example keeps the high lighting budgets. At 1920 × 1080 the primary view and its shadow rays start at up to 1280 × 720, and the grid of diffuse light and reflections at up to 640 × 360. The output dimensions stay fixed. `renderScales` supplies numeric fractions for each dimension (`performance` ½, `balanced` 7/12, `quality` ⅔, `native` 1). Use `--render-scale` for the primary view and `--ray-scale 0.5|1` for its ray grid. Per-effect grid overrides take precedence over the shared grid.

Profiles request `auto` upscaling and temporal denoising. Set `upscaler: "off"` to keep the primary view at native size. A GPU budget can lower the primary scale beneath the requested ceiling. Explicit `false` and zero sample counts disable the corresponding effects. An omitted or `undefined` field inherits its default. On `low`, enabling indirect diffuse or reflections without a sample count requests one or two samples respectively.

The built-in headless still-image demo defaults to a native spatial reference with the ultra sample budgets, eight reflection samples and scene-specific reflection depth. Pass `--quality` to choose a profile or `--live` to match the interactive defaults.

Calling `createHybridPass(renderer)` directly enables shadows and AO with eight samples each and spatial filtering. It leaves diffuse and specular bounce samples at zero. The following controls apply to the pass.

| Controls | Behavior |
| --- | --- |
| `maxShadowLights` | `--shadow-lights 1..11` sets how many lights can have a traced shadow at one pixel, seven by default. The mask holds three of them and the occlusion in its first layer and four in each further one, so 3, 7 and 11 use its layers fully |
| `shadowSamples`, `lightRadius` | 1–128 samples, the size of the lights that do not say one: a radius in world units for local lights, the tangent of half the angle for distant ones. The default is a bulb of 0.025 and a sun 0.5357 degrees wide. A light says its own with `userData.radius`, or `userData.angularDiameter` in degrees; larger sizes give softer shadows. Zero radius gives a hard edge. Rays end at the surface of a local light, so a bulb mesh within the radius casts no shadow of its own |
| `aoRadius`, `aoSamples`, `aoStrength` | Default distance 1, 0–128 samples, strength 0–1. Zero distance or samples disables AO. The pass omits it when diffuse and reflection rays are both on. Set `aoSamples` to have it beside the [probes](#screen-and-world-probes) as well |
| `diffuseSamples`, `reflectionSamples`, `reflectionBounces` | 0–64 samples and 1–4 specular segments (`--bounces`). [Rough surfaces](#rough-reflections) use a quarter of the reflection samples. With [probes](#screen-and-world-probes) any `diffuseSamples` above zero gives the same diffuse light, and `diffuseRayScale` says how fine it is |
| `lightVolume` | Indirect light of see-through surfaces from [cells in the air](#light-volume), on by default with diffuse rays |
| `volumetricFog` | The lights of the scene [light its fog](#lit-fog), off by default |
| `diffuseBounces` | `--diffuse-bounces 1..4` sets the diffuse path length, default 1. Light from the radiance cache already includes further bounces |
| `maxTransparentLayers`, `maxTransmissionCrossings` | 1–16 per budget. Use `--transparent-layers` and `--transmission-crossings`. Preset defaults are 4/4 for low and medium, 8/8 for high and 12/8 for ultra |
| `raySampling`, `samplingCounters` | Sampling strategy and optional per-signal GPU counters. Defaults are `sobol` and `false` |
| `reflectionMode`, `reflectionCounters` | First specular segment strategy and optional GPU counters. Defaults are `hardware` and `false` |
| `normalBias`, `shadowDistance` | Surface offset 0.002 and maximum distance 1000 in world units |
| `rayScale`, `historyLength` | Ray dimensions of 1 or 0.5 relative to the primary input, for diffuse light and reflections where a preset sets those of the shadows. History cap of 2–32 frames, default 12 |
| `shadowRayScale`, `diffuseRayScale`, `reflectionRayScale` | Optional [per-effect overrides](#independent-ray-resolutions) of 1 or 0.5. Shadows and AO share a grid. |
| `denoiser` | `off`, `spatial`, `temporal`, `auto`, `dlss-rr`, `metalfx-denoised` or `oidn`. Auto uses temporal filtering. A half grid still needs a spatial resolve |
| `upscaler`, `renderScale` | `off` by default on the raw pass, or `auto`, `temporal`, `fsr`, `dlss`, `metalfx`. Scale is ⅓–1 when reconstruction is active. DLSS at native size requests DLAA. Joint methods choose the reconstruction provider themselves |

### Primary resolution and GPU budget

```sh
./out/hybrid/threert-hybrid --window --mode hybrid --target-fps 60 --max-render-pixels 2073600
```

The output stays at the requested size. The optional `maxRenderPixels` ceiling limits the requested primary pixel count before the ray-grid scales apply. For example, 3840 × 2160 output with a 2,073,600 pixel ceiling requests a 1920 × 1080 primary view. A half-rate diffuse grid then traces at 960 × 540. Use `renderWidth` and `renderHeight` for the actual provider input and `outputWidth` and `outputHeight` for the final view.

**Texture detail.** A smaller primary view would read its textures at smaller mip levels, and no upscaler brings back what those have lost. Every upscaler therefore adds a level bias to the textures of the view: the base 2 logarithm of the primary size over the output size, less 1 for `dlss`, `fsr`, `metalfx` and the joint methods and less 0.3 for the built-in `temporal`. It is there at full size too, because the jittered samples of several frames still hold more than one of them. Without an upscaler there is no bias. The bias is a uniform, so that another primary size compiles nothing. It applies to 2D textures with mipmaps in fragment shaders, whatever their coordinates. A bias of the material's own is added to it, and explicit gradients shrink by it. Samples with an explicit level, shadow maps, cube and 3D textures keep theirs. Textures at ray hits get the same bias. Give a texture with a fine regular pattern that flickers in motion a positive bias of its own, such as `texture(map).bias(0.5)`.

With a raw pass, either budget option defaults to the built-in `temporal` upscaler and a scale ceiling of 1. With a preset, `renderScale` defaults to the table value. An explicit `upscaler: "off"` disables primary scaling. The [built-in resolve](../packages/three/src/hybrid/passes/upscale/superres.ts) works at the output's resolution. It is a port of the accumulation of AMD FidelityFX Super Resolution 3.1.6 in two passes, without its luma history and its detection of shading changes, and serves both an application with a motion resolve and one without. Every output pixel keeps a running average of the jittered HDR samples that fell close to it: about twenty while nothing moves, about three in motion, where the history follows the surfaces and is bounded by the colors around the output pixel. A line thinner than a sample, such as a wire, locks its pixels for a while, so that it does not come and go with the jitter. Camera cuts restart the history. A new input size keeps it.

`targetFps` enables GPU feedback and defaults to adaptive ray sampling. The controller uses asynchronous timestamp pairs on supported devices. It samples roughly every six views and reserves 8% of the frame interval for other work. An application with expensive passes of its own calls `renderer.reserveGpuTime(milliseconds)`, or sets `reservedGpuMs`, and the view gets what is left, at least a quarter of the interval's budget. Sustained overload lowers the scale in steps of 1/16 to half size, or to a lower explicit ceiling. `minRenderPixels` sets another floor. At the floor, `rayBudgetLevel` 1 reduces AO and diffuse samples on stable receivers. Level 2 also limits shadow and secondary reflection promotions. Explicit fixed or Sobol sampling keeps the configured ray budgets. Recovery restores ray quality before raising the primary scale.

`viewGpuMs` sums the GPU intervals of the submitted batches from the primary draw through reconstruction. Time between submissions, including CPU stalls, is excluded. Incomplete samples are discarded. It excludes earlier scene preparation and acceleration builds, final compositing, application postprocessing and presentation. The target is a quality hint. CPU cost and swapchain waits can still limit frame rate. Without timestamp support the chosen scale stays fixed. When GPU feedback was requested, `dynamicResolution` is false and `dynamicResolutionFallback` reports `gpu-timestamps-unavailable`. `reconstructionFallback` only reports issues with the view or reconstruction provider.

Supported complete perspective passes can reconstruct the named linear RGBA16F `output` of an MRT while restoring alpha, auxiliary linear RGBA attachments and sampled depth by nearest texel. Auxiliary buffers retain their output dimensions but lose subpixel detail at lower scales. Stencil, multisampled MRT, integer attachments and comparison depth textures keep the original direct draw.

### Large scenes on mobile GPUs

The options below make a traced city fit into 33 ms on an Adreno 740. All are off by default, and none is tied to a mobile GPU. The Android client turns them on for a hybrid project ([HybridProfile.java](../android/app/src/dev/threert/play/HybridProfile.java)). The measurements are from EdinburghRT on an AYN Thor: 5.1 million triangles, 290 meshes, 25 people and 20 street lamps at 960 × 540.

| Option | Effect |
| --- | --- |
| `visibleTriangles` | One camera ray per pixel finds the triangles in view, and the raster passes draw only those. The image is the same. |
| `visibleTriangles: "covered"` | A compute pass asks each triangle by itself and leaves out those seen from behind, out of the frame or between the samples of the picture. It needs no rays, so it also serves meshes that rays do not meet (`userData.threeRTTraced = false`) or that change their triangles from frame to frame, such as those of `StillScene`. |
| `leanVaryings` | The camera pass works out velocity, normal and view direction in the fragment, from what the vertices hand over anyway. The image is the same. On by default with `visibleTriangles`. |
| `raySpread: 1` | With fewer rays than pixels, a pixel takes its light from the 9 cells of rays around it instead of 25: 2.8 times less work, with more noise before the history averages it out. |
| `reflectionRoughness` | Surfaces from this roughness on send no reflection rays, and no pass filters them. 0.4 by default for [reflections without diffuse light](#rough-reflections). They keep the environment, or what `softRadiance` in the context of the pass says is around them. With fewer rays (`setRayShare`) the bound goes down with them: what is left goes to the smooth surfaces, where it is seen. |
| `solidReflections` | Reflection rays take cut-outs and panes for solid. No candidates are tested, which is most of what a ray costs in a street with trees. |
| `closedProxies` | Meshes that only rays see (`userData.threeRTTraced = "only"`) are closed: a ray leaves the one it starts in through a back face and does not count that as a hit. So a simplified street beside the drawn one does not shade it. |
| `stillOcclusion` | For a scene whose light is known from a file ([docs/PREPARE.md](../docs/PREPARE.md)): occlusion rays look only for who moves through it, and find how much of the sky and of the lamps they take. A pixel with nobody near sends none. |
| `rayChunks` | Static opaque meshes that overlap in space are traced as chunks that lie apart, four times as fast in this scene. Costs four bytes per triangle and a rebuild when one of the meshes changes. Unavailable with reflections or indirect light. |
| `nearLights` | The camera pass skips point and spot lights out of a pixel's reach. The image is the same. With more than 256 lights it only skips those out of the camera's view. |
| `tintedShadows: false` | Light passes through transparent surfaces unchanged. Needed for `cutoutPass`. |
| `cutoutPass` | Cut-out materials run in a second, indirect dispatch, only for shadow rays that meet one. The shadows are the same, four to five times as fast. Occlusion rays skip cut-outs. |
| `maxRayInstances` | Rays meet no more instances than this, those that look largest. See [more copies than rays can meet](#more-copies-than-rays-can-meet). |
| `distantRefits` | From this distance on, a deforming mesh refits its acceleration structure every second frame, from three times as far every fourth. Only its shadow is late. |
| `interleavedAO` | A quarter of the ray grid traces occlusion in each frame. Needs the built-in temporal filter, so it rests while a joint denoiser runs. |
| `interleavedGI` | One diffuse bounce for the price of the occlusion: a ray for one pixel of every 4 × 4 block. It takes light from the environment map and from the previous frame where the ray lands in view, and estimates the rest. Needs the built-in temporal filter and an equirectangular `scene.environment`. Ignored with `globalIllumination`, which evaluates the materials. A pixel that has just come into view takes the average of about a hundred rays on the same surface, and later its own nine a frame. Set `historyLength` to 32: a pass over the block takes 16 frames. |

Read `stats.visibleTriangles` and `stats.rayChunks` to check that the first two are in use.

### AMD FSR on Vulkan

The hybrid `fsr` option uses the official temporal upscaler from FSR SDK 2.4. On Windows x64, set `FSR_SDK` to the directory containing `Kits/FidelityFX` and `VULKAN_SDK` to the Vulkan SDK root. A native build with `--upscaler fsr` includes the SDK automatically. Use `--with-fsr` to include it without changing the default mode.

```sh
npm run build:hybrid -- --with-fsr
./out/hybrid-vendor/threert-hybrid --window --mode hybrid --upscaler fsr --target-fps 60
npm run check:hybrid -- --require-rt --require-fsr --window
```

The build stages both signed Vulkan runtime DLLs and the SDK license alongside the executable. The SDK chooses its provider on the renderer's Vulkan device. Check `stats.upscaler` and `stats.upscalerVersion` together. With SDK 2.4, eligible hardware can select 4.1.2 and other devices can select 3.1.6. Use `--require-fsr4` to require a 4.x runtime during validation. The application passes linear HDR, reverse infinite depth and unjittered pixel motion. The optional translucency and reactive masks are not supplied. Changing the primary dimensions reuses the provider allocation and resets history.

The selected native provider can negotiate its input dimensions. If a native provider cannot run, the hybrid view uses the built-in temporal resolve and exposes the reason in `reconstructionFallback`. Motion and guide textures use the primary render resolution. Temporal modes jitter a full perspective view and restore the camera before post-processing. Partial or XR views and preserved backgrounds that need an existing target bypass reconstruction. OIDN is an explicit, blocking offline operation on the final HDR image. Its hybrid path currently uses color alone.

For an enhanced local build, provision the platform SDKs and run the following commands. On the tested Windows host `DLSS_SDK` points to the [NVIDIA SDK](https://github.com/NVIDIA/DLSS/tree/v310.9.16), `VULKAN_SDK` to Vulkan headers, `LIBCLANG_PATH` to libclang and `OIDN_DIR` to the unpacked [Open Image Denoise SDK](https://github.com/RenderKit/oidn/releases/tag/v2.5.0). Each switch is optional. The helper stages the selected Windows runtime libraries into the enhanced directory. Keep that build local and review SDK terms before sharing. Set `THREERT_DLSS=0` to exercise the fallback. MetalFX is compiled on supported Apple targets. Its hybrid behavior still needs hardware verification.

```sh
npm run build:hybrid -- --with-dlss --with-oidn
./out/hybrid-vendor/threert-hybrid --scene orrery --live --ray-scale 0.5 --denoiser dlss-rr --render-scale 0.6666667
npm run check:hybrid -- --require-rt --require-dlss --require-oidn --window
```

### DLSS device initialization

Vulkan needs the reconstruction provider's extensions before the application loads. Hybrid bundles carry their upscaler and denoiser defaults in a final `// threert:reconstruction` line. Each launch flag overrides the corresponding default. DLSS and automatic selection allow NGX probing. The built-in demo skips it for a default reference still. An explicit quality profile or upscaler also applies to stills. A joint denoiser selects the provider even with `--upscaler off`. Handwritten scripts without a hint keep access to DLSS unless explicitly disabled. Use `THREERT_DLSS=0` to disable NGX for the process.

On Windows, driver updates can start during extension discovery. DLSS builds isolate tests, benchmarks and finite headless captures (`--frames`, `--shot` or `--sequence`) in a private job when NGX may run. Child processes end with the host, including on timeout. Add `--test-job` to opt in for a custom test. Ordinary interactive sessions keep their normal process lifetime.

## Data flow and limits

1. [Gather](../packages/three/src/hybrid/gather.ts) walks visible layer-matched meshes, including off-camera casters. Direct float XYZ geometry uses the existing WebGPU buffer. [GPU deformation](../packages/three/src/hybrid/passes/prepare/deform.ts) computes supported poses and vertex programs once for both passes. [CPU preparation](../packages/three/src/hybrid/tables/rays/geometry.ts) handles interleaved or normalized positions and poses that require Three.js CPU transforms. Update attribute versions through `needsUpdate`. The pass depends on r188 internals.
2. [Instance tracking](../packages/three/src/hybrid/scene/instances.ts) reuses unchanged transforms and [stable slots](../webgpu/js/ray-updates.ts). [Native validation](src/ray.rs) resolves the complete transaction before mutating the scene. Rigid movement reuses the BLAS. Static geometry and transforms can reuse both levels. `THREERT_RT_UPDATE=blas` (default) allows fixed-topology deformation to refit the BLAS. Set `build` to force full builds. A BLAS that is only updated keeps the grouping of its last build, and rays get slower in it as its triangles move apart. So it is built again after 16 updates, the oldest first and spread over the frames by their triangles.
3. Raster depth, octahedral normals and object IDs feed the ray queries of [every effect](../packages/three/src/hybrid/passes/shaders.ts). The [hit evaluator](../packages/three/src/hybrid/passes/hits/paths.ts) uses shared BRDF code, barycentric attributes, UVs, tangents and a limited number of GPU textures. The three.js TSL lighting context receives AO, bounce lighting and shadows from the selected directional, point or spot lights.
4. A depth- and normal-aware resolve and [optional temporal filter](../packages/three/src/hybrid/passes/history/temporal.ts) handle low sample counts. Motion uses per-instance affine transforms, plus the camera. Depth, identity, normal and neighborhood tests reject or constrain history. Skinned vertex motion, fast highlights and sudden lighting changes can still leave error. Reset history after a discontinuous edit or a camera cut.
5. [Reconstruction](../packages/three/src/hybrid/passes/upscale/reconstruction.ts) operates on scene-linear HDR before the caller’s post effects. DLSS RR uses approximate material guides. The regular render loop keeps color and depth on the GPU.

The sources stand in [folders](../packages/three/src/hybrid) that are layers. Each uses only itself and those above it in this table, so a helper that two of them need goes into the upper one. [A test](../packages/three/test/hybrid-layers.test.ts) holds the imports to that, and lists the few that do not keep to it yet.

| Folder | Holds |
| --- | --- |
| `graph` | The render graph, shaders with named resources, structs and tables on the GPU |
| `settings` | Options, statistics and quality presets |
| `shared` | What the shaders of a view have in common: its parameters, pixels, samples, receivers and the light on them |
| `scene` | What the application's scene says: instances, attributes, poses, lines, decals, effects and exposure |
| `tables` | What a ray can look up about it, written and read in one place: geometry, motion, `materials`, `textures` and `lights` |
| `view` | What one view needs: its features, the order of its frame, its resolution, and in `draws` what the camera draws |
| `passes` | The work of a frame, with a folder for each effect |

A frame goes through `passes` in this order: `prepare` (deformation and particles), `surfaces` (the G-buffer), `hits` (the paths of the light, and the shading of what they hit), `shadows`, `reflections`, `indirect` (probes and the radiance cache), `air`, `history`, `camera` (what the materials of the camera take from all of it) and `upscale`. `features.ts` lists what a view can have, and `variant.ts`, `shaders.ts` and `pipelines.ts` choose and compile the shaders.

The files beside the folders put it all together: `pass.ts` orders a frame, `gather.ts` collects the scene, and `views.ts` finds the scene behind the picture that an application shows.

What the GPU does for a frame is recorded in a [render graph](../packages/three/src/hybrid/graph/graph.ts), again for every frame, in two parts. The first one prepares the scene: the copies in view, particles, deformed vertices and the ray scene. The second one makes the picture: the triangles in view, the surfaces, the light, the lights of each tile, the materials and the upscaler. `recordScene` and `recordPicture` in `pass.ts` have the order. What submits its own commands, such as a draw of three.js, the build of the ray scene or an upscaler of a vendor, is an external pass (`graph.addExternalPass`): the graph submits what comes before it and never leaves it out. Everything is recorded before the first draw of the picture, so a pass takes nothing from the script that only a draw would find out. Uploads need no pass. They are there before the part that is being recorded. Once the graph has run, three.js shows the picture.

The camera draws the meshes up to three times in a frame: for the surfaces, for the panes and for the picture. [One class](../packages/three/src/hybrid/view/draws/draws.ts) decides for all three what of a mesh is drawn, and with which commands: the copies in view, the triangles in the picture, the commands of the frame before, or the batches of an application that has a pipeline for meshlets. The passes only say what a mesh is drawn with. Three.js still makes every draw call, and [one place](../packages/three/src/hybrid/view/draws/calls.ts) can put an indirect call that the GPU has written in its stead. So whatever else is to be left out needs a file beside these, which says for a draw what is chosen of it.

The graph leaves out a pass whose results nobody needs, and textures that live only between passes share memory. Histories and tables outlive the graph, so their owners keep them and import them. A shader declares its resources without a number, `@group(0) var depth: texture_depth_2d;`, and a pass hands them over by that name. [The numbers, the layouts and what a pass reads and writes](../packages/three/src/hybrid/graph/shader.ts) come from the text of the shader, so a new pass needs a shader and one `graph.addDispatch`, or `graph.addBlit` if it draws over whole targets. Vertex deformation and particles have one pass for all objects that changed.

The parameters of a shader are [declared once, in script](../packages/three/src/hybrid/graph/struct.ts): `struct("Fog", { color: vec3f, density: f32 })`. The shader's own struct and the place of every field follow from that, so code writes `fog.density = 0.1` and the shader reads `fog.density`. A wrong name is a type error. [What every pass of a view reads](../packages/three/src/hybrid/shared/view.ts), such as the camera, the lights and the ray budgets, is one block that each system fills its own part of. A pass with parameters that nobody else needs has a small block of its own.

What a picture can have or not is a [feature](../packages/three/src/hybrid/view/feature.ts): [occlusion and light on a coarse grid](../packages/three/src/hybrid/passes/shadows/interleaved.ts), [reflections in glass](../packages/three/src/hybrid/passes/reflections/panes.ts), [the radiance cache](../packages/three/src/hybrid/passes/indirect/radiance.ts), [probes](../packages/three/src/hybrid/passes/indirect/probes.ts), [light in the air](../packages/three/src/hybrid/passes/air/light-volume.ts) and [light in fog](../packages/three/src/hybrid/passes/air/volumetric-fog.ts). One class holds all of it: when it runs, its shaders with the names of their passes, its `record` for the passes of a frame, its textures and its past, and what the camera pass takes from it. [One list](../packages/three/src/hybrid/passes/features.ts) has every feature. By that list a view finds out which of them run, starts them over after a cut, reports their memory and disposes of them. [The view](../packages/three/src/hybrid/pass.ts) puts their passes in order. A new feature adds a file, a [switch](../packages/three/src/hybrid/shared/program.ts), a line in the list and its place in that order. [One context](../packages/three/src/hybrid/passes/camera/camera-lighting.ts) hands the results to the materials of the camera pass.

The shaders of a view are [put together by effect](../packages/three/src/hybrid/passes/shaders.ts): [occlusion](../packages/three/src/hybrid/passes/shadows/occlusion.ts), [shadows](../packages/three/src/hybrid/passes/shadows/shadows.ts), [light and reflections at the receivers](../packages/three/src/hybrid/passes/indirect/receiver-rays.ts), [probes](../packages/three/src/hybrid/passes/indirect/probes.ts) and the [radiance cache](../packages/three/src/hybrid/passes/indirect/radiance.ts). Each takes what it needs from shared parts: the receiver of a pixel, the sampling patterns, the origins of rays, the coverage tests, and [the path of a ray with the light at its hits](../packages/three/src/hybrid/passes/hits/paths.ts). An effect declares only the resources and constants that it uses.

One [pass](../packages/three/src/hybrid/passes/history/temporal.ts) finds the pixel of the last frame with the same surface, for every signal at once. Each signal then blends with a history of its own in a pass of its own. The [general filter](../packages/three/src/hybrid/passes/history/history-filter.ts) serves shadows with occlusion and every kind of diffuse light, and the effect brings the blend that suits its noise. [Reflections](../packages/three/src/hybrid/passes/reflections/reflection-filter.ts) move with the image in the mirror, so they have a filter of their own.

What the shaders of a view are compiled with stands in [one table of switches](../packages/three/src/hybrid/passes/variant.ts). It gives the key of the program, the options of its text and the passes that run. Each feature decides about its own switch. One that a view cannot use is off, whatever its option says. `stats` reports the result.

| Coverage | Current behavior |
| --- | --- |
| View | A full canvas or a 2D color target. MRT requires a named `output` attachment and a corresponding MRT output. Compatible color and depth attachments resolve together before application postprocessing. Scissor, partial viewports, array cameras, custom render hooks, override materials, log/reversed depth and cube or mip rendering use the ordinary draw |
| Geometry | Indexed and non-indexed triangle lists, Mesh, InstancedMesh and [BatchedMesh](#batches), groups, partial ranges and standard alpha testing. Vertex programs and displacement maps share a computed GPU buffer. The r188 Meshlet pipeline shares its visible batches with the hybrid pass. Arbitrary indirect draws and custom depth programs have limitations. Wireframe coverage is approximate. The camera keeps its transparent sorting. Mark projected decals explicitly |
| Secondary materials | Color, emission, vertex RGBA, instance tint, roughness, metalness, tangent normals, clearcoat, UV0 transforms, a subset of TSL, cube and equirectangular environments and approximate dielectric transmission. Unsupported slots can fall back to conventional material fields |
| Shadow layers | Mesh casters follow each light's shadow camera layers. A camera-invisible proxy only casts shadows for matching lights. Up to three distinct shadow camera layer masks can share one TLAS. Additional masks select raster with `shadow-layers`. The [GPU test](sample/shadow-layers-test.ts) checks individual light channels and a mirrored receiver |
| Accuracy | One diffuse bounce, up to four specular segments and independent limits on thin layers and glass crossings. The private geometry pass suppresses ordinary scene and mesh draw callbacks. Update RT inputs before rendering. Complex transparent ordering, exact primary material parity and unrestricted path tracing are outside this pass |

### Clusters in the ray scene

A virtual mesh has a proxy in the ray scene, a coarse cut of some thousand triangles. Where the device has `VK_NV_cluster_acceleration_structure` (RTX Mega Geometry: Vulkan on GeForce RTX), rays meet the mesh itself instead, in the detail in which the camera draws it.

- **Once for each cluster**, when the store has uploaded it, the GPU builds an acceleration structure for its triangles (at most 64). That of a whole mesh is a list of such clusters and costs next to nothing to build.
- **In every frame** the GPU chooses the clusters of each instance with the rule of the meshlet pipeline that draws them, builds a mesh from each choice, and puts its address into the TLAS in place of the proxy's ([`gpu/crates/rt-scene/src/clusters`](../gpu/crates/rt-scene/src/clusters)). Nothing is read back for it.
- **A choice for rays** leaves out the tests for the frustum and for what is hidden, as a mirror shows what the camera doesn't see. Detail falls with the distance to the camera, not with that along the ray.
- **At a hit** the normals, coordinates and colours come from the store's own pool. The number of the triangle has its highest bit set, and materials run as they do for other meshes.
- **Without room** the error that rays may see is doubled until the choice fits, up to three times (`rayClusterLevel`). A mesh whose clusters find no place keeps its proxy.

Meshes of a `VirtualBatch`, deformed or wireframe ones and decals keep their proxies. So do emissive ones while reflections sample emitters by their triangles, and all of them while `drawingPipeline` doesn't draw clusters.

| Statistic | Meaning |
| --- | --- |
| `rayClusters`, `rayClusterInstances` | Clusters that rays could meet a few frames ago, and instances that had them. 0 without the extension |
| `rayClusterLevel` | How many times the error was doubled for want of room |
| `rayClusterBytes` | Memory of the clusters and of what is built from them |

On an RTX 5070 Laptop at 1920 × 1080 a hall with mirrors and 36 scans (149 million triangles) took 17 to 19 ms a frame with 12,000 to 36,000 clusters in the ray scene, 0.5 to 1.7 ms more than with proxies of 211,000 triangles in all. The clusters took 150 to 280 MiB.

`webgpu/sample/virtual-rays-test.ts` checks what rays hit against the proxies and against a plain mesh.

## Instance change tracking

The hybrid pass owns its snapshots. The stock three.js modules, prototypes, mesh methods and buffer attributes stay untouched. Use `setMatrixAt`, `setColorAt` and `needsUpdate` as usual. For ordinary CPU-backed `InstancedMesh` objects the pass compares the matrix and color words exactly. Rays see what the camera sees: three.js sends matrices that fit into a uniform buffer (1,024 copies in 64 KiB), and dynamic ones, for every draw, so a raw write counts there. It sends those of a larger mesh, and all colors, when `needsUpdate` says so, and while nothing says so the pass does not read them. A million copies at rest then cost the script no more than a thousand.

With `addUpdateRange` three.js sends the named part of an array, and [the pass compares only the copies in it](../packages/three/src/hybrid/scene/attributes.ts). So one tree of a million can fall, and the others cost nothing. The pass reads the ranges and leaves them there. Three.js clears them once it has sent them. If it has sent something since the pass last looked, for another view for example, some ranges can be gone, and the pass compares all copies. Without ranges three.js sends the whole array, and the pass compares all of it.

The scene graph is still visited and the comparisons are linear. Unchanged instances skip matrix multiplication, determinant tests and packing new ray records. The host compares the copies that rays meet. The script does so for those that only the camera sees, with 64 bytes of local matrix, a 4-byte slot and optionally 12 bytes of color per allocated instance, plus object overhead. World transforms, resource bindings, geometry versions, visibility gaps, material versions and shadow masks can invalidate reuse. With unsupported layouts, custom getters and dynamic vertex/index buffers, every copy is sent in every frame.

Each ray scene owns its [native transform history](src/world.rs). For eligible batches, the tracker maps a generational primitive handle and local copy index to the actual ray slot. Growing or shrinking a pool can move its GPU records without changing the surviving slots. A zero-scale copy has no live slot. Ordinary movement and tint edits reuse the mapping. The native path keeps a 128-byte instance record, the previous 64-byte world matrix, local matrix and optional tint snapshots, validity flags and a 4-byte copy of the JS slot per retained instance. The pass also shares a 26-word scratch record per copy of its largest batch, rounded up to the allocated capacity.

A successful build publishes membership, even when the scene is empty or no GPU commands were needed. Hidden, removed and fallback batches leave the native subset at that point. If a slot binding fails after the build, the TLAS stays live and the whole retained change list becomes unavailable. The next successful publication supplies a full snapshot, including unchanged batches. Slot additions and removals are separate from the dirty transform list. A failed or skipped build leaves the last slot mapping intact. Transform scratch can already contain the attempted pose, so the next gather refreshes it and invalidates motion history. Switching scene, camera or render target also breaks motion continuity.

[RayUpdates](js/ray-updates.ts) owns slot allocation and visits a stable batch as one group. A moving group submits one 4-byte primitive handle. The [native build](src/ray.rs) reads only changed transforms from this frame’s synchronized records and reuses committed geometry sections. It validates those slots and ordinary rows in a single transaction. Stationary and tint-only batches send no ray updates. JS still consumes the packed dirty stream for hit data and motion history.

The GPU [places the copies](src/world/placed.rs) of every batch that the ray scene has met before. It keeps their instances and their rows of the motion table from frame to frame. The host compares the matrices that someone has written to and sends 112 bytes for each copy that has moved or come to rest, its local pose now and in the last frame. [Two compute passes](src/ray/placing.wgsl) write the instance and the motion from these. The script only hears of copies that appear, disappear or have another color, and tells the host the slots of those that have come or gone. Another material or color writes the hit rows and the motion rows of the batch, and no pose. A mesh whose emission is sampled as a light also gets the poses of the copies that moved, because the light table is made in the script. Another geometry, shadow mask or matrix attribute and a break in the history, such as a camera cut, take the regular path for one frame.

New batches, membership changes, incompatible geometry and custom accessors use ordinary slot updates. After a direct move, the last JS matrix can be out of date. The first individual write to each affected slot refreshes it even when its pose matches the previous JS packet. Each bound slot keeps a JS reference to the batch. Native motion indices use four bytes per entry with reusable capacity.

For pools with a single surface, an unchanged run can advance ray membership, hit rows and motion history together. Edits and singular transforms split runs. The ray scene validates each slot even when a run is out of order. Multiple materials and changed hit data keep individual visits. Multi-row motion batches store their frame stamps in a contiguous array of 8 bytes per allocated row.

`stats.reusedInstances` counts live slots carried forward. `stats.instanceUpdates` counts individual slot updates, including direct moves and removals. A material change may update hit data without changing a transform. Motion rows return to identity on the first stationary frame. Sparse ordered [storage writes](../packages/three/src/hybrid/tables/textures/surface.ts) skip gaps of at least 4 KiB. Disordered edits can coalesce into a wider write.

### More copies than rays can meet

Rays meet at most 1,048,576 instances, and `maxRayInstances` sets a smaller number. In a scene with more than that, rays meet the copies of an `InstancedMesh` that look largest from where the camera is. The camera draws all of them as ever. The others cast no traced shadow, and no reflection shows them. `stats.skippedCopies` counts them. Among copies near the ground this happens far away. From high above, where all copies look alike, the edge between those with a shadow and those without can be seen. A smaller number also saves GPU time: in each frame in which an instance moves, the acceleration structure over all of them is built again.

The size of a copy is its radius over its distance, so a large tree far away can come before a bush nearby. The copies behind the camera count like those in front of it: they cast shadows into the picture, and mirrors show them. So it makes no difference where the camera looks. The host sorts the copies [into the cells of a grid](src/ray/crowds.rs) and compares cells, each by its largest copy. A cell comes in once it is among the largest that fill 95% of the room, and leaves when it is no longer among those that fill all of it, so none comes and goes from frame to frame. After a jump of the camera they come in over several frames.

What the pass keeps for each copy, it keeps only [for those that rays meet](../packages/three/src/hybrid/passes/prepare/crowds.ts). The others share their motion, which is that of the mesh. One that moves by itself out there has no motion vector.

This is for meshes with 64 copies or more. Other meshes count too, and their instances come first. That also goes for copies with a program that moves vertices, with morph targets, of an `InstancedBufferGeometry` or with more than five vertex attributes (four if the copies have colors), and for the objects of a `BatchedMesh`. The [check scene](sample/crowds-test.ts) compares a crowd with meshes that are divided by hand.

### Batches

The camera sorts and culls the objects of a `BatchedMesh` for its own view. Rays need all of them, wherever the camera looks. To the hybrid pass [a batch is copies](../packages/three/src/hybrid/scene/batched.ts) that go by the number of the object, `batchId`. Each copy has the part of the shared geometry that is its shape. An object that is hidden or deleted has no place in the ray scene. Motion, colors and materials belong to the object, in whatever order it is drawn, so history follows it.

Edits are found from one frame to the next, and nothing has to be reported. A move, a color or `setVisibleAt` costs what it costs for a copy of an `InstancedMesh`. An object with another shape, or one that takes a number that became free, starts without a past. After `setGeometryAt` only the acceleration structure of that shape is built again. `addGeometry` builds none before an object uses the shape. `optimize` and `setGeometrySize` build all of them again, as the triangles are in another place. The capacity of the indices should be a multiple of three. If it or a shape is not, rays use a copy of the indices, and every edit of the geometry builds all shapes again.

A batch with a material for each group is only seen by the camera. The reason in `diagnostics` is `batched-mesh`. Three.js draws the whole batch with each of these materials. To give every object a look of its own, use one material that looks it up by `batchIndirectIndex`, in a texture, a `uniformArray` or a storage buffer, or takes it from `batchColor`. Rays see what these say as well. The alpha of `setColorAt` counts for rays too, in steps of 1/1023 on a lit material. The [check scene](sample/batched-mesh-test.ts) compares a batch with the same objects as meshes through all of these edits.

The nodes of a material may read the color of a copy: `instanceColor`, or `batchColor` with the opacity of the object, from 0 to 1. As in three.js, both are black on a mesh without such colors, and the color of the copy also multiplies a `colorNode`, but not a `fragmentNode`. The [check scene](sample/object-color-test.ts) compares such materials with what a mirror shows of them.

A displacement map comes before the matrices of the objects, so the objects with one shape share its displaced vertices. A `positionNode`, a `vertexNode` and a `castShadowPositionNode` come after them, and `batchIndirectIndex` tells them which object a vertex is of. With such a program every object that is not deleted, also a hidden one, has vertices and triangles of its own in one acceleration structure. So a batch with a program takes the memory that as many meshes would. The triangles are ordered by the size of the shapes, and objects next to each other whose shapes have as many triangles share a section of the structure. So thousands of objects with few sizes cost little more to prepare than the copies of an `InstancedMesh`. All of its vertices are computed again after any change of the program's inputs, of a matrix or of which objects are visible, and none otherwise. With `userData.threeRTTraced = false` only the camera sees the batch and nothing is computed. The [check scene](sample/batched-vertices-test.ts) compares batches with instanced meshes that have the same program.

## Retained G-buffer commands

The [native prepass](../packages/three/src/hybrid/view/draws/retained-prepass.ts) reuses the existing [render bundle backend](src/cmd.rs) on supported r188 hosts. Set `retainedPrepass: false` in the hybrid options to compare with direct submission. The main color draw, thin-surface pass and ray scene remain independent.

Three still selects and sorts each view's receivers. The first draw supplies the exact prepass pipeline, bind groups, vertex and index buffers, draw range and instance count. A consecutive run of eligible rigid meshes must repeat in the same order before it becomes a native bundle. The renderer submits that bundle at its original position in the pass. An intervening cutout or custom draw flushes the run first. After execution, the backend binds fresh state for the next ordinary draw.

The pass checks resource identities and refreshes dynamic uniforms using Three's render objects. A simple indexed mesh with static attributes can also reuse unchanged object uniforms. Camera bindings refresh separately from world transforms, roughness and motion row offsets. Custom coordinate contexts, application bundles, callbacks, grouped materials, deformation and custom node graphs retain their ordinary drawing paths. A scoped list hook is restored even when rendering throws.

`stats.prepassBundleBuilds` counts newly recorded bundles. `stats.prepassReusedDraws` counts draws in previously recorded bundles. Draws and instances have different units. The GPU still rasterizes the G-buffer every frame. For CPU comparisons sum the exclusive `prepass`, `prepass.list` and `prepass.draw` JS scopes, including work at the end of each list.

CPU samples include new render bundle streams in `commandBytes`. The fields `bundleBytes` and `bundleWorkNs` isolate that subset of command traffic and its native validation and recording time across all passes. On replay the command stream carries bundle IDs. The actual bundle execution is part of normal render pass replay. The separate `read` and `bulk` timers exclude bundle recording. When comparing prepass costs, also check recording and replay time, especially if camera motion changes the order frequently.

## Measure CPU transfer and ray cost

Run the CPU profiler on a continuously animated application. It records exactly the requested callbacks, so a static entry will time out. The host's `--cpu-profile` and `--gpu-profile` are separate to keep timestamp readback out of the CPU samples. On Metal, `--gpu-profile` reads the device's 64-bit timestamps. Compute pass intervals are usable. Render pass intervals overlap on Apple GPUs and do not add up, so take whole-frame GPU time from an Instruments Metal System Trace (`xcrun xctrace record --template 'Metal System Trace'`).

```sh
npm run profile:hybrid:cpu
npm run profile:hybrid:cpu -- --app out/hybrid-app --require-rt
npm run profile:hybrid:cpu -- --instances --require-rt
npm run profile:hybrid:cpu -- --instances --compare-raster --require-rt
npm run profile:hybrid:cpu -- --instances --spread --require-rt
npm run profile:hybrid:cpu -- --instances --batches 128 --spread --require-rt
npm run profile:hybrid:cpu -- --instances --batches 128 --spread --deform --require-rt
npm run profile:hybrid -- --paths
npm run profile:hybrid -- --app out/hybrid-app --window --require-rt --warmup 40 --frames 208
node tools/compare-hybrid-paths.ts
npm run compare:hybrid:coverage
```

- [CPU measurements](../tools/profile-hybrid-cpu.ts) use normal and instrumented runs in both orders. The default is 60 warmup and 120 measured frames per run, plus an excluded exit frame. Set `--size`, `--warmup` or `--frames` to override. With `--app`, use the packaged application's quality settings and its own clock. Freeze simulation inputs if comparing precise camera paths.
- `--instances --deform` bends the grid with a TSL position node and masks a strip of each face. The profiler checks that each changed batch sends one 84-byte instance record and one 20-byte candidate range, even with 16,384 copies. Static batches send neither. Reports use the `-deform` suffix.
- In `cpu-profile.json`, `read` includes native ingress and validation for buffer writes, command streams, submit IDs and ray records. `bulk` measures those calls from JavaScript and subtracts downstream native command replay and acceleration structure handling. It still includes JS timer and dispatch overhead. Image transfers, setup, descriptors and application callbacks outside the animation loop have separate costs. `bytes` counts logical payload bytes. GPU upload bytes are also recorded and can overlap that count.
- `scene` measures collecting the ray scene including change detection, excluding nested native GPU calls. `rayWork` is CPU time handling the native scene, excluding deferred buffer staging. `turn` ends before the last GPU wait. `frame` includes the wait. `bulkPct` is the percentile of per-frame percentages. `--instances` varies the total and moving instances of [one ordinary InstancedMesh](tests/entries/instances.ts) and writes `cpu-instances.json`.
- `phases.data` partitions each measured host frame into exclusive JS scopes, native calls, a final queue wait and remaining time. Compare mean shares in the instrumented run. Use `control` for frame time without instrumentation. The r188 list and draw probes are local to the profiled renderer instance.
- On an updated host, `js.nodeBuilds` identifies synchronous Three.js node graph builds on cache misses. Each stage retains the number of builds, their JS time and the material and object of the slowest build. These costs are already part of the enclosing stages. Native calls are deducted. Asynchronous compilation and driver pipeline creation are separate. `slowestNodeBuilds` lists the eight largest stage totals using 1-based frame and trial numbers. The raw `runs` entries use 0-based indices.
- [Application timings](../tools/three/app-timings.ts) record GPU timestamps in two orders for raster and hybrid. Add `--window` for two separate hidden window runs per mode. `app-timings.json` includes the raw samples, intervals, and time spent in events, swapchain acquisition, setup, the callback, end-of-frame work and presentation. An inactive window may be throttled. These timings do not measure visible gameplay FPS. `--present-mode immediate` or `--present-mode mailbox` requests an optional mode on supported devices. Check the recorded swapchain choice.
- Inspect P99, the maximum and `worstFrame` for rare stalls. The latter reports one interval with its actual stage times. Trial and frame indices start at zero and the frame index includes warmup. Run `out/hybrid/threert-hybrid --window-bench --frames 320 --size 960x540 --script webgpu/tests/present-clear.js` for a [clear-only control](tests/present-clear.js) at the same window size and present mode as the application. Each `present-parts-us` row lists the six stages above in microseconds. A long acquire in this control can occur independently of the scene.
- `--compare-raster` also runs the same bundled entry with the hybrid pass bypassed. These results use the native WebGPU host and exclude browser/compositor overhead. Look at `draws`, `writeBytes`, `turn` and `control` to compare the complete paths. The ray-specific `scene` timer does not measure Three.js traversal in the raster path.
- `--spread` distributes changes evenly instead of moving a contiguous prefix. `--batches N` splits the same grid over N meshes sharing one geometry and material. N must divide both tested grid sizes, 1,024 and 16,384. These layouts have distinct report names such as `cpu-instances-b128-spread.json`. Each profiled frame checks the number of moved slots and touched batches. `rayBytes` counts bytes passed to the ray build, including 84-byte ordinary rows, `raySectionBytes` and `rayBatchBytes`. `rayRetainedUpdates` counts the slots updated directly from retained transforms. The shared transform scratch and other buffer uploads are outside `rayBytes`.
- `--paths` writes `ray-paths.json` with GPU timestamps for isolated effects and two complete lighting configurations. It changes the maximum specular segments between one and two, holding the diffuse bounce count and other settings fixed. The image comparison writes `path-changes.json` using 720 PNG pairs on the same timelines. Set `THREERT_FILM_DIR` to place the 1,936 intermediate frames outside the build directory.

`npm run compare:hybrid:coverage` requires the native hybrid build with hardware ray queries. It [captures](../tools/compare-hybrid-coverage.ts) 41 positions of one emissive ring with plain raster, stock Three.js SSR and hardware reflections. Every image is compared against the same method with the ring hidden. Open `out/hybrid/coverage.html` for the offline interactive replay or `out/hybrid/coverage/report.json` for pixel counts. The 48-sample reflection setting is for visibility checks only. The [SSR sample](sample/coverage.ts) is independent of the runtime reflection path.

## Capture and verify

After building the hybrid host, run `npm run check:hybrid:parity` with a local WebGPU-capable Chrome, or add `-- --browser msedge`. The [same Three entry](tests/entries/render-parity.ts) runs in the browser and native raster mode. The check compares callbacks, texture readbacks and pixels for direct rendering, MRT, bloom, a fullscreen blit, a resized scissored target, MSAA, split viewports with a custom draw hook and a transparent sprite. See `test/parity` under the build output for screenshots and the error report. Ray-dependent changes have a separate [hardware check](sample/render-alignment-test.ts) in `npm run check:hybrid -- --require-rt`.

```sh
npm run check:hybrid -- --require-rt --window
npm run bench:hybrid
npm run bench:hybrid -- --sustained
npm run bench:hybrid -- --window
npm run bench:hybrid -- --scaling
npm run profile:hybrid
npm run capture:hybrid
npm run reel:hybrid
npm run reel:hybrid -- --analyze
```

`check:hybrid` compares native PNGs for unmodified entry conversion, fallback, motion, object disposal, off-camera hits, maps, TSL, glass, history rejection, resizing and reconstruction. `--window` also presents through a hidden native swapchain and exercises mouse, keyboard, resize and scene changes. On Windows, add `--dx12` to repeat the converted application and resize exercise on the DirectX 12 raster backend. To select a particular graphics device, set `WGPU_ADAPTER_NAME` to a distinctive part of its name. The ordinary build checks for fallback when no vendor SDK is present. `node tools/check-webgpu-gate.ts --build --render` checks the separate WebGPU-only host.

The checks are independent of each other and run four at a time (`--jobs`). While working on one part, choose them by name or by group. `--list` shows both. A picture that differs does not end a run: the last line names every check that failed. A new check goes into the file of its group in [`tools/hybrid-checks`](../tools/hybrid-checks).

```sh
npm run check:hybrid -- --list
npm run check:hybrid -- --only shadow-api,reflections
```

The standard benchmarks run without VSync, presentation or PNG readback and include JS, submission and a GPU wait. The GPU profile collects timestamps separately. The host emits `[first-pipelines]` with the number of pipelines of the first measured callback and how long its commands waited for them. It excludes driver work delayed until queue submission.

`bench:hybrid -- --scaling` compares the circuit at 720p and 1080p with both raster controls, full and half ray grids, and the low preset with and without temporal upscaling. Run with `WGPU_ADAPTER_NAME` to characterize another GPU. See `scaling-raw.json` for actual render/ray resolution, first-frame pipeline counts and individual times.

`bench:hybrid -- --window` runs the four moving scenes and a freshly bundled circuit application on a hidden 1080p native swapchain. It measures the intervals between returns from `present` without waiting on each draw. This includes event handling and swapchain back-pressure. A compositor may treat a hidden window differently from a visible one. Use the results for host pacing only. The first interval includes window creation, and the final GPU drain is reported separately. The executable accepts `--window-bench --frames 420` for a single scene or script.

For throughput without the desktop compositor, run the same application with `--offscreen-bench --frames 660`. It renders into an offscreen GPU texture with at most two draws in flight, without frame-rate limiting, readback or presentation. The first interval includes startup. Sum the measured `[offscreen-us]` intervals and add the final `[offscreen]` drain time before computing FPS. For frame latency use `--bench`, which waits for the GPU on every frame. Use `--window-bench` to measure swapchain back-pressure. These measurements are distinct.

Interactive Windows previews suspend presentation while the session is locked, leaving queued draws and animation callbacks for unlock. Timers and GPU completions continue to run. Window tests and window benchmarks still exercise the real swapchain, including when Windows reports a locked session.

On Windows with Vulkan, the host gives the previous asynchronous present and the subsequent image acquisition up to 24 ms each per attempt. The driver and scheduler can take longer. If either wait times out, the host services events and timers before retrying the pending draw. The animation callback for the next frame waits until the pending draw has been presented. The host keeps one pending canvas and resumes direct rendering when images become available.

In `--window-bench`, each entry in `[acquire-attempts]` contains the attempt count and the longest single attempt in microseconds, including any wait for the previous present. Application timing reports include both values under `worstFrame.acquire`. The acquire column of `[present-parts-us]` sums all attempts for that frame. The full interval in `[present-us]` includes time between attempts. Use that full interval for throughput. A short individual wait can still coincide with a long frame.

`bench:hybrid -- --vendor` and `bench:hybrid -- --vendor --full-rays` compare reconstruction methods with the enhanced host. Run `capture:hybrid -- --vendor` after both builds to include their stills. `capture:hybrid -- --reuse` refreshes the self-contained `out/hybrid/compare.html` and summary from existing PNGs. The reel needs `FFMPEG` pointing at an executable with libx264. Set `THREERT_FILM_DIR` to store its 5,112 intermediate PNGs outside the checkout. Encoded playback is 60 fps independent of the measured render cost.

Run `npm run reel:hybrid -- --reconstruction` with the enhanced host to record a separate four-way motion comparison. The 16-second reel uses the central 480 × 1080 pixels of each 1080p output, with a native-resolution live view and 720p input for AMD FSR, DLSS SR and DLSS RR. Build with both `--with-fsr` and `--with-dlss` for the four-way comparison. All methods trace at their input dimensions. The 3,840 additional PNGs also feed `reconstruction-quality.json`, measured on the full frames before cropping or compression. Use `--reuse` to re-encode existing frames.
