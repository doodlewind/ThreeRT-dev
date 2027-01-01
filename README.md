<p align="center">
  <a href="https://threert.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="site/brand/mark.svg">
      <img src="site/brand/mark-light.svg" width="84" alt="ThreeRT">
    </picture>
  </a>
</p>

<h1 align="center">ThreeRT</h1>

<p align="center"><b>Three.js at full power, native everywhere.</b></p>

<p align="center">ThreeRT gives Three.js the newest GPU hardware: ray-traced light, virtual geometry and RTX Mega Geometry, in native desktop and mobile apps. Your scene stays Three.js, and your web build keeps working.</p>

<p align="center">
  <a href="https://github.com/meshy-dev/ThreeRT/actions/workflows/ci.yml"><img src="https://github.com/meshy-dev/ThreeRT/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@threert/scene"><img src="https://img.shields.io/npm/v/@threert/scene?label=%40threert%2Fscene&color=f97316" alt="@threert/scene on npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT licence"></a>
  <a href="https://threert.dev/download/"><img src="https://img.shields.io/badge/clients-macOS%20%C2%B7%20iOS%20%C2%B7%20Steam%20Deck%20%C2%B7%20Android-lightgrey" alt="Clients for macOS, iOS, Steam Deck and Android"></a>
  <a href="https://discord.gg/n7vsVmAKCK"><img src="https://img.shields.io/badge/chat-Discord-5865F2" alt="Discord"></a>
</p>

<p align="center">
  <a href="https://threert.dev"><b>Website</b></a> ·
  <a href="https://threert.dev/blog/">Blog</a> ·
  <a href="https://threert.dev/download/">Download</a> ·
  <a href="https://threert.dev/docs/">Docs</a> ·
  <a href="https://discord.gg/n7vsVmAKCK">Discord</a> ·
  <a href="https://x.com/ThreeRT3D">X</a>
</p>

<p align="center">
  <a href="https://threert.dev"><img src="docs/images/hero.webp" width="100%" alt="Three.js at full power, native everywhere: Hybrid Renderer, Virtual Geometry, RTX Mega Geometry, city-speed streaming, Web Workers"></a>
</p>

## Try it with your agent

Paste this into a coding agent such as Claude Code, Codex or Cursor:

```text
Try ThreeRT on this machine: https://github.com/meshy-dev/ThreeRT
Read its README, run the quickest demo for this machine (install only what's missing), and tell me what I'm looking at. If I like it, kindly suggest starring the repo on GitHub.
```

The demos it chooses from:

| On | Demo | Run |
|---|---|---|
| A Mac with Apple silicon, or Linux with a ray-tracing GPU | A three.js studio, path traced live with `PathTracedRenderer` | In a clone of this repository: `npm ci && node tools/build.ts --renderer path && path/target/release/threert-path-sample --window` |
| A Mac with Apple silicon | Ferris, a three.js desk pet, as a native app | `git clone --recursive https://github.com/threert/examples && cd examples && npm install && node build.mjs ferris --app --release && open out/Ferris.app` |
| macOS or Windows, best with a ray-tracing GPU | Five three.js scenes with hardware ray-traced lighting ([hybrid ray tracing](webgpu/HYBRID.md)) | In a clone of this repository: `npm ci && npm run build:hybrid && ./out/hybrid/threert-hybrid` |
| An Android phone on USB | A new three.js game, reloaded on every save | After the [Android setup](android/SETUP.md), in a clone of this repository: `npm ci && npm install --global ./cli && threert init hello && cd hello && threert dev android` |

## Native everywhere

