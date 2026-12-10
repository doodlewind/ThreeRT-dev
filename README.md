<p align="center">
  <a href="https://threert.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="site/brand/mark.svg">
      <img src="site/brand/mark-light.svg" width="84" alt="ThreeRT">
    </picture>
  </a>
</p>

<h1 align="center">ThreeRT</h1>

<p align="center"><b>three.js, down to the metal.</b></p>

<p align="center">ThreeRT is a native runtime for three.js: no browser between your scene and the GPU.</p>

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
  <a href="https://threert.app">Apps</a> ·
  <a href="https://threert.dev/download/">Download</a> ·
  <a href="https://threert.dev/docs/">Docs</a> ·
  <a href="https://discord.gg/n7vsVmAKCK">Discord</a> ·
  <a href="https://x.com/ThreeRT3D">X</a>
</p>

<p align="center">
  <a href="https://threert.dev"><img src="docs/images/hero.webp" width="100%" alt="three.js, down to the metal: 45 times smaller than Electron, on a Sony PS3, ray-traced at 60 fps"></a>
</p>

## Down to the metal

Take the browser out from under three.js, and three things open up.

- **45× smaller.** `webgpu` (macOS and Linux) runs three.js r187 and its own `WebGPURenderer`, unchanged, on a native `navigator.gpu` over wgpu, with the same pixels as Chrome. A desktop app is 9.9 MB installed where its Electron build is 445 MB; a three.js wallpaper on Wayland uses 15.6 % CPU where Chromium uses 39.9 %, and none while a window covers it.
- **On a Sony PS3.** On hardware with no WebGPU and no JIT, three.js r187's scene graph runs on QuickJS and a native renderer draws it on the RSX at 1920 × 1080, with a PocketJS interface in the same frame. Experimental, 16 to 30 fps: [three.js on a Sony PS3](https://threert.dev/blog/ps3/).
- **Ray-traced, 60 fps.** On GPUs with ray-tracing hardware, `path` traces every light in a three.js-style scene: shadows, bounce light, reflections and glowing surfaces, nothing baked, at 60 fps in production scenes.

**Three + RT:** Three, for the API you already know; RT, for ray tracing, real time, and the runtime under both.

## Renderers: what each keeps of three.js

Each way of running a three.js project keeps part of three.js and replaces the rest. In this repository, two desktop renderers are selected at build time (`node tools/build.ts --renderer path` or `--renderer webgpu`). They share the native runtime (`runtime/`) with one-way dependencies (`threert-path → threert-runtime ← threert-webgpu`), enforced by CI (`node tools/check-webgpu-gate.ts`) so a `webgpu` build links no ray-tracing code at all. A third tier, [`console/`](console/README.md), shares a native scene-graph renderer across PlayStation 3, PlayStation Vita, and Nintendo 3DS on PocketJS.

