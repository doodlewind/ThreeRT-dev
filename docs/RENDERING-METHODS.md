# Path tracing, WebGPU, hybrid rendering and native scene-graph renderers

Desktop builds select [`hybrid`](../webgpu/HYBRID.md), the default and the one that is built on, `webgpu`, or `path`, the first renderer, which is kept and seldom changed. Windows x64 has a development host for all three, with offline file loading. Android uses [`raster`](../raster/README.md). These builds share the native guest runtime and [wgpu 31 services](../gpu/README.md). The [console ports](../console/README.md) use PocketJS and hardware-specific graphics APIs.

## Android native rasterization

The [Android host](../android/README.md) accepts a three.js scene, including its own cameras, object identities, animations and TSL materials. This follows the ownership model of the path tracer. The JavaScript guest authors a scene, while the native renderer owns its GPU representation. Rasterization is the only graphics mode in the Android library.

1. A revision-specific r188 adapter walks the object graph and transfers changed scene slots. The Rust world computes visible items, camera-space depths and order. Custom culling, material callbacks and authored ordering remain observable.
2. For compatible opaque geometry the optional mobile program packs positions, normals and remapped indices once. Rust streams transforms and lighting parameters and merges adjacent instances. The shader uses material functions generated from TSL. Other materials keep the r188 TSL graph, including instancing, deformation and custom nodes.
3. The r188 frontend still plans passes and updates nodes. Rust consumes the resulting ordered draw packets, resolves resource handles and suppresses redundant state changes. Both kinds of programs render into the same wgpu pass. A native surface presents through Vulkan.
4. Adaptive play uses measured CPU work, delayed GPU timestamps and presentation deadlines. A fixed-size benchmark and a separate development-only publisher reference are available for comparisons. See [sampling and controls](../android/bench/USAGE.md).

The desktop `webgpu` build stays independent of both native scene renderers. Run `node tools/check-webgpu-gate.ts` to check the desktop dependency boundary.

## Desktop renderer selection

`--renderer hybrid` opts the WebGPU sample into native ray queries. Three.js r188 rasterizes the primary view and executes TSL. A normal, ID and depth pass feeds a compute pass on the same device. It supplies per-light shadows, ambient occlusion, diffuse bounce lighting and up to two reflection segments. An optional temporal filter uses camera and instance motion. FSR and optional native reconstruction providers process HDR before the final display transform. The `--entry app.ts` build adapts direct WebGPURenderer calls on the main canvas. The [pass API and compatibility limits](../webgpu/HYBRID.md) describe the supported views and hardware. The ordinary WebGPU build keeps its dependency and binary-size checks.

| | **`path`** (Path Tracer) | **`webgpu`** (WebGPU rasterization on macOS, Linux and the Windows development host) |
|---|---|---|
| Keeps of three.js | unmodified `three.js` scene graph + loaders/addons via `@threert/three/path` (`PathTracedRenderer`), **or** `@threert/scene` | three.js and its `WebGPURenderer`, unchanged |
| Replaces | three.js's raster renderer (`WebGLRenderer` / `WebGPURenderer`) | the browser |
| What draws | ThreeRT's wgpu compute path tracer: hardware ray queries, OIDN, DLSS / MetalFX, the physical sky, equirectangular HDRI MIS, and post chain | three.js r188's own `WebGPURenderer`, running natively: `navigator.gpu` implemented over wgpu inside the engine's JavaScript guest |
| Scene code | plain `three.js` (`GLTFLoader`, `HDRLoader`, `OrbitControls`, `SkinnedMesh`, `InstancedMesh`) with `PathTracedRenderer`, or `@threert/scene` | plain `three.js` + TSL node materials |
| GPU | ray-tracing hardware (Apple M-series, RTX, RDNA2+) | any GPU wgpu supports (Metal, Vulkan, D3D12) |
| Interface | the game HUD (`docs/RUNTIME.md` "HUD") | PocketJS (Solid JSX + Tailwind) drawn by PocketJS's wgpu renderer over the 3D frame |
| Footprint | the ThreeRT clients | 9.9 MB installed, 4.5 MB to download (Pocket Island desktop app, measured below) |
| For | production scenes lit by traced light at 60 fps | native three.js apps and games that ship small and run on any GPU, with zero ray-tracing code |

Following Godot (Forward+ / Mobile / Compatibility) and Blender (Cycles / EEVEE), ThreeRT stays a
single product with one brand (**ThreeRT**: Three + **R**ay **T**racing, **R**eal **T**ime,
**R**un**t**ime). There is no "ThreeRT Lite" or split brand — choosing `--renderer webgpu` simply
builds the clean native runtime with the WebGPU renderer and links zero path-tracer code.

