# Capabilities, Renderer Negotiation & Pluggable Extensions

> Status: active. Implementation lives in `runtime/js/core/capabilities.ts`, wired into
> `runtime/js/index.ts`, `webgpu/js/index.ts`, and `path/js/index.ts`, and verified by
> `tools/runtime/test/capabilities.test.ts`, `node tools/check-webgpu-gate.ts`, and
> `node tools/check-path-three.ts`.

ThreeRT spans five heterogeneous backends across two decades of hardware — hardware path tracing
(`path`), native WebGPU rasterization (`webgpu`), PlayStation 3 (`rsx`), PlayStation Vita (`gxm`),
and Nintendo 3DS (`pica`) — without forcing apps into platform `#ifdef`s or turning core renderers
into game-specific monoliths.

## Hard invariant: the ~10 MB desktop runtime never links path tracing

The `--renderer webgpu` desktop runtime has a hard binary-size budget enforced by
`node tools/check-webgpu-gate.ts` (`<= 7 MiB` native sample binary on macOS, `<= 12 MiB` on Linux, where it brings
its own image decoders).

- **No multi-renderer bloat:** `webgpu/` links **zero** path-tracer, denoiser, upscaler, voxel, or
  physics crates.
- **Schema-complete without bundling:** `runtime/js/core/capabilities.ts` defines the unified schema
  across all backends (`path`, `webgpu`, `rsx`, `gxm`, `pica`). A lean `--renderer webgpu` runtime
  only installs `webgpu` (`installed: true`); unbundled backends can be represented purely as
  metadata (`installed: false, bundleId: "threert-path"`) for future on-demand bundle hosts without
  linking a single byte of path-tracer code today.

## Two orthogonal plugin axes

1. **Axis A — `RendererPlugin` (how the frame is rendered):**
   - `path` (`paradigm: "path-tracing"`, `priority: 100`): hardware ray queries, physical GI, OIDN, MetalFX / DLSS.
   - `webgpu` (`paradigm: "raster"`, `priority: 80`): standard `THREE.WebGPURenderer` + TSL node materials, NPR / toon, custom post-FX.
   - `rsx` (`paradigm: "raster"`, `priority: 50`): PS3 RSX NV40 + 6× Cell SPU (FP16 HDR, Bayer LOD cross-fade, async SPU MLAA, VRAM slab streaming).
     Its host for compiled apps (`console/ps3/native`) also traces mirrors, reflections and ambient
     light on the SPUs. That is not something an app selects or detects: the same scene and shaders get
     traced or drawn pictures, whichever the renderer can make (`console/README.md`, *Ray tracing on the SPUs*).
   - `gxm` (`paradigm: "raster"`, `priority: 40`): PS Vita SGX543MP4+ + 3× Cortex-A9.
   - `pica` (`paradigm: "raster"`, `priority: 30`): Old 3DS PICA200 fixed-function TEV + stereoscopic 3D.

2. **Axis B — `ComputeKernelPlugin` & `RenderExtension` (how app hotspots opt into native silicon):**
   - Core renderers **never** embed domain concepts (such as traffic cars, road graphs, or
     game-specific heightfields).
   - Data-parallel hotspots (traffic AI, cloth, marching cubes, particles) register through
     `ThreeRT.compute.register({ id, backend, priority, run })` and execute via
     `ThreeRT.compute.dispatch(id, job, jsFallback)` — using PS3's 6 SPUs or WebGPU Compute when
     available and seamlessly falling back to plain JavaScript everywhere else.
   - Renderer-specific passes (custom streaming sources, heightfield shadows, offline platform
     shader variants, custom post-FX) register through `ThreeRT.extensions.register({ id, slot,
     targetRenderers, hooks })`.

## Capability discovery & app-driven selection

Apps declare **rendering intent**, not platform conditionals:

```ts
// 1. Default ("auto"): highest-priority installed renderer on this device.
//    - Full RT host (macOS M3+ with path installed) -> "path"
//    - Lean ~10 MB `--renderer webgpu` desktop build -> "webgpu"
//    - PS3 -> "rsx" | Vita -> "gxm" | 3DS -> "pica"
const autoChoice = ThreeRT.resolveRenderer();

// 2. NPR / toon / custom post-FX app: explicitly request rasterization even on RT-capable Macs.
const nprChoice = ThreeRT.resolveRenderer({
  paradigm: "raster",
  prefer: ["webgpu", "rsx", "gxm", "pica"],
});

// 3. Photoreal app that prefers path tracing when installed, with clean raster fallback.
const photoChoice = ThreeRT.resolveRenderer({
  prefer: ["path", "webgpu", "rsx"],
});

// 4. Strict requirement (throws structured error naming any unbundled candidate if unavailable).
const stereoChoice = ThreeRT.resolveRenderer({
  requiredFeatures: ["stereo-3d"],
  fallback: "throw",
});
```

