# Native raster renderer

The [Android host](../android/README.md) keeps the three.js scene API and uses one native Vulkan renderer. The r188 frontend still plans render passes and compiles TSL. See [rendering methods](../docs/RENDERING-METHODS.md#android-native-rasterization) for the division of work.

- [Scene projection](js/project.ts) transfers changed slots to the [retained world](src/world.rs) for visibility and ordering.
- [Draw recording](js/programs.ts) feeds the [native command encoder](../webgpu/src/raster.rs). Compatible opaque meshes can use the [mobile forward program](src/forward.rs) in the same pass as custom materials.
- [Material generation](js/materials.mjs) builds the checked-in [WGSL functions](src/materials.wgsl) from TSL. Run `node raster/js/materials.mjs --check` from the repository root to verify them.

The mobile quality preset trades fidelity for frame time. Record the preset, actual resolution and frame target with any benchmark.
