# GPU services for ThreeRT

The native path tracer and the WebGPU host share three Rust crates and a small WGSL library. Each application owns its device lifetime, frame scheduler, queue submission and presentation. Choose a single adapter before creating resources. A mesh, texture, BLAS and command encoder used together must belong to that device.

| Layer | Owns | Consumers |
| --- | --- | --- |
| [threert-gpu](crates/core/src/lib.rs) | Adapter preference, explicit native feature opt-in, device and queue, granted capabilities, timestamp information, optional persisted pipeline cache | WebGPU, the path tracer and the native UI host |
| [threert-rt-scene](crates/rt-scene/src/lib.rs) | Triangle BLAS descriptors and handles, compaction, stable TLAS slots, instance masks, build and refit encoding | Path tracer mesh heaps and WebGPU vertex/index buffers |
| [threert-reconstruction](crates/reconstruction/src/lib.rs) | Provider initialization, per-view state, FSR 1, optional DLSS, Apple MetalFX and optional offline OIDN | Path tracer film buffers and the hybrid HDR view |
| [shaders](shaders) | Material function inputs and outputs, GGX and Fresnel functions, Owen-scrambled Sobol sampling, reflection geometry, FSR kernels | The path tracer WESL compiler and the hybrid shader generator |

The standard WebGPU host includes the first layer. `ray-query` adds the acceleration structures, hybrid reconstruction support and shader library. `dlss` and `oidn` opt into separate local SDK builds. The release size and dependency test for `--renderer webgpu` lives in [tools/check-webgpu-gate.ts](../tools/check-webgpu-gate.ts).

[Sequence functions](shaders/sequence.wgsl) are pure, including the 2D Sobol pair. Each caller chooses stream IDs and sample indices. The [virtual reflection helpers](shaders/reflection.wgsl) take world-space positions and a camera-to-surface direction. The live path tracer also uses the GGX weight and finite-hit direction for spatial reuse. The hybrid pass uses virtual reprojection with its own motion, normal, depth and identity checks.

The [radiance cache helpers](shaders/radiance.wgsl) share voxel quantization, normal bins, key and checksum generation, fixed-point packing and history weighting. The path tracer and the hybrid pass own separate tables, units, budgets and invalidation policies. Both compile the same source.

## Integrate a renderer

The [optional tsn example](examples/tsn) uses `threert-gpu` to draw a TypeScript simulation offscreen. Its standalone Rust host uploads all four cars in one uniform buffer write per frame.

1. Call `select_adapter` and `device_descriptor`. Request only the features the host can use. `GpuContext::request` can drop optional features on a failed request. `Context::request` wraps that path when reconstruction requires additional Vulkan extensions. Check the granted features after creation. Set `THREERT_HWRT=0` to force the software or raster fallback chosen by each host.
2. Keep the host's resource storage and update policy. Pass borrowed `TriangleBuffers` for either a pooled allocation with offsets or a separate draw buffer. Choose a usage policy. Once compacted, a mesh needs `prepare_edit` and replacement of all references before the next build.
3. Give each instance a stable slot. Keep its shader hit record within 24 bits. `grow` preserves occupied slots and reports whether bind groups need rebuilding. `update` returns false for unchanged transforms and masks. Encode new BLASes with the first TLAS that uses them. Use `encode` for full builds or `encode_with_modes` to mix full builds and in-place updates. Sparse CPU writes and GPU update mode are independent. See the [vendor patch and test contract](../renderer/third_party/wgpu-core/PATCH.md#in-place-acceleration-structure-updates).

   For a mesh with finite positions and a fixed triangle list, `UpdatePolicy::for_device` selects the deformation policy. Pass the previous and current position and index revisions to `TriangleMesh::plan`. A different descriptor, a new resource, different indices or a change in active primitives requires a full build. Track descriptor identity and primitive activity at the call site. `RayScene::top_mode` takes the stability of the complete set of instance slots. The WebGPU host opts into TLAS refits with `THREERT_RT_UPDATE=all` on Vulkan. The path tracer keeps full TLAS builds.

4. Keep material conversion in the producer. The [path tracer](../renderer/src/gpu/compiler.rs) imports the shared WGSL during pipeline compilation. [WebGPU](../webgpu/src/ray.rs) gives the same text to the three.js generator. Light selection, material records, custom nodes and texture binding depend on the view. A shared BRDF function alone does not guarantee identical pixels.
5. Keep one reconstruction view per independent history. Use the provider's negotiated input dimensions. Pass linear HDR before display transforms, unjittered current-to-previous pixel motion and a reset on cuts or resizes. The [hybrid adapter](crates/reconstruction/src/hybrid.rs) packs the WebGPU depth and guide textures. Submit any returned native command buffer immediately after its producer encoder. Keep a valid HDR image for fallback. Offline OIDN can block for readback.
6. Release dependent views and scene handles with the host. Hosts choose when to save the optional cache. `THREERT_PIPELINE_CACHE` selects its directory in the WebGPU host. It is safe to start with no cache.

## Adapter selection

Desktop hosts honor `WGPU_ADAPTER_NAME` before choosing a GPU automatically. Names match case-insensitively by substring. An exact match wins, followed by a backend with the requested ray queries. If no name matches, initialization reports the available adapters. This lets an application stay on the selected integrated device even when a discrete GPU supports hardware tracing. Use `WGPU_BACKEND` to restrict the desktop backend, for example `vulkan` or `dx12`. The native WebGPU host limits this choice to its supported primary backends.

On Windows, `WGPU_VULKAN_SWAPCHAIN_KIND` selects the wgpu Vulkan presentation path (`native`, `dxgi-hwnd`, or `dxgi-visual`). The last two require interop support on the selected adapter. Rendering still uses Vulkan. The host and optional NGX instance honor the same setting. Leave the variable unset for wgpu's default.

## PocketJS boundary

These crates take wgpu resources. They have no dependency on PocketJS, three.js, JavaScriptCore, the native WebGPU host or the path tracer. The Windows application uses [threert-jsc](../runtime/crates/jsc/src/lib.rs), which re-exports the bindings of `pocket-guest-jsc`. That dependency also brings in `pocket-runtime` and `pocket-render` at build time. The Android UI compositor uses the [PocketJS DrawList adapter](../runtime/third_party/pocket-wgpu-render/PATCH.md) with the host's existing wgpu device and queue. Both parties must use the same Rust types. The UI adapter has no role in the tracing algorithm.

## Version and verification

The workspaces pin the same wgpu 31.0.1 source through their lockfiles and `[patch.crates-io]`. The maintained wgpu, wgpu-core and wgpu-hal patches remain under `renderer/third_party` so existing workspaces and downstream builds resolve identical packages. Run these commands from the repository root.

```sh
node --test tools/gpu/test/dependencies.test.ts
cargo test --locked --manifest-path gpu/Cargo.toml --workspace --features threert-reconstruction/hybrid
cargo tree --locked --manifest-path gpu/Cargo.toml
cargo tree --locked --manifest-path webgpu/Cargo.toml -p threert-webgpu-sample --features hybrid -i pocket-render
```

The scene smoke test exercises real hardware when ray queries are available. For required hardware coverage, run [the native pixel and window checks](../webgpu/HYBRID.md#capture-and-verify) with `--require-rt`. The scene test can skip on a machine with no suitable adapter.