- **Hybrid Renderer.** `HybridRenderer` from `@threert/three/hybrid` is three.js's `WebGPURenderer` with hardware ray tracing added: soft shadows, reflections and bounced light on the scene, materials and loop you already have. Without ray-tracing hardware the same code draws the ordinary WebGPU picture. [Hybrid ray tracing](webgpu/HYBRID.md).
- **Virtual Geometry Pipeline.** Meshes are cut into clusters. In every frame the GPU picks the ones the view needs, and finer ones stream in as the camera comes closer, within a memory limit that you set. [TokyoRT](https://github.com/threert/TokyoRT) flies through 251 km² of Tokyo with it. [Virtual geometry](packages/three/README.md#virtual-geometry).
- **RTX Mega Geometry.** The camera draws scans of millions of triangles through [virtual geometry](packages/three/README.md#virtual-geometry). On an RTX card the rays meet those same triangles, chosen and built on the GPU in every frame, so shadows, bounced light and reflections keep the detail of the scan. Nothing to switch on: `new HybridRenderer()` finds the hardware, and every other GPU traces a simplified mesh as before. [What rays meet](webgpu/HYBRID.md).
- **Web Workers.** Heavy JavaScript runs off the main thread in a native app too, each worker on a thread and a JavaScript engine of its own, through the web's own API.
- **Adaptive tessellation.** Height maps in a three.js scene become real triangles on the GPU, finer up close, and hardware ray tracing uses the same ones, so light and shadow follow the relief. One call: [`enableAdaptiveTessellation(renderer)`](packages/three/README.md#adaptive-tessellation) from `@threert/three/tessellation`.
- **Path tracing.** `PathTracedRenderer` from `@threert/three/path` takes the place of `THREE.WebGLRenderer` and traces every light and every bounce live, at 60 fps on ray-tracing hardware, on macOS and Linux. [Against three.js](#path-traced-against-threejs-at-its-strongest).
- **Ship it like a native app.** A three.js page becomes a small desktop app: JavaScriptCore and native WebGPU in one process, 9.9 MB installed where its Electron build is 445 MB. It can do what native apps do: read the system's apps, icons and wallpaper, sit above your windows as a desk pet, or live under them as a wallpaper at 0 % CPU while covered. [Desktop apps](https://threert.dev/docs/desktop/).
- **Android and iOS apps, straight from three.js.** The [`threert` CLI](cli/README.md) builds one three.js r188 project into an app with its own name, icon and id, drawn on Vulkan or Metal by ThreeRT's native renderer.
- **Down to the bare metal.** Where there is no browser and no OpenGL or Vulkan, three.js's scene graph runs on QuickJS and ThreeRT draws it on the console's own GPU: the RSX of a [Sony PS3](https://threert.dev/blog/ps3/), and Nintendo 3DS and PS Vita. Experimental: [`console/`](console/README.md). One game on an RTX 5070, a PS3, a PS Vita and a Raspberry Pi CM0: [where the code of each device is](docs/EVERY-DEVICE.md#where-the-code-of-each-device-is).

**Three + RT:** Three, for the API you already know; RT, for ray tracing, real time, and the runtime under both.

## Renderers: what each keeps of three.js

Each way of running a three.js project keeps part of three.js and replaces the rest. In this repository, two desktop renderers are selected at build time (`node tools/build.ts --renderer path` or `--renderer webgpu`). They share the native runtime (`runtime/`) with one-way dependencies (`threert-path → threert-runtime ← threert-webgpu`), enforced by CI (`node tools/check-webgpu-gate.ts`) so a `webgpu` build links no ray-tracing code at all. A third tier, [`console/`](console/README.md), shares a native scene-graph renderer across PlayStation 3, PlayStation Vita, and Nintendo 3DS on PocketJS.

| | `path` | `webgpu` ([`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md)) | `console` ([`console/README.md`](console/README.md)) |
|---|---|---|---|
| **Keeps of three.js** | Vanilla `three.js` scene graph + loaders/addons via [`@threert/three/path`](packages/three) (`PathTracedRenderer`), or `@threert/scene` | three.js and its `WebGPURenderer`, unchanged, + TSL node materials | The scene graph: objects, geometry, materials, lights |
| **Replaces** | three.js's raster renderer, with a hardware path tracer | The browser, with the native runtime | three.js's renderer, with a native one |
| **Renderer** | `@threert/three/path` (`PathTracedRenderer`) on JavaScriptCore (`path/`) + Rust/wgpu compute path tracer (hardware ray queries, OIDN, DLSS / MetalFX) | three.js r188 `WebGPURenderer` over native `navigator.gpu` (wgpu) | Shared TypeScript scene-graph bridge (`ConsoleRenderer`) over native PS3 RSX (`__rsx3d` + 6×SPU), PS Vita GXM (`__gxm3d`), and Nintendo 3DS PICA200 (`__pica3d`, 6-stage TEV + LUT lighting); three.js r188 on QuickJS (no JIT) |
| **GPU** | Ray-tracing hardware (Apple M-series, RTX, RDNA2+) | Any GPU wgpu supports (Metal, Vulkan, D3D12) | PS3 RSX (1920 × 1080), PS Vita GXM (960 × 544), Old 3DS PICA200 (400 × 240 stereo + 320 × 240 touch) |
| **UI** | The game HUD | [System DOM overlay](webgpu/HYBRID.md#desktop-dom-overlay) in macOS and Windows hybrid entries, PocketJS where installed by the host | PocketJS in the same frame |
| **Footprint** | Full ThreeRT clients | Proven at **9.9 MB installed / 4.5 MB download** (vs 445 / 170 MB Electron); also a Wayland wallpaper host (`webgpu/wallpaper`) | 16–30 fps (PS3), 14–42 fps (Vita), 15–29 fps (2011 Old 3DS) across shared showcase demos in [`console/`](console/README.md); built with console SDK toolchains, not `tools/build.ts` |

### Android handhelds

The Android host selects `raster` at construction. Keep the r188 scene graph, animation and material APIs. Rust owns retained bounds, visibility, ordering, GPU buffers, draw submission and presentation. The r188 frontend still manages render passes and compiles custom TSL graphs. The mobile preset also packs compatible opaque meshes into a native forward stream. Both kinds of draw share depth and color attachments.

See [Android setup](android/SETUP.md), the [example project](android/examples/knot-studio.js) and the [benchmark procedure](android/bench/USAGE.md).

### A native renderer for the scene graph

three.js's `WebGPURenderer` needs WebGPU, and it does its per-frame work in JavaScript, which runs several times slower without a JIT. Consoles such as the PlayStation 3, PlayStation Vita, and Nintendo 3DS have neither WebGPU nor a JIT. There the scene code still imports `three` and builds a three.js scene graph; once a frame, `ConsoleRenderer` (`console/js/`) walks the graph, packs each object's transform and material into typed arrays, and hands them to native code that draws on RSX, GXM, or PICA200. three.js's own renderer never runs, so what lives in it does not carry over: shadows, `ShaderMaterial` and TSL, three.js's post-processing. This sits between `webgpu`, which keeps all of three.js, and a [port](docs/PORTS.md), which keeps only a game's rules. [`console/README.md`](console/README.md) and [`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md) have what it draws and what it costs.

## Path-traced: against three.js at its strongest

On GPUs with ray-tracing hardware: the same scene file, run by both engines on the same Mac. three.js gets everything it has: shadow maps, image-based lighting and, on WebGPU, its own SSGI, SSR and TRAA.

| three.js r188 | ThreeRT |
|---|---|
| ![Amazon Lumberyard Bistro at night in three.js](site/media/bistro/hero-three.webp) | ![The same frame in ThreeRT](site/media/bistro/hero-rt.webp) |
| ![Beeple's Zero-Day in three.js](site/media/zero-day/tuned.webp) | ![The same frame in ThreeRT](site/media/zero-day/live.webp) |

| Bistro night, 1280 × 720 | Frame cost | Error against the reference (ΔE, lower is closer) |
|---|---|---:|
| **ThreeRT, live** | 15.5 ms (60 fps) | **3.4** |
| three.js, WebGPU + SSGI + SSR + TRAA | 34.7 ms (29 fps) | 10.1 |
| three.js, WebGL tuned | 15.9 ms (60 fps) | 12.1 |

The reference is an unbiased offline render (4,096 samples per pixel, no denoiser). The method, every scene, and where three.js is ahead (it draws small scenes in about 1 ms) are in [`docs/COMPARE.md`](docs/COMPARE.md).

## Get started

### Run vanilla three.js with hardware path tracing (`path`, macOS and Linux)

```bash
npm install
node tools/build.ts --renderer path        # builds threert-render + native JSC Three.js host (threert-path-sample)
node tools/check-path-three.ts             # headless GPU path-traced verification (GLTFLoader, SkinnedMesh, HDRLoader)
path/target/release/threert-path-sample --window   # interactive OrbitControls path-traced studio window
```

The showcase ([`path/sample/scene.ts`](path/sample/scene.ts)) imports unmodified `three`, `GLTFLoader`, `OrbitControls`, and `RoomEnvironment`, and renders through `PathTracedRenderer` ([`packages/three`](packages/three)).

### Run three.js natively (`webgpu`, macOS and Linux)

```bash
npm install
node tools/build.ts --renderer webgpu      # the runtime and the webgpu renderer; no path-tracer code is linked
node tools/check-webgpu-gate.ts --render   # dependency isolation, JS layering, binary size, a headless render
```

The sample is plain three.js and TSL ([`webgpu/sample/scene.ts`](webgpu/sample/scene.ts)); the Omarchy wallpaper host is [`webgpu/wallpaper`](webgpu/wallpaper). How it is built and measured: [`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md).

### Add hardware ray queries to WebGPURenderer (`hybrid`, experimental)

The [hybrid examples](webgpu/HYBRID.md) run three.js r188 on a native GPU. WebGPURenderer draws the main image. Hardware ray queries add soft shadows, ambient occlusion, diffuse bounce light and reflections. A temporal filter uses per-instance motion. The [shared wgpu 31 crates](gpu/README.md) also serve the path tracer. The same app falls back to the ordinary WebGPU draw when queries are unavailable.

```sh
npm ci
npm run build:hybrid
./out/hybrid/threert-hybrid   # Windows x64 builds threert-hybrid.exe
```

Press **1–5** to switch scenes, **Space** to toggle tracing, **Q** to change ray resolution, **F8** to compare [reflection paths](webgpu/HYBRID.md#reflection-paths), **F9** to compare [ray sampling](webgpu/HYBRID.md#ray-sampling), **P** to pause, and **Esc** to exit. Run `npm run bench:hybrid` then `npm run capture:hybrid` on a ray-query GPU for an offline comparison in `out/hybrid/compare.html`.

To package a single-canvas app, run `node cli/threert.ts build --renderer hybrid --entry webgpu/sample/circuit-app.ts --quality medium --out out/hybrid-app`. The [build adapter](webgpu/HYBRID.md#package-an-existing-source-entry) also accepts `--project` and `--assets`. Try [Astral Tide](webgpu/sample/astral-tide.ts) to inspect animated wireframe, multi-material instancing, custom blending and their reflections. See [hybrid ray tracing](webgpu/HYBRID.md) for the options and limits.

[Knot studio](webgpu/sample/dom-controls.ts) combines a native WebGPU scene with HTML controls. Build it with `node cli/threert.ts build webgpu/sample/dom-controls.ts --renderer hybrid --html webgpu/sample/dom-controls.html --out out/knot`. The [DOM overlay](webgpu/HYBRID.md#desktop-dom-overlay) uses WKWebView on macOS and WebView2 on Windows.

### Run the handheld app (`raster`, Android)

Follow [the toolchain setup](android/SETUP.md), then build and install the signed ARM64 package.

```sh
node android/build.ts --release
adb install -r out/android/ThreeRT.apk
```

**Open project** runs a bundled JavaScript file selected in Android Files. Catalog games fetch the published content at launch. The previous Android path-tracing demo is retired.

### Package one three.js game as an Android and an iOS app

The [`threert` CLI](cli/README.md) turns one three.js game into its own app on both platforms, with its name, icon and id, opening straight into the game. Start from [the template](templates/game) or port a game with the [threert-game-shell skill](.claude/skills/threert-game-shell/SKILL.md).

```sh
npm install --global ./cli
threert init star-hop && cd star-hop
threert dev android            # or ios: reloaded on every save
threert build android --release && threert build ios --release
```

### three.js on a Sony PS3

The PS3 runtime and its three.js renderer are built in [PocketJS](https://github.com/pocket-nexus/pocketjs/tree/main/programs/ps3), with PSL1GHT, for a console with custom firmware. How it works and what it measured: [three.js on a Sony PS3](https://threert.dev/blog/ps3/).

### Build standalone native apps (`path` and `webgpu`)

Build independent, self-contained native desktop `.app` binaries directly from source — zero browser, zero platform store dependency — using the unified standalone app builder in [`threert/examples`](https://github.com/threert/examples):

- **`--renderer path`**: links `threert-render` (`LiveCore` + `GameSession` + `winit`) into a standalone hardware ray-traced macOS `.app` bundle.
- **`--renderer webgpu`**: links `threert-jsc` + `threert-webgpu` into a lightweight native three.js macOS `.app` bundle with zero path-tracer code.

```bash
# In the threert/examples repository:
node build.mjs smart-room --renderer path --app --release     # standalone hardware ray-traced .app
node build.mjs smart-room --renderer webgpu --app --release   # same scene on native three.js WebGPU
node build.mjs helmet-three --app --release                   # plain three.js WebGPU desktop app
```

The same `@threert/scene` + `@threert/gameplay` app source can target both `--renderer path` and `--renderer webgpu`, or a plain `three.js` app can target `--renderer webgpu` directly. See the [desktop apps guide](https://threert.dev/docs/desktop/), or run scenes directly from the engine CLI (`threert-render play` / `threert-render render`, below).

### Packages

| Package | What |
|---|---|
| [`@threert/three`](packages/three) | Native hardware path-tracing renderer layer (`PathTracedRenderer`) for unmodified vanilla `three.js` scenes, loaders, `SkinnedMesh`, `InstancedMesh`, IBL, and node materials (TSL, `@threert/three/tsl`) |
| [`@threert/scene`](packages/scene) | The three.js-style scene API: meshes, PBR materials, lights, glTF models, physics, volumes |
| [`@threert/gameplay`](packages/gameplay) | Games: state, transactional handlers, world handlers, frame scripts; input, a HUD and a channel to the app that runs the game; deterministic and replayable |
| [`@threert/voxel`](packages/voxel) | Destructible voxel levels: explosions, cuts, and pieces that break off as rigid bodies |

```bash
npm install @threert/scene @threert/gameplay
```

`threert dev` bundles these for you. Install them from npm for types, tests, or a build pipeline of your own.

### Build the engine from source

The engine is Rust and [wgpu](https://wgpu.rs): hardware ray queries where the GPU has them (Metal, Vulkan), a software BVH where it does not. You need Rust, Node 24 and [Bun](https://bun.sh).

```bash
npm install && bun scripts/setup.ts      # assets/ -> the machine's shared asset store, then fetch what is missing
node tools/build-scenes.ts                # scenes/*.ts + games -> out/bundles/<id>.js
bun renderer/build.ts                     # -> renderer/target/release/threert-render

renderer/target/release/threert-render play out/bundles/light-room.js                         # a game, in a window
renderer/target/release/threert-render render out/bundles/cornell-box.js -o out/cornell.png --spp 32   # a scene, to an image
node tools/three/open.ts scenes/bistro.ts # the same scene in three.js, in your browser
```

In the window: drag to orbit, right-drag to pan, wheel to zoom, WASD/QE to fly, `R` to reset, `P` for a snapshot.

`play` and `live` take `--quality` (`auto`, `native`, `quality`, `balanced`, `performance`, `ultra-performance`),
`--reconstruction` (`builtin`, `builtin-upscaler`, `auto`, an upscaler: `fsr`, `metalfx`, `dlss`; a joint denoiser:
`metalfx-denoised`, `dlss-rr`; or a list in order of preference) and `--latency`. FSR 1 also runs on WebGPU; DLSS requires an opt-in NVIDIA
SDK build; MetalFX requires supported Apple hardware. See
[live rendering settings and the TypeScript API](docs/RUNTIME.md#live-rendering-settings).

```bash
npm test && npm run typecheck && (cd renderer && cargo test --release)   # scene API, gameplay, runtime and engine tests
npm run test:render                                                      # the render test suite, on the GPU
```

## Demos in this repository

| Demo | What | Run |
|---|---|---|
| **Light Room** | A small game: click coins, the floor, the balls, the crate and the walls | `threert-render play out/bundles/light-room.js` |
| **Bistro** | Amazon Lumberyard Bistro at night: a slice, the district, and a crowd of 150 walkers and 60 vans | [`games/bistro-slice`](games/bistro-slice), [`bistro-district`](games/bistro-district), [`bistro-crowd`](games/bistro-crowd) |
| **Zero-Day** | Beeple's Zero-Day (Measure One), animated | [`games/zero-day`](games/zero-day) |
| **Tokyo** | Shinjuku and Shiba from the PLATEAU city model, with a live time of day | [`games/tokyo`](games/tokyo), [`tools/tokyo`](tools/tokyo) |
| **Voxel level** | A destructible voxel city: explosions, cuts, whole buildings brought down in pieces, dust and smoke | [`games/voxel-level`](games/voxel-level), [`docs/VOXEL.md`](docs/VOXEL.md) |
| **Showreel** | Light and physics together: glowing balls down a staircase, a wrecking ball through a tower of glowing bricks, 400 lanterns | [`games/showreel`](games/showreel) |

## Repository layout

| Directory | What |
|---|---|
| [`renderer/`](renderer) | The engine: the Rust + wgpu path tracer, live viewport, denoiser, post, and an embedded QuickJS that runs scene code (`threert-render`); `voxel-core` and `physics-core` (Rapier) also build for wasm32 |
| [`runtime/`](runtime) | The native runtime: the JavaScriptCore guest, web-platform globals (timers, messages, fetch, WebSocket, storage, Canvas 2D, [Web Audio](docs/WEB-AUDIO.md)), and the PocketJS host |
| [`android/`](android/README.md) | Android host, PocketJS library, package builder, game adapters and performance collector |
| [`raster/`](raster/README.md) | Native raster renderer, three.js scene adapter and TSL mobile shading |
| [`webgpu/`](webgpu) | The `webgpu` renderer: `navigator.gpu` over wgpu, the sample, the headless `webgpu-shot`, and the Wayland wallpaper host |
| [`packages/`](packages) | `@threert/scene`, `@threert/gameplay`, `@threert/voxel`, `@threert/three`, `@threert/sculpt` |
| [`scenes/`](scenes), [`games/`](games) | The reference catalog (Cornell box, material grid, Bistro, Zero-Day, …) and the playable content |
| [`tests/`](tests) | The render test suite (analytic and temporal checks) and the three.js compatibility set |
| [`tools/`](tools) | Bundling, benches and gates, the three.js comparison, the Tokyo pipeline |
| [`compare/`](compare) | Hello-world scenes side by side in three.js and ThreeRT |
| [`ue5/`](ue5) | UE5 reference captures (Lumen and the Path Tracer): the ground truth the renderer is measured against |
| [`site/`](site) | [threert.dev](https://threert.dev): the landing page, the blog, Download and Docs |

## Documentation

- [Getting started](https://threert.dev/docs/): the client, a first scene, the dev loop, packages
- [Blog](https://threert.dev/blog/): engineering notes; the first is [three.js on a Sony PS3](https://threert.dev/blog/ps3/)
- [`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md): what each way of running keeps of three.js: the `path` and `webgpu` renderers, native scene-graph renderers, crate layout and size-gate rules
- [`docs/HOSTS.md`](docs/HOSTS.md): hosts and capabilities: what runs a page, what a project asks of it, several projects in one repository, a host of your own
- [`docs/HUD.md`](docs/HUD.md): a HUD on every host: a file of the project, a page or a tree of components, over a scene that knows nothing of it
- [`docs/WIDGETS.md`](docs/WIDGETS.md): things on the Mac's desktop: a three.js page without a window, built with `threert build macos`
- [`docs/DIAGNOSTICS.md`](docs/DIAGNOSTICS.md): compatibility reports: how well a project and a client match on a device, and what to send when a title does not work
- [`docs/STATS.md`](docs/STATS.md): rendering statistics on every device, what limits the frame rate, and quality that adapts to it
- [`docs/EVERY-DEVICE.md`](docs/EVERY-DEVICE.md): how to write a three.js game so that consoles and small computers can run it too, with nothing in it for any of them
- [`docs/PREPARE.md`](docs/PREPARE.md): a large still scene prepared once, its levels, its light and what can be seen, and each device's share of it
- [`docs/SIMULATION.md`](docs/SIMULATION.md): what happens in a game as one module without a picture, the same in a browser and on a console, and how that is checked
- [`docs/RUNTIME.md`](docs/RUNTIME.md): how scene code runs in the engine: setup, handlers, world handlers, frame scripts, physics
- [`docs/MATERIAL_FUNCTIONS.md`](docs/MATERIAL_FUNCTIONS.md): a WGSL body on a material, run by the path tracer at every hit
- [`docs/VOXEL.md`](docs/VOXEL.md): the voxel engine, measured on a destructible level
- [`docs/PORTS.md`](docs/PORTS.md): a game written once for ThreeRT, and ports of it to devices the engine does not run on, outside the game
- [`docs/COMPARE.md`](docs/COMPARE.md): three.js at its strongest against ThreeRT, in frame rate and image quality
- [`webgpu/HYBRID.md`](webgpu/HYBRID.md): ray-traced lighting for three.js `WebGPURenderer`, and its [status and reason values](docs/HYBRID-REFERENCE.md)
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): the layers of the path tracer, its conventions and its surface BSDF
- [Scene authoring skill](.claude/skills/threert-scene-authoring/SKILL.md): photo-referenced scenes with a coding agent
- [Standalone examples](https://github.com/threert/examples): independent native macOS apps built directly with `--renderer path` and `--renderer webgpu` (see also [Desktop apps](https://threert.dev/docs/desktop/))

## Contributing

Issues and pull requests are welcome. [`AGENTS.md`](AGENTS.md) has the rule that comes first, for people and coding agents: a game does not know its devices. [`docs/WORKFLOW.md`](docs/WORKFLOW.md) covers how work lands: one PR per item, the merge gate by tier, and CI. PRs are squash-merged.

The project started inside another repository and was extracted on 2026-11-10; PR numbers #1 to #139 in the docs refer to that one.

## Licence and credits

ThreeRT is under the [MIT licence](LICENSE), and so are the ThreeRT apps for macOS ([`macos/`](macos/)) and iPhone ([`iphone/`](iphone/)) in this repository.

The assets are not in the repository; `bun scripts/setup.ts` fetches them. Third-party content keeps its own terms, listed in [`docs/ASSETS.md`](docs/ASSETS.md):

- **Amazon Lumberyard Bistro**: Amazon Lumberyard (2017). **Zero-Day**: Mike Winkelmann (Beeple) and Kate Anderson (2019). Both from NVIDIA's Open Research Content Archive (ORCA), CC BY 4.0, converted from FBX to glTF.
- **Tokyo**: the 3D city model is Project PLATEAU (MLIT Japan); elevation and aerial photos are GSI; roads and places are © OpenStreetMap contributors (ODbL). The compiler in `tools/city` is from [jeantimex/tokyo](https://github.com/jeantimex/tokyo) (MIT).
- Poly Haven and Quaternius assets are CC0; the glTF sample models are Khronos'.

three.js is an independent open-source project; ThreeRT is not affiliated with it.

<p align="center"><sub>A research project from <a href="https://meshy.ai/">MeshyAI</a></sub></p>
