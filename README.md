<p align="center">
  <a href="https://threert.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="site/brand/mark.svg">
      <img src="site/brand/mark-light.svg" width="84" alt="ThreeRT">
    </picture>
  </a>
</p>

<h1 align="center">ThreeRT</h1>

<p align="center"><b>The native runtime for three.js — hardware path tracing at 60 fps, or a clean WebGPU app.</b></p>

<p align="center">
  One engine, two renderers: <b><code>path</code></b> traces every light on ray-tracing hardware at 60 fps,<br>
  and <b><code>webgpu</code></b> (macOS &amp; Linux, <a href="docs/RENDERING-METHODS.md">architecture</a>) runs standard three.js natively with zero path-tracer code.
</p>

<p align="center">
  <a href="https://github.com/meshy-dev/ThreeRT/actions/workflows/ci.yml"><img src="https://github.com/meshy-dev/ThreeRT/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@threert/scene"><img src="https://img.shields.io/npm/v/@threert/scene?label=%40threert%2Fscene&color=f97316" alt="@threert/scene on npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT licence"></a>
  <a href="https://threert.dev/download/"><img src="https://img.shields.io/badge/clients-macOS%20%C2%B7%20iOS-lightgrey" alt="Clients for macOS and iOS"></a>
  <a href="https://discord.gg/n7vsVmAKCK"><img src="https://img.shields.io/badge/chat-Discord-5865F2" alt="Discord"></a>
</p>

<p align="center">
  <a href="https://threert.dev"><b>Website</b></a> ·
  <a href="https://threert.app">Apps</a> ·
  <a href="https://threert.dev/download/">Download</a> ·
  <a href="https://threert.dev/docs/">Docs</a> ·
  <a href="https://discord.gg/n7vsVmAKCK">Discord</a> ·
  <a href="https://x.com/ThreeRT3D">X</a>
</p>

<p align="center">
  <a href="https://threert.dev"><img src="docs/images/reel.webp" width="100%" alt="Twelve scenes path-traced live by ThreeRT: Bistro at night with a crowd, OpenStrike, Tokyo at dusk, Beeple's Zero-Day, a voxel city demolished, glowing balls down a staircase, a wrecking ball through a tower of glowing bricks, 400 lanterns, and product and interior scenes"></a>
  <br>
  <sub>ThreeRT, live on an Apple M3 Max: this repository's demos and OpenStrike, a shooter built on the engine, on its own map.</sub>
</p>

## Three + RT

**Three**, for the API you already know. **RT**, for the three things it adds:

- **Ray tracing.** Every light is traced: shadows, bounce light, reflections, and glowing surfaces that light the room. No shadow maps, no light probes, no lightmaps, no baking.
- **Real time.** 60 fps in production scenes with the camera moving: Amazon Lumberyard Bistro and Beeple's Zero-Day, on a laptop. Not a still that converges once you stop.
- **Runtime.** A native runtime for three.js, not only a renderer. Scene code and game logic run inside the engine: choose the `path` renderer for hardware ray tracing, the `webgpu` renderer (`node tools/build.ts --renderer webgpu`) for a clean native app with zero ray-tracing overhead, or run as plain three.js in any browser.

## Renderers: `path`, `webgpu`, and `console`

ThreeRT stays one engine and one runtime across three heterogeneous rendering tiers sharing three.js scene semantics: desktop builds select `path` or `webgpu` (`node tools/build.ts --renderer path|webgpu`) over a shared runtime (`threert-path → threert-runtime ← threert-webgpu`, enforced by `node tools/check-webgpu-gate.ts`); a third tier, [`console/`](console/README.md), shares a native scene-graph renderer across **PlayStation 3** (RSX NV40 + 6×SPU), **PlayStation Vita** (SGX543MP4+ GXM + 3×Cortex-A9), and **Nintendo 3DS** (Old 3DS 268 MHz ARM11 + DMP PICA200 fixed-function TEV + stereoscopic 3D) on PocketJS.