`ThreeRT.capabilities.audio` lists what the host's Web Audio can do: `output`, `graph`, `spatial`, `convolution`,
`analyser`, `decode` and `media`, which is `<audio>` ([WEB-AUDIO.md](WEB-AUDIO.md)). It is empty on a host without sound.

`ThreeRT.capabilities.storage` says what becomes of a page's `localStorage`: `local` (it has one) and `persistent` (what
it keeps is there on the next visit). Without `persistent` a game runs all the same, and should say that progress is
not saved. `indexedDB` is not among them: test for it as in a browser.

`ThreeRT.capabilities.network` says what a page can reach of the network: `fetch` and `websocket`. A desktop game has both,
and so has a game that is a phone's app of its own ([cli/README.md](../cli/README.md#network)). The list is empty in the
library's clients, which answer `fetch` by rules of their own.

`ThreeRT.capabilities.streaming` says how parts of a game's own files can reach the GPU beside `fetch`. With `direct`,
the host reads byte ranges, unpacks them (meshopt) on threads of its own and puts them into buffers that the GPU copies
from; script only says where to. The desktop client has it for files on a drive. It reads with ordinary file access: it
is not Microsoft's DirectStorage, and the GPU does not unpack. In a browser the list is empty. A page seldom asks:
`openFile` of `@threert/three/streaming` reads the same files either way, and `@threert/three/virtual` takes what it
returns, so one build runs on both. `Direct.off = true` before the first use has a host do as a browser does, which is
how to compare the two.

`ThreeRT.capabilities.memory` says what a page can know of its own weight. With `footprint`,
`ThreeRT.memory.footprint()` gives the bytes the page's process takes, as the system counts them. Without it, the
answer is null. With `gpu` too, the number has in it the textures and buffers that the GPU holds: on
macOS and iOS it is the number of Activity Monitor, and the one that iOS holds against an app's limit. On Windows,
Linux and Android the number is the process's private memory alone, so a page cannot compare it with a Mac's. The call
asks the system each time: a few times a second is enough for a gauge.

With `available`, `ThreeRT.memory.available()` gives the bytes of main memory the page can still take before the system
swaps, or ends the app: on iOS what the app's limit leaves it, elsewhere the memory that is free or only keeps files.
With `available-gpu`, `ThreeRT.memory.availableGpu()` gives the bytes of textures and buffers the GPU can still take
before it has to move something out. On a machine whose GPU has no memory of its own the two are of one memory: what goes
to one is gone from the other. Both are facts of the moment, since other programs take and give back too. Ask before
making what is large, leave some for the rest of the page, and have a smaller version for the answer that is too small:

```ts
const left = ThreeRT.memory.availableGpu();
const size = left === null || left < 6 * 2 ** 30 ? 1024 : 2048;
```

`ThreeRT.memory.collect()` has the engine collect what the page has dropped. Loading leaves a lot of that behind, and the
engine would get to it some seconds into the game, in a frame that takes a tenth of a second. Call it once at the end of a
loading screen, where nobody sees that frame. It does nothing in a browser.

A host contract has the four as `memory.footprint`, `memory.footprint.gpu`, `memory.available` and `memory.available.gpu`
([HOSTS.md](HOSTS.md)). The last depends on the graphics driver on Windows.

A browser tells none of them. A page that begins with `start` of `@threert/three/start` has `budget` and `held` there
instead: `ThreeRT.memory.budget()` gives the bytes it may plan with in all, which is an estimate, and
`ThreeRT.memory.held()` those of its textures and buffers, which are counted
([HOSTS.md](HOSTS.md#a-page-that-fits-every-device)). The other three calls answer null.

### App and distribution manifests

Use `rendererRequirements` in a project's `threert.json` to pass a `RendererPreference`.
For example, `"rendererRequirements": { "requiredFeatures": ["meshlet", "hw-rt"] }`
requires both clustered drawing and hardware ray queries. The delivery service and the
local resolver share `matchRenderer`. One installed backend has to meet every requirement,
including when `fallback` is `"best"`.

The string `renderer` selects the project mode (`"webgpu"` or `"hybrid"`). For standalone
builds, an object in `renderer` is shorthand for `rendererRequirements`. Use only one
requirements object. Downloadable projects keep the mode and requirements separate in
`files.json`. A standalone build writes the requirements to `app.json` as `renderer`
and binds them to the game script with `entryDigest`.

The WebGPU hybrid host reports `hw-rt` when the native device exposes the ray-query path.
Library clients do the same for hybrid packages, unless the person turned ray tracing off.
The Meshlet check waits for meshoptimizer, submits culled geometry and reads back a test pixel.
Only a successful check adds `meshlet` to the active renderer. A fresh host starts without that result.
See [Game delivery](GAME-DELIVERY.md) for publisher order, probe lifetime and launch checks.
The clients show how a title's declaration matched on a device in its [compatibility report](DIAGNOSTICS.md).