## Why a `webgpu` renderer

ThreeRT's runtime already does what a small native 3D app needs besides ray tracing: a JavaScript
guest, window and frame pacing, input, audio, networking, assets and UI. Adding the `webgpu`
renderer completes the native three.js story — standard three.js scenes running natively on any GPU
at a fraction of a browser's size and power:

- **Measured on Pocket Island** (`pocket-nexus/pocket-agents-island#28`, `apps/desktop/REPORT.md`;
  Apple M5, 1200 × 800 @ 2×, foreground 60 fps, Agent Host running, whole process tree):
  - **CPU (one core):** 34.7 % vs Electron's 64.8 %
  - **Foreground RSS / footprint:** 471 MB / 533 MB vs Electron's 1007 MB / 932 MB
  - **Window closed RSS / footprint:** 81 MB / 16 MB vs Electron's 433 MB / 104 MB
  - **Installed / download:** 9.9 MB / 4.5 MB vs Electron's 445 MB / 170 MB
  - **Visual parity:** the native WebGPU binding renders three.js test scenes identically to Chrome's
    WebGPU (mean absolute difference 0.000 / 255).
- A three.js developer can ship a native desktop build without Electron and without rewriting their
  scene for `@threert/scene`, while keeping the same ThreeRT runtime and path to hardware ray tracing
  when a project wants `path`.

## Code layout

```text
renderer/                      threert-render        (path tracer crate: BVH, kernels, HDRI/sky baker, LiveCore;
                                                     its scripts' 2D canvas and HUD draw with threert-canvas2d-core)
packages/three/                @threert/three        (`PathTracedRenderer` layer for vanilla Three.js scene graphs +
                                                      `PMREMGenerator`, `ThreeRTSkyAtmosphere`, `ThreeRTVolume`)
path/                          threert-path          JavaScriptCore host bridging `runtime/` + `LiveCore` zero-copy
                               path/js/              JS path-tracer runtime entrypoint (`__engine`, `blob:`/`fetch`)
                               path/sample/          threert-path-sample (vanilla three.js r188 + `GLTFLoader` studio)
runtime/                       runtime/crates/*      threert-jsc, threert-rt, threert-canvas2d-core,
                                                     threert-canvas2d, threert-net, threert-worker,
                                                     threert-pocket-host
                               runtime/js/           web-platform globals (events, timers, window,
                                                     Canvas 2D, net, Web Audio; never imports webgpu/, renderer/, or path/)
webgpu/                        threert-webgpu        WebGPU (`navigator.gpu`) over wgpu for JSC,
                                                     window canvas + headless Offscreen (`webgpu-shot`)
                               webgpu/js/            JS WebGPU binding + runtime entrypoint
                               webgpu/sample/        threert-webgpu-sample (minimal three.js r188 + TSL)
```