| | `path` | `webgpu` ([`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md)) | `console` ([`console/README.md`](console/README.md)) |
|---|---|---|---|
| **Keeps of three.js** | Vanilla `three.js` scene graph + loaders/addons via [`@threert/three`](packages/three) (`ThreeRTRenderer`), or `@threert/scene` | three.js and its `WebGPURenderer`, unchanged, + TSL node materials | The scene graph: objects, geometry, materials, lights |
| **Replaces** | three.js's raster renderer, with a hardware path tracer | The browser, with the native runtime | three.js's renderer, with a native one |
| **Renderer** | `@threert/three` (`ThreeRTRenderer`) on JavaScriptCore (`path/`) + Rust/wgpu compute path tracer (hardware ray queries, OIDN, DLSS / MetalFX) | three.js r187 `WebGPURenderer` over native `navigator.gpu` (wgpu) | Shared TypeScript scene-graph bridge (`ConsoleRenderer`) over native PS3 RSX (`__rsx3d` + 6×SPU), PS Vita GXM (`__gxm3d`), and Nintendo 3DS PICA200 (`__pica3d`, 6-stage TEV + LUT lighting); three.js r187 on QuickJS (no JIT) |
| **GPU** | Ray-tracing hardware (Apple M-series, RTX, RDNA2+) | Any GPU wgpu supports (Metal, Vulkan, D3D12) | PS3 RSX (1920 × 1080), PS Vita GXM (960 × 544), Old 3DS PICA200 (400 × 240 stereo + 320 × 240 touch) |
| **UI** | The game HUD | PocketJS over the 3D frame | PocketJS in the same frame |
| **Footprint** | Full ThreeRT clients | Proven at **9.9 MB installed / 4.5 MB download** (vs 445 / 170 MB Electron); also a Wayland wallpaper host (`webgpu/wallpaper`) | 16–30 fps (PS3), 14–42 fps (Vita), 15–29 fps (2011 Old 3DS) across shared showcase demos in [`console/`](console/README.md); built with console SDK toolchains, not `tools/build.ts` |

### A native renderer for the scene graph

three.js's `WebGPURenderer` needs WebGPU, and it does its per-frame work in JavaScript, which runs several times slower without a JIT. Consoles such as the PlayStation 3, PlayStation Vita, and Nintendo 3DS have neither WebGPU nor a JIT. There the scene code still imports `three` and builds a three.js scene graph; once a frame, `ConsoleRenderer` (`console/js/`) walks the graph, packs each object's transform and material into typed arrays, and hands them to native code that draws on RSX, GXM, or PICA200. three.js's own renderer never runs, so what lives in it does not carry over: shadows, `ShaderMaterial` and TSL, three.js's post-processing. This sits between `webgpu`, which keeps all of three.js, and a [port](docs/PORTS.md), which keeps only a game's rules. [`console/README.md`](console/README.md) and [`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md) have what it draws and what it costs.

## Ray-traced: against three.js at full power

On GPUs with ray-tracing hardware: the same scene file, run by both engines on the same Mac. three.js gets everything it has: shadow maps, image-based lighting and, on WebGPU, its own SSGI, SSR and TRAA.

| three.js r187 | ThreeRT |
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

The showcase ([`path/sample/scene.ts`](path/sample/scene.ts)) imports unmodified `three`, `GLTFLoader`, `OrbitControls`, and `RoomEnvironment`, and renders through `ThreeRTRenderer` ([`packages/three`](packages/three)).

### Run three.js natively (`webgpu`, macOS and Linux)

```bash
npm install
node tools/build.ts --renderer webgpu      # the runtime and the webgpu renderer; no path-tracer code is linked
node tools/check-webgpu-gate.ts --render   # dependency isolation, JS layering, binary size, a headless render
```

The sample is plain three.js and TSL ([`webgpu/sample/scene.ts`](webgpu/sample/scene.ts)); the Omarchy wallpaper host is [`webgpu/wallpaper`](webgpu/wallpaper). How it is built and measured: [`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md).

### three.js on a Sony PS3

The PS3 runtime and its three.js renderer are built in [PocketJS](https://github.com/pocket-nexus/pocketjs/tree/main/programs/ps3), with PSL1GHT, for a console with custom firmware. How it works and what it measured: [three.js on a Sony PS3](https://threert.dev/blog/ps3/).

### Play and make games (`path`)

1. **[Download ThreeRT](https://threert.dev/download/)** for macOS (14 or later, Apple silicon), iPhone and iPad (iOS 17 or later), Steam Deck or Android. The client fetches a game's code and traces it on the device's own GPU.
2. Open an example from the app's library or from [threert.app](https://threert.app), where ThreeRT apps and games are published.
3. Write your own with the `threert` command line that ships inside the Mac app:

```bash
threert create my-game
cd my-game
threert dev        # bundles on save, serves every client on your network, prints a QR code for your phone
```

The same address in any browser shows the game as three.js. The full walk-through is at [threert.dev/docs](https://threert.dev/docs/).

### Build your own app on the engine

To put ThreeRT inside a native app of your own, start from the **[native app templates](https://github.com/threert/native-app-template)**: one repository with an app per platform in its own UI framework, macOS (SwiftUI) first. It is the recommended way to embed the engine, and it is set up for building with a coding agent:

- a SwiftUI app whose window is a live path-traced view (the engine's `LiveCore` on a `CAMetalLayer`, behind a small C ABI), with a sample scene that uses physics, glass, metal and moving lights;
- the Claude Code or Codex already on the machine, in a side panel over the [Agent Client Protocol](https://agentclientprotocol.com): ask for a change and the agent edits the scene's TypeScript, which the view hot-reloads within a second;
- a code viewer with syntax highlighting that follows the agent's edits, a console, and a `scene check` / `scene shot` command line the agent uses to verify its own work.

```bash
git clone --recursive https://github.com/threert/native-app-template my-app
cd my-app && bun tools/macos.ts --run
```

### Packages

| Package | What |
|---|---|
| [`@threert/three`](packages/three) | Native hardware path-tracing renderer layer (`ThreeRTRenderer`) for unmodified vanilla `three.js` scenes, loaders, `SkinnedMesh`, `InstancedMesh`, and IBL |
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
| [`runtime/`](runtime) | The native runtime: the JavaScriptCore guest, web-platform globals (timers, fetch, WebSocket, storage, Canvas 2D, [Web Audio](docs/WEB-AUDIO.md)), and the PocketJS host |
| [`webgpu/`](webgpu) | The `webgpu` renderer: `navigator.gpu` over wgpu, the sample, the headless `webgpu-shot`, and the Wayland wallpaper host |
| [`packages/`](packages) | `@threert/scene`, `@threert/gameplay`, `@threert/voxel` |
| [`scenes/`](scenes), [`games/`](games) | The reference catalog (Cornell box, material grid, Bistro, Zero-Day, …) and the playable content |
| [`tests/`](tests) | The render test suite (analytic and temporal checks) and the three.js compatibility set |
| [`tools/`](tools) | Bundling, benches and gates, the three.js comparison, the Tokyo pipeline |
| [`compare/`](compare) | Hello-world scenes side by side in three.js and ThreeRT |
| [`ue5/`](ue5) | UE5 reference captures (Lumen and the Path Tracer): the ground truth the renderer is measured against |
| [`site/`](site) | [threert.dev](https://threert.dev): the landing page, the blog, Download and Docs (the apps themselves are on [threert.app](https://threert.app)) |

## Documentation

- [Getting started](https://threert.dev/docs/): the client, a first scene, the dev loop, packages
- [Blog](https://threert.dev/blog/): engineering notes; the first is [three.js on a Sony PS3](https://threert.dev/blog/ps3/)
- [`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md): what each way of running keeps of three.js: the `path` and `webgpu` renderers, native scene-graph renderers, crate layout and size-gate rules
- [`docs/RUNTIME.md`](docs/RUNTIME.md): how scene code runs in the engine: setup, handlers, world handlers, frame scripts, physics
- [`docs/MATERIAL_FUNCTIONS.md`](docs/MATERIAL_FUNCTIONS.md): a WGSL body on a material, run by the path tracer at every hit
- [`docs/VOXEL.md`](docs/VOXEL.md): the voxel engine, measured on a destructible level
- [`docs/PORTS.md`](docs/PORTS.md): a game written once for ThreeRT, and ports of it to devices the engine does not run on
- [`docs/COMPARE.md`](docs/COMPARE.md): three.js at its strongest against ThreeRT, in frame rate and image quality
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/REPORT.md`](docs/REPORT.md): the serverless gameplay and rendering runtime the engine was built for
- [`docs/ROADMAP.md`](docs/ROADMAP.md): the goal, the plan, and what each step measured
- [Scene authoring skill](.claude/skills/threert-scene-authoring/SKILL.md): photo-referenced scenes with a coding agent
- [Native app templates](https://github.com/threert/native-app-template): the engine embedded in a native app (macOS/SwiftUI first), with a local coding agent that edits the scene live; start here to build an app on ThreeRT

## Contributing

Issues and pull requests are welcome. [`docs/WORKFLOW.md`](docs/WORKFLOW.md) covers how work lands: one PR per item, the merge gate by tier, and CI. PRs are squash-merged.

The project started inside another repository and was extracted on 2026-11-10; PR numbers #1 to #139 in the docs, and the `cloud/` and `render-node/` directories some of them mention, refer to that one.

## Licence and credits

ThreeRT is under the [MIT licence](LICENSE). The clients for macOS and iOS are free to use and closed source.

The assets are not in the repository; `bun scripts/setup.ts` fetches them. Third-party content keeps its own terms, listed in [`docs/ASSETS.md`](docs/ASSETS.md):

- **Amazon Lumberyard Bistro**: Amazon Lumberyard (2017). **Zero-Day**: Mike Winkelmann (Beeple) and Kate Anderson (2019). Both from NVIDIA's Open Research Content Archive (ORCA), CC BY 4.0, converted from FBX to glTF.
- **Tokyo**: the 3D city model is Project PLATEAU (MLIT Japan); elevation and aerial photos are GSI; roads and places are © OpenStreetMap contributors (ODbL). The compiler in `tools/city` is from [jeantimex/tokyo](https://github.com/jeantimex/tokyo) (MIT).
- Poly Haven and Quaternius assets are CC0; the glTF sample models are Khronos'.

three.js is an independent open-source project; ThreeRT is not affiliated with it.

<p align="center"><sub>A research project from <a href="https://meshy.ai/">MeshyAI</a></sub></p>