| | `path` | `webgpu` ([`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md)) | `console` ([`console/README.md`](console/README.md)) |
|---|---|---|---|
| **Renderer** | Rust + wgpu compute path tracer (hardware ray queries, OIDN, DLSS / MetalFX) | Standard three.js `WebGPURenderer` over native `navigator.gpu` (wgpu) | Shared native scene-graph bridge (`__rsx3d` / `__gxm3d` / `__pica3d`): PS3 RSX, PS Vita GXM, Nintendo 3DS PICA200 (no fragment shaders: 6-stage TEV + LUT lighting) |
| **Scene API** | `@threert/scene` (physical lighting units) | Plain `three.js` + TSL node materials (+ PocketJS UI) | Vanilla `three@0.187.0` scene graph on QuickJS (+ PocketJS UI in the same frame) |
| **GPU** | Ray-tracing hardware (Apple M-series, RTX, RDNA2+) | Any GPU wgpu supports (Metal, Vulkan, D3D12) | PS3 RSX (1080p), PS Vita GXM (960×544), Old 3DS PICA200 (400×240 stereo + 320×240 touch) |
| **Footprint** | Full ThreeRT clients | Proven at **9.9 MB installed / 4.5 MB download** (vs 445 / 170 MB Electron) | 16–30 fps (PS3), 14–42 fps (Vita), **15–29 fps on 2011 Old 3DS** across 5 shared demos |

## Hello world looks right

Write a scene at tutorial size and leave every setting at its default.

```ts
import { Scene, PerspectiveCamera, Mesh, BoxGeometry, MeshStandardMaterial, DirectionalLight, SkyAtmosphere } from "@threert/scene";

export default function build() {
  const scene = new Scene();
  const sun = new DirectionalLight(0xffffff, 90000).setSunAngles(28, 100); // lux
  scene.add(sun);
  scene.environment = new SkyAtmosphere({ sun });

  const plaster = new MeshStandardMaterial({ color: 0xd9d4cc, roughness: 0.92 });
  const wall = new Mesh(new BoxGeometry(6.6, 3, 0.3), plaster);
  wall.position.set(0, 1.5, -3.15);
  scene.add(wall);
  // ... the rest of the room: a floor, a window, a sofa, a lamp

  const camera = new PerspectiveCamera(58, 16 / 9, 0.05, 200);
  camera.position.set(-2.3, 1.45, 2.4);
  camera.lookAt(1.0, 0.9, -1.2);
  scene.add(camera);
  return { scene, camera };
}
```

| three.js, as written | ThreeRT, all defaults |
|---|---|
| ![A room in three.js: flat walls, no sunlight on the floor](site/media/hello/sun-room-three.webp) | ![The same room in ThreeRT: sunlight through the window, bounce light on the walls](site/media/hello/sun-room-rt.webp) |

The sun through the window, the sky, the bounce light off the floor and the lamp's glow come from tracing the scene. Light is in physical units: the sun is 90,000 lux, and an emissive surface is a light source. The whole file is [`scenes/sun-room.ts`](scenes/sun-room.ts).

## Against three.js at full power

The same scene file, run by both engines on the same Mac. three.js gets everything it has: shadow maps, image-based lighting and, on WebGPU, its own SSGI, SSR and TRAA.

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

### Play and make games

1. **[Download ThreeRT](https://threert.dev/download/)** for macOS (14 or later, Apple silicon) or iPhone and iPad (iOS 17 or later). The client fetches a game's code and traces it on the device's own GPU.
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
`--reconstruction` (`builtin`, `auto`, an upscaler: `fsr`, `metalfx`, `dlss`; a joint denoiser: `metalfx-denoised`,
`dlss-rr`; or a list in order of preference) and `--latency`. FSR 1 also runs on WebGPU; DLSS requires an opt-in NVIDIA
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
| [`packages/`](packages) | `@threert/scene`, `@threert/gameplay`, `@threert/voxel` |
| [`scenes/`](scenes), [`games/`](games) | The reference catalog (Cornell box, material grid, Bistro, Zero-Day, …) and the playable content |
| [`tests/`](tests) | The render test suite (analytic and temporal checks) and the three.js compatibility set |
| [`tools/`](tools) | Bundling, benches and gates, the three.js comparison, the Tokyo pipeline |
| [`compare/`](compare) | Hello-world scenes side by side in three.js and ThreeRT |
| [`ue5/`](ue5) | UE5 reference captures (Lumen and the Path Tracer): the ground truth the renderer is measured against |
| [`site/`](site) | [threert.dev](https://threert.dev): the landing page, Download and Docs (the apps themselves are on [threert.app](https://threert.app)) |

## Documentation

- [Getting started](https://threert.dev/docs/): the client, a first scene, the dev loop, packages
- [`docs/RENDERING-METHODS.md`](docs/RENDERING-METHODS.md): one runtime, two renderers (`path` and `webgpu`), crate layout and size-gate rules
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
