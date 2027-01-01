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

<p align="center">ThreeRT is a cross-platform runtime that brings Three.js to more devices, with hardware ray tracing in real time, desktop and mobile apps, and bare-metal speed.</p>

<p align="center">
  <a href="https://github.com/meshy-dev/ThreeRT/actions/workflows/ci.yml"><img src="https://github.com/meshy-dev/ThreeRT/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@threert/three"><img src="https://img.shields.io/npm/v/@threert/three?label=%40threert%2Fthree&color=f97316" alt="@threert/three on npm"></a>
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

| In a browser | In ThreeRT, ray traced |
|---|---|
| [![A wet street in Edinburgh at dusk, two cars and a robot, in a browser](site/media/edinburgh/web.webp)](https://github.com/threert/EdinburghRT) | [![The same frame in ThreeRT: the tail lights and the lamps are reflected in the wet stones, and the cars have shadows under them](site/media/edinburgh/rt.webp)](https://github.com/threert/EdinburghRT) |

<p align="center"><sub><a href="https://github.com/threert/EdinburghRT">EdinburghRT</a>: one three.js project. <a href="https://edinburgh.threert.app/">Walk it in your browser</a>, then open it in the <a href="https://threert.dev/download/">ThreeRT app</a>.</sub></p>

## Try it with your agent

Paste this into a coding agent such as Claude Code, Codex or Cursor:

```text
Try ThreeRT on this machine: https://github.com/meshy-dev/ThreeRT
Read its README, run the quickest demo for this machine (install only what's missing), and tell me what I'm looking at. If I like it, kindly suggest starring the repo on GitHub.
```

The demos it chooses from:

| On | Demo | Run |
|---|---|---|
| macOS or Windows, best with a ray-tracing GPU | Five three.js scenes with hardware ray-traced lighting ([hybrid ray tracing](webgpu/HYBRID.md)); **Space** turns the rays off and on | In a clone of this repository: `npm ci && npm run build:hybrid && ./out/hybrid/threert-hybrid` |
| A Mac with Apple silicon | Ferris, a three.js desk pet, as a native app | `git clone --recursive https://github.com/threert/examples && cd examples && npm install && node build.mjs ferris --app --release && open out/Ferris.app` |
| An Android phone on USB | A new three.js game, reloaded on every save | After the [Android setup](android/SETUP.md), in a clone of this repository: `npm ci && npm install --global ./cli && threert init hello && cd hello && threert dev android` |

## Native everywhere

- **Ray-traced light for the three.js you have.** `HybridRenderer` is three.js's own `WebGPURenderer` with hardware ray tracing added: soft shadows, ambient occlusion, bounced light and reflections, on macOS, Windows, Linux, iPhone and Android. Materials, TSL and post-processing stay three.js. [How it works](#hybrid-ray-tracing).
- **Adaptive tessellation.** Height maps in a three.js scene become real triangles on the GPU, finer up close, and hardware ray tracing uses the same ones, so light and shadow follow the relief. One call: [`enableAdaptiveTessellation(renderer)`](packages/three/README.md#adaptive-tessellation) from `@threert/three/tessellation`.
- **Ship it like a native app.** A three.js page becomes a small desktop app: JavaScriptCore and native WebGPU in one process, 9.9 MB installed where its Electron build is 445 MB. It can do what native apps do: read the system's apps, icons and wallpaper, sit above your windows as a desk pet, or live under them as a wallpaper at 0 % CPU while covered. [Desktop apps](https://threert.dev/docs/desktop/).
- **Android and iOS apps, straight from three.js.** The [`threert` CLI](cli/README.md) builds one three.js r188 project into an app with its own name, icon and id, drawn on Vulkan or Metal by ThreeRT's native renderer.
- **Down to the bare metal.** Where there is no browser and no OpenGL or Vulkan, three.js's scene graph runs on QuickJS and ThreeRT draws it on the console's own GPU: the RSX of a [Sony PS3](https://threert.dev/blog/ps3/), and Nintendo 3DS and PS Vita. Experimental: [`console/`](console/README.md). One game on an RTX 5070, a PS3, a PS Vita and a Raspberry Pi CM0: [where the code of each device is](docs/EVERY-DEVICE.md#where-the-code-of-each-device-is).

**Three + RT:** Three, for the API you already know; RT, for ray tracing, real time, and the runtime under both.

## Hybrid ray tracing

three.js draws the picture, and the GPU's ray-tracing hardware works out the light in it.

```ts
import { HybridRenderer } from "@threert/three/hybrid";

const renderer = new HybridRenderer();   // three.js's WebGPURenderer, with rays
await renderer.init();
renderer.setAnimationLoop(() => renderer.render(scene, camera));
```

A project that has a `WebGPURenderer` already needs no change in its code: `"renderer": "hybrid"` in its `threert.json` is enough. Where there are no ray queries, a browser among them, the same code draws as ordinary WebGPU.

| three.js, shadow maps | The same scene with `HybridRenderer` |
|---|---|
| ![A porcelain horse in a gallery in three.js](site/media/hybrid/gallery-three.webp) | ![The same frame with ray tracing: light reaches the shaded side of the horse, and the floor reflects the plinth and the walls](site/media/hybrid/gallery-rt.webp) |
| ![A solar orrery in three.js](site/media/hybrid/orrery-three.webp) | ![The same frame with ray tracing](site/media/hybrid/orrery-rt.webp) |
| ![A neon race circuit in three.js](site/media/hybrid/race-three.webp) | ![The same frame with ray tracing](site/media/hybrid/race-rt.webp) |

| The rays add | |
|---|---|
| **Shadows** | Traced for each light, soft where the light has a size, and without shadow maps to tune |
| **Bounced light** | Light that comes off a coloured wall or a glowing mesh reaches what is around it, and follows what moves |
| **Reflections** | Glossy and mirror reflections of what is in the scene, outside the picture as well, and through glass |
| **Ambient occlusion** | From the geometry itself, not from the depth in the picture |

Few rays a pixel are made into a steady picture by a temporal filter of its own or by OIDN, DLSS Ray Reconstruction or MetalFX, and a smaller picture into a large one by FSR, DLSS or MetalFX, each where the device has it. Quality, samples and resolution are [options](packages/three/README.md#hybrid-ray-tracing-for-webgpurenderer). What is covered and what is not yet: [data flow and limits](webgpu/HYBRID.md#data-flow-and-limits).

Large scenes have [virtual geometry](packages/three/README.md#virtual-geometry) and [adaptive tessellation](packages/three/README.md#adaptive-tessellation), which the camera and the rays share.

### Made with it

| Project | What |
|---|---|
| [EdinburghRT](https://github.com/threert/EdinburghRT) | A walk through Edinburgh's Old Town, from the Mercat Cross past St Giles' Cathedral. [In the browser](https://edinburgh.threert.app/) |
| [TokyoRT](https://github.com/threert/TokyoRT) | Tokyo from survey data, streamed as virtual geometry |
| [The Great Library](https://github.com/threert/the-great-library) | 78,572 books, every spine its own and all of them in memory at once. [In the browser](https://library.threert.app) |
| [Gare de Strasbourg](https://github.com/threert/StrasbourgStationRT) | The station after the rain, on desktop, iOS and Android. [In the browser](https://gare.threert.app/) |
| [SpellscapeRT](https://github.com/threert/SpellscapeRT) | A spellcraft sandbox in five worlds. [In the browser](https://threert.github.io/SpellscapeRT/) |
| [ChristmasCabinRT](https://github.com/threert/ChristmasCabinRT) | A Christmas tree in a snowed-in log cabin |

## Renderers: what each keeps of three.js

Each way of running a three.js project keeps part of three.js and replaces the rest. On the desktop `node tools/build.ts` builds `hybrid`, and `--renderer webgpu` the same without rays: CI checks (`node tools/check-webgpu-gate.ts`) that it links no ray-tracing code at all. Both stand on the native runtime (`runtime/`). Another tier, [`console/`](console/README.md), shares a native scene-graph renderer across PlayStation 3, PlayStation Vita, and Nintendo 3DS on PocketJS.

| | `hybrid` ([`webgpu/HYBRID.md`](webgpu/HYBRID.md)) | `webgpu` ([`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md)) | `console` ([`console/README.md`](console/README.md)) |
|---|---|---|---|
| **Keeps of three.js** | three.js and its `WebGPURenderer`, TSL node materials and post-processing | three.js and its `WebGPURenderer`, unchanged, + TSL node materials | The scene graph: objects, geometry, materials, lights |
| **Replaces** | The browser, with the native runtime, and the light of the main view, with traced light | The browser, with the native runtime | three.js's renderer, with a native one |
| **Renderer** | three.js r188 `WebGPURenderer` over native `navigator.gpu` (wgpu), with passes of hardware ray queries on the same device ([`@threert/three/hybrid`](packages/three)) | three.js r188 `WebGPURenderer` over native `navigator.gpu` (wgpu) | Shared TypeScript scene-graph bridge (`ConsoleRenderer`) over native PS3 RSX (`__rsx3d` + 6×SPU), PS Vita GXM (`__gxm3d`), and Nintendo 3DS PICA200 (`__pica3d`, 6-stage TEV + LUT lighting); three.js r188 on QuickJS (no JIT) |
| **GPU** | Ray-tracing hardware (Apple, NVIDIA, AMD and phones with ray queries); ordinary WebGPU drawing on any other | Any GPU wgpu supports (Metal, Vulkan, D3D12) | PS3 RSX (1920 × 1080), PS Vita GXM (960 × 544), Old 3DS PICA200 (400 × 240 stereo + 320 × 240 touch) |
| **UI** | [System DOM overlay](webgpu/HYBRID.md#desktop-dom-overlay) on macOS and Windows | PocketJS, where the host installs it | PocketJS in the same frame |
| **Footprint** | The ThreeRT apps, and apps of your own | Proven at **9.9 MB installed / 4.5 MB download** (vs 445 / 170 MB Electron); also a Wayland wallpaper host (`webgpu/wallpaper`) | 16–30 fps (PS3), 14–42 fps (Vita), 15–29 fps (2011 Old 3DS) across shared showcase demos in [`console/`](console/README.md); built with console SDK toolchains, not `tools/build.ts` |

### Android handhelds

The Android host selects `raster` at construction. Keep the r188 scene graph, animation and material APIs. Rust owns retained bounds, visibility, ordering, GPU buffers, draw submission and presentation. The r188 frontend still manages render passes and compiles custom TSL graphs. The mobile preset also packs compatible opaque meshes into a native forward stream. Both kinds of draw share depth and color attachments.

See [Android setup](android/SETUP.md), the [example project](android/examples/knot-studio.js) and the [benchmark procedure](android/bench/USAGE.md).

### A native renderer for the scene graph

three.js's `WebGPURenderer` needs WebGPU, and it does its per-frame work in JavaScript, which runs several times slower without a JIT. Consoles such as the PlayStation 3, PlayStation Vita, and Nintendo 3DS have neither WebGPU nor a JIT. There the scene code still imports `three` and builds a three.js scene graph; once a frame, `ConsoleRenderer` (`console/js/`) walks the graph, packs each object's transform and material into typed arrays, and hands them to native code that draws on RSX, GXM, or PICA200. three.js's own renderer never runs, so what lives in it does not carry over: shadows, `ShaderMaterial` and TSL, three.js's post-processing. This sits between `webgpu`, which keeps all of three.js, and a [port](docs/PORTS.md), which keeps only a game's rules. [`console/README.md`](console/README.md) and [`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md) have what it draws and what it costs.

## Get started

### Run three.js with ray-traced light (`hybrid`; macOS, Windows and Linux)

```sh
npm ci
npm run build:hybrid
./out/hybrid/threert-hybrid   # Windows x64 builds threert-hybrid.exe
```

Press **1–5** to switch scenes, **Space** to toggle tracing, **Q** to change ray resolution, **F8** to compare [reflection paths](webgpu/HYBRID.md#reflection-paths), **F9** to compare [ray sampling](webgpu/HYBRID.md#ray-sampling), **P** to pause, and **Esc** to exit. Run `npm run bench:hybrid` then `npm run capture:hybrid` on a ray-query GPU for an offline comparison in `out/hybrid/compare.html`.

To package a single-canvas app, run `node cli/threert.ts build --renderer hybrid --entry webgpu/sample/circuit-app.ts --quality medium --out out/hybrid-app`. The [build adapter](webgpu/HYBRID.md#package-an-existing-source-entry) also accepts `--project` and `--assets`. Try [Astral Tide](webgpu/sample/astral-tide.ts) to inspect animated wireframe, multi-material instancing, custom blending and their reflections. See [hybrid ray tracing](webgpu/HYBRID.md) for the options and limits.

[Knot studio](webgpu/sample/dom-controls.ts) combines a native WebGPU scene with HTML controls. Build it with `node cli/threert.ts build webgpu/sample/dom-controls.ts --renderer hybrid --html webgpu/sample/dom-controls.html --out out/knot`. The [DOM overlay](webgpu/HYBRID.md#desktop-dom-overlay) uses WKWebView on macOS and WebView2 on Windows.

### Run three.js natively, without rays (`webgpu`, macOS and Linux)

```bash
npm install
node tools/build.ts --renderer webgpu      # the runtime and the webgpu renderer; no path-tracer code is linked
node tools/check-webgpu-gate.ts --render   # dependency isolation, JS layering, binary size, a headless render
```

The sample is plain three.js and TSL ([`webgpu/sample/scene.ts`](webgpu/sample/scene.ts)); the Omarchy wallpaper host is [`webgpu/wallpaper`](webgpu/wallpaper). How it is built and measured: [`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md).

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

### Build standalone native apps

Build independent, self-contained native desktop `.app` binaries directly from source — zero browser, zero platform store dependency — using the unified standalone app builder in [`threert/examples`](https://github.com/threert/examples):

- **`--renderer webgpu`**: links `threert-jsc` + `threert-webgpu` into a lightweight native three.js macOS `.app` bundle with zero path-tracer code.

```bash
# In the threert/examples repository:
node build.mjs smart-room --renderer webgpu --app --release   # a scene on native three.js WebGPU
node build.mjs helmet-three --app --release                   # plain three.js WebGPU desktop app
```

See the [desktop apps guide](https://threert.dev/docs/desktop/).

### Packages

| Package | What |
|---|---|
| [`@threert/three`](packages/three) | For three.js projects: `HybridRenderer` (`/hybrid`), adaptive tessellation, virtual geometry, and [the rest](packages/three/README.md#entry-points) |
| [`@threert/scene`](packages/scene) | For the path tracer: a three.js-style scene API with meshes, PBR materials, lights, glTF models, physics, volumes |
| [`@threert/gameplay`](packages/gameplay) | For the path tracer, games: state, transactional handlers, world handlers, frame scripts; input, a HUD and a channel to the app that runs the game; deterministic and replayable |
| [`@threert/voxel`](packages/voxel) | For the path tracer, destructible voxel levels: explosions, cuts, and pieces that break off as rigid bodies |

```bash
npm install three@0.188 @threert/three
```

## The path tracer

ThreeRT began with a renderer of its own, [`renderer/`](renderer): every light and every bounce traced, for scenes written with `@threert/scene` and run by an embedded QuickJS. `PathTracedRenderer` from `@threert/three/path` gives it a three.js scene ([`path/`](path)). It is kept, tested daily and seldom changed. Use it for reference pictures and for the scenes below; for a game or an app, use [`HybridRenderer`](#hybrid-ray-tracing).

How it compares with three.js at its strongest, in frame rate and image quality: [`docs/COMPARE.md`](docs/COMPARE.md).

```bash
node tools/build.ts --renderer path                # a three.js studio, path traced (macOS and Linux)
path/target/release/threert-path-sample --window
```

It is Rust and [wgpu](https://wgpu.rs): hardware ray queries where the GPU has them (Metal, Vulkan), a software BVH where it does not. You need Rust, Node 24 and [Bun](https://bun.sh).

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
| [`packages/`](packages) | `@threert/three` with the hybrid renderer, `@threert/sculpt`, and the path tracer's `@threert/scene`, `@threert/gameplay` and `@threert/voxel` |
| [`webgpu/`](webgpu) | The `hybrid` and `webgpu` hosts: `navigator.gpu` over wgpu, the sample, the headless `webgpu-shot`, and the Wayland wallpaper host |
| [`runtime/`](runtime) | The native runtime: the JavaScriptCore guest, web-platform globals (timers, messages, fetch, WebSocket, storage, Canvas 2D, [Web Audio](docs/WEB-AUDIO.md)), and the PocketJS host |
| [`android/`](android/README.md) | Android host, PocketJS library, package builder, game adapters and performance collector |
| [`raster/`](raster/README.md) | Native raster renderer, three.js scene adapter and TSL mobile shading |
| [`renderer/`](renderer), [`path/`](path) | The path tracer: Rust + wgpu, live viewport, denoiser, post, and an embedded QuickJS that runs scene code (`threert-render`); `voxel-core` and `physics-core` (Rapier) also build for wasm32 |
| [`scenes/`](scenes), [`games/`](games) | The reference catalog (Cornell box, material grid, Bistro, Zero-Day, …) and the playable content |
| [`tests/`](tests) | The render test suite (analytic and temporal checks) and the three.js compatibility set |
| [`tools/`](tools) | Bundling, benches and gates, the three.js comparison, the Tokyo pipeline |
| [`compare/`](compare) | Hello-world scenes side by side in three.js and ThreeRT |
| [`ue5/`](ue5) | UE5 reference captures (Lumen and the Path Tracer): the ground truth the renderer is measured against |
| [`site/`](site) | [threert.dev](https://threert.dev): the landing page, the blog, Download and Docs |

## Documentation

- [Getting started](https://threert.dev/docs/): the client, a first scene, the dev loop, packages
- [Blog](https://threert.dev/blog/): engineering notes; the first is [three.js on a Sony PS3](https://threert.dev/blog/ps3/)
- [`webgpu/HYBRID.md`](webgpu/HYBRID.md): ray-traced lighting for three.js `WebGPURenderer`, and its [status and reason values](docs/HYBRID-REFERENCE.md)
- [`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md): what each way of running keeps of three.js: the `hybrid`, `webgpu` and `path` renderers, native scene-graph renderers, crate layout and size-gate rules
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
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): the layers of the path tracer, its conventions and its surface BSDF
- [Scene authoring skill](.claude/skills/threert-scene-authoring/SKILL.md): photo-referenced scenes with a coding agent
- [Standalone examples](https://github.com/threert/examples): independent native macOS apps built directly from source (see also [Desktop apps](https://threert.dev/docs/desktop/))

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