**Dependencies point one way: `threert-path → threert-runtime ← threert-webgpu`.**
- **One Canvas 2D rasterizer.** `threert-canvas2d-core` rasterizes, decodes images and lays out text
  and has no script engine in it. **Skia** draws, on the CPU, on every system: it is what the browsers
  three.js games are written in draw a canvas with, so the same calls give the same pixels
  (`tests/pictures.rs` holds it to a browser's, drawing by drawing). `harfrust`, HarfBuzz's port to
  Rust, shapes the text, and the system's font manager answers for its fonts, through Skia. Two bind it
  to an engine: `threert-canvas2d` is the runtime's `__native.c2d` for JavaScriptCore, and `renderer/src/canvas2d.rs` runs the command lists of the path tracer's
  script host (QuickJS or JavaScriptCore) and draws the play window's HUD. The path tracer links the
  core alone: nothing of `threert-jsc`, `threert-rt` or PocketJS. On a machine with no font at all
  text is drawn in built-in dots. **Building**: `skia-bindings` downloads Skia built, from its
  project's releases, and the crate's `build.rs` checks it against the checksums in it (a new version
  of Skia, or a new target, is a new line there). On Linux it links the system's fontconfig and
  FreeType: `libfontconfig1-dev` and `libfreetype-dev` to build, `libfontconfig1` and `libfreetype6`
  to run. There is no Skia built for Windows' static C runtime: a build there uses the DLLs. **Fonts**: the page's own, the
  system's, and the font files of a directory given with `add_font_dir`. Which of the system's answers for a generic
  family or for a character the named ones lack is a browser's choice: `families.rs` has Chromium's lists (which font
  stands for `sans-serif` in a language, and on Windows which are tried for a script), and what is on no list the
  system is asked for with the text's language. That language is the `lang` of the canvas or its parents, or of the page
  for an `OffscreenCanvas`, then the system's. A page's own fonts are `runtime/js/fonts.ts`: `FontFace`, `document.fonts`
  and the `@font-face` rules of its style sheets, in TrueType, OpenType, WOFF or WOFF2 (read by `wuff`), each file
  loaded when text first needs it and drawn with from the next text on. The path tracer gives it the game's `<assets>/fonts` and
  the host's `THREERT_FONTS`: text that names one of their families is drawn with the same font on a
  Mac and on a Linux render node, which has whatever fonts its image has (none: the dots).
  A script's canvas in the path tracer is kept by the host from one command list to the next
  (`canvas2d.rs` `Canvases`: its pixels, state, path, gradients and patterns), so what is drawn after
  a `getImageData` goes on from the state set before it; the script's side lets it go when the object
  is collected, and the host keeps a bounded number.
- A `webgpu` build **never links path-tracer code**: no ray-query kernels, OIDN, DLSS, MetalFX, sky
  baker, or voxel traversal.
- A `path` build never links the WebGPU guest binding.
- A build selects one renderer:

```bash
node tools/build.ts --renderer webgpu    # clean native three.js app: runtime + webgpu (zero path-tracer code)
node tools/build.ts --renderer path      # hardware path tracing: runtime + path tracer + threert-path host
node tools/check-webgpu-gate.ts --render # cargo tree isolation, JS layering, binary size & headless Metal check
node tools/check-path-three.ts           # end-to-end vanilla Three.js path-tracing GPU verification suite
```

**Size and dependency gates hold `webgpu` clean.** CI builds the `webgpu` sample app (release, LTO,
stripped) and checks both binary size against its budget (Pocket Island's size at extraction plus an
explicit margin) and `cargo tree` to verify no `threert-path` / denoiser / upscaler crates enter the
`webgpu` dependency graph. `path` builds have no size gate.

**`path` users see no change.** `threert-render`, `@threert/scene`, `@threert/gameplay`, the clients,
the `dlss` / `oidn` / `net` / `audio` features, and the default build stay as they are.

## What moves from `pocket-agents-island`

| `apps/desktop` today | ThreeRT |
|---|---|
| `crates/webgpu`, `runtime/webgpu.ts` (`navigator.gpu` over wgpu) | `webgpu/` (`threert-webgpu`) |
| `crates/canvas2d` (Canvas 2D, images, fonts on CoreGraphics / CoreText) | `webgpu/` (textures) and `runtime/` (UI text) |
| `crates/pocket-host` (PocketJS runtime + JavaScriptCore guest + wgpu display + native text) | `runtime/` (`threert-runtime`) |
| `crates/net`, `crates/rt`, `runtime/pocket.ts` (timers, fetch, WebSocket, storage, audio) | `runtime/` (`threert-runtime`) |
| `crates/app` window, frame pacing, shell | `runtime/` (window, pacing); app-specific shell stays with the app |
| `crates/agent-host`, Pocket Island's game and UI | stay in `pocket-agents-island` |

The JavaScriptCore guest and native text path live in PocketJS (`pocket-guest-jsc`,
`pocket-wgpu-render`'s `TextPainter`); ThreeRT depends on them rather than copying them.

## Native scene-graph renderers

`webgpu` needs two things from a device: a GPU that wgpu drives, and a JavaScript engine fast enough for
`WebGPURenderer`'s per-frame work. A PlayStation 3 has neither: its RSX predates WebGPU's feature set, and
homebrew has no JIT (PocketJS runs QuickJS on the Cell's PPU). There a native renderer draws three.js's scene
graph instead of three.js's own renderer:

- The scene code is unchanged three.js: it imports `three` (0.188.0) and builds `Object3D`s, geometries,
  materials and lights.
- Once a frame, `RSXRenderer` (TypeScript, about 800 lines) calls `updateMatrixWorld`, walks the graph, and
  packs each object's matrix and material parameters into typed arrays. Geometry and textures are uploaded
  once and cached by id.
- Native code (`rsx3d.c`) draws them on the RSX with three hand-written shader pairs: PBR (metalness and
  roughness, an environment map, a directional, a hemisphere and three point lights, fog), a sky dome, and
  unlit points and lines. A planar mirror uses the stencil buffer.
- PocketJS draws its UI into the same 1920 × 1080 frame after the 3D pass, without a clear.

What it draws: `Mesh`, `InstancedMesh`, `Points`, `Line` and `LineSegments`; `MeshStandardMaterial`,
`MeshPhysicalMaterial`, `MeshPhongMaterial`, `MeshLambertMaterial`, `MeshBasicMaterial` and
`MeshNormalMaterial`, mapped onto the PBR or the unlit shader; ambient, hemisphere, directional and point
lights; `Fog` and `FogExp2`; `PerspectiveCamera`. What lives in three.js's renderer does not carry over:
**shadows, `ShaderMaterial`, `onBeforeCompile` and TSL, render targets and post-processing**. The mirror is
the renderer's own option, not three.js's `Reflector`.

Measured on a PlayStation 3 (CECH-2500, system software 4.81 with custom firmware), 1920 × 1080, from the
demos' own counters. "Submit" is PPU time spent writing the 3D pass's commands, not GPU time.

| Demo | Triangles | Draws | Submit | fps |
|---|---:|---:|---:|---:|
| Showroom: torus knot, PBR satellites, planar mirror | 25,990 | 26 | 0.1 ms | 20 |
| Material grid: 20 spheres, metalness × roughness, mirror | 58,886 | 43 | 0.1 ms | 26 |
| Galaxy: planet, rings, 2,400 point sprites | 5,678 | 7 | 0.1 ms | 30 |
| Instanced wave: 196 instances | 2,362 | 199 | 28.9 ms | 16 |

The RSX has no hardware instancing, so an `InstancedMesh` costs one draw and one constant upload an instance:
that is the 28.9 ms. Where the other demos' frames go (QuickJS walking the graph, the RSX shading 1080p with
a mirror pass, or waiting on vsync) is **not measured yet**, and the Cell's six SPUs are not used.

It is not a `--renderer` of `tools/build.ts` and shares no Rust crate with `runtime/`: the shared
TypeScript scene-graph bridge (`console/js/`), showcase (`console/showcase/`), and platform hosts
(`console/ps3/`, `console/vita/`, `console/3ds/`) live in [`console/`](../console/README.md) and build
with each console's SDK toolchain (PSL1GHT, VitaSDK, devkitARM/citro3d) on top of PocketJS. All three
console backends (`rsx`, `gxm`, `pica`) share the same `ConsoleRenderer` TypeScript front-end and
`ThreeNativeBridge` contract (`__rsx3d` / `__gxm3d` / `__pica3d`), and register into the unified
capability schema via `console/js/capabilities.ts`. It sits between `webgpu`, which keeps all of
three.js, and a [port](PORTS.md), which keeps a game's rules and replaces everything else.

## Unified capability discovery & pluggable extensions

Renderer backends (`path`, `webgpu`, and console scene-graph renderers `rsx`, `gxm`, and `pica` in
`console/js/capabilities.ts`) share the zero-dependency capability schema and plugin registry in
`runtime/js/core/capabilities.ts` (see [`docs/CAPABILITIES.md`](CAPABILITIES.md)):

- **`webgpu/` stays strictly zero-path-tracer:** the ~10 MB `--renderer webgpu` runtime only
  installs the `webgpu` backend (`installed: true`) and links zero path-tracer crates. Unbundled
  backends exist only in the schema (`installed: false` + `bundleId`) for future on-demand bundle
  hosts.
- **App intent over hardware assumptions:** `ThreeRT.resolveRenderer()` defaults to the
  highest-priority installed backend (`"auto"`), while allowing stylized / NPR / custom-post-FX apps
  to explicitly select `paradigm: "raster"` even on ray-tracing-capable hardware.
- **Domain acceleration stays out of core renderers:** app-specific compute hotspots (e.g., native
  compute/SPU traffic or physics kernels) and specialized render passes plug into `ThreeRT.compute`
  (with automatic JS fallback) and `ThreeRT.extensions` instead of adding game-specific methods to
  core renderers.

## Open questions

- **Windows distribution.** The WebGPU development host loads JavaScriptCore from a pinned WebKit build.
  Packaging and servicing that runtime for production Windows apps remain open.
- **TSL coverage.** `webgpu` runs three.js `WebGPURenderer` as written; materials that rely on
  `onBeforeCompile` or GLSL `ShaderMaterial` need TSL equivalents (Pocket Island's port is the worked
  example).
- **One scene, both renderers.** Standalone apps can target both `--renderer path` and `--renderer webgpu` from the same `@threert/scene` + `@threert/gameplay` source via a thin three.js `WebGPURenderer` adapter, while plain three.js apps continue to target `--renderer webgpu` directly with zero path-tracer dependencies.
