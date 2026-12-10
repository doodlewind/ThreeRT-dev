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
`node tools/check-webgpu-gate.ts` (`<= 4.50 MiB` native sample binary on macOS; ~9.9 MB total
installed desktop app).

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

### App manifest (`ThreeRTManifest`)

The same `RendererPreference` shape is used by `ThreeRTManifest` (`schemaVersion: 1`) so build-time
bundlers and future on-demand hosts can inspect an app's preference before booting the guest.
