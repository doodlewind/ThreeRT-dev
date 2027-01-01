# wgpu-hal 31.0.1, patched for ThreeRT

This is `wgpu-hal 31.0.1` from crates.io (MIT OR Apache-2.0, licenses beside this file) with local changes.

Acceleration structure updates incorporate the Metal refit and DX12 flag changes from
[gfx-rs/wgpu PR 11078](https://github.com/gfx-rs/wgpu/pull/11078) at
`b7aab93a1e613505b0e18eb57cd4714fadd4e08e`, MIT OR Apache-2.0.
The Vulkan HAL already supports update commands. See [the port notes](../wgpu-core/PATCH.md#in-place-acceleration-structure-updates).

The presentation patch adds
**hardware display-compositor timed presentation (`Surface::supports_timed_present` and `Queue::present_after`)**, paired
with `third_party/wgpu-core` and `third_party/wgpu` through `[patch.crates-io]` in `renderer/Cargo.toml`.

## Why

2x frame generation (`LiveCore` `frame_gen`) produces two display frames per rendered frame: the interpolated midpoint
frame $F_{k-0.5}$ and the rendered frame $F_k$. Presenting both back-to-back with a plain `presentDrawable:` flips
$F_{k-0.5}$ for a single refresh or drops it immediately, whereas pacing the second present on a CPU sleep timer or
mid-trace submission split is subject to OS scheduler wake-up jitter and GPU workload variance.

Native display compositors provide exact hardware scanout pacing relative to the previous drawable's actual physical
presentation timestamp:

- **Metal** (`src/metal/mod.rs`, `src/metal/surface.rs`): `MTLCommandBuffer::presentDrawable:afterMinimumDuration:`
  (and `MTLDrawable::presentAfterMinimumDuration:` when `presentsWithTransaction` is enabled) defers target scanout
  calculation into WindowServer / CoreAnimation DisplaySync until the preceding drawable's physical `presentedTime` is
  known, holding it on screen for at least `min_duration` across both ProMotion VRR and fixed-refresh panels when
  `CAMetalLayer.maximumDrawableCount >= 3`.
- **Vulkan** (`src/vulkan/swapchain/mod.rs`, `src/vulkan/swapchain/native.rs`, `src/vulkan/instance.rs`,
  `src/vulkan/mod.rs`): when the device has `VK_GOOGLE_display_timing` (31 enables it wherever the adapter has it) on a
  swapchain with at least 3 images, drains `vkGetPastPresentationTimingGOOGLE` to anchor in the display engine's own
  clock domain and populates `VkPresentTimeGOOGLE::desiredPresentTime` for each queued present.
- **Other backends** (`src/lib.rs`, `src/dynamic/surface.rs`, `src/dynamic/queue.rs`): default `supports_timed_present`
  to `false` and forward `present_after` to `present`, allowing callers to fall back cleanly to queue/timer pacing.

`present_after` takes the damage rectangles `present` takes since 31, and passes them on.

## Pipelines a driver cannot build

`vkCreateGraphicsPipelines` and `vkCreateComputePipelines` map `VK_ERROR_UNKNOWN` to `PipelineError::Linkage`
(`src/vulkan/mod.rs` `map_pipeline_build_err`, used in `src/vulkan/device.rs`) instead of `DeviceError::Unexpected`,
which wgpu-core answers by losing the device. The Adreno 740 (AYN Thor, driver 0676.53) logs "Failed to link shaders"
and answers `VK_ERROR_UNKNOWN` for a three.js physical material with clearcoat and about 20 or more unrolled point
lights (EdinburghRT's avatar with ray tracing off). With the change, the page gets an internal error for that one
pipeline (`webgpu/src/js.rs` reports it as a validation error, the scope three.js watches) and everything else keeps
drawing. Other results of pipeline creation still map as upstream.

## The compacted size of a BLAS on Adreno

`vkCmdCopyQueryPoolResults` writes a zero for `VK_QUERY_TYPE_ACCELERATION_STRUCTURE_COMPACTED_SIZE_KHR` on the Adreno 740
(driver 0676.53), while `vkGetQueryPoolResults` has the right size. `Device::acceleration_structure_compact_size`
(`src/lib.rs`, `src/dynamic/device.rs`, `src/vulkan/device.rs`) asks for it on the host. wgpu-core calls it when the
buffer holds a zero. Backends without such a query answer `None`.

## One side of the triangles in a ray query

The ray flags that cull triangles facing away or facing the ray (`0x10`, `0x20`) work on Vulkan and DirectX 12. naga's
MSL writer passes over them. `cull_triangles` (`src/metal/device.rs`) adds `set_triangle_cull_mode` to the generated text,
after the last of the other parameters that naga sets from the flags. If a new version of naga writes that line in another
way, nothing is added, and `culling_rays_meet_the_chosen_side_of_an_instance` in `gpu/crates/rt-scene/tests/refit.rs`
fails on Metal.

`INSTANCE_BOTH_SIDES` (`src/lib.rs`) exempts an instance from both flags. All three APIs have such a bit, and
`wgpu_types::AccelerationStructureInstanceFlags` does not. It is bit 3 of that type here, which the three
`map_acceleration_structure_instance_flags` pass on.

## Bounded image acquisition on Windows

The Vulkan window host opts into `Surface::set_acquire_budget` after each configuration.
The native swapchain shares the budget across semaphore reuse, image acquisition and the
image availability fence. A timeout after acquisition retains the image index, suboptimal
flag and semaphore slot. The next attempt waits for the same fence. Teardown waits for
any outstanding signal before freeing synchronization resources. Other hosts keep their
existing wait budgets.

## The GPU's time on Metal

`metal::busy::ns()` (`src/metal/mod.rs`) adds up `GPUStartTime` to `GPUEndTime` of the command buffers a process submits,
overlaps once, from a completion handler on each. Timestamp queries on Metal only work inside passes, so there was no
time for a whole frame (`webgpu/src/timing.rs`). ThreeRT's statistics (docs/STATS.md) read the difference between two
frames. Where other programs use the GPU as well, a buffer's time has in it what they took in between.

One callback counts all command buffers of a submission, when the last of them ends.

## Fewer command buffers on Metal

wgpu-core opens an encoding for the transitions before each pass and one for the pass. Metal has no transitions, so half
of the command buffers of a frame were empty, and each costs the processor time at `commit` and in callbacks.

- A command buffer is made with the first command that is recorded (`src/metal/command.rs` `command_buffer`). An encoding
  without commands has none, and `CommandBuffer::raw` is `None`.
- `CommandEncoder::continue_encoding` (`src/lib.rs`, `src/dynamic/command.rs`) says that an encoding runs right after an
  earlier one of the same encoder. Metal then goes on in the same command buffer. The later `CommandBuffer` is marked
  `continued`: it is not committed again and not counted. Other backends do nothing.

## Large upload buffers stay out of the card's memory

gpu-allocator's `CpuToGpu` takes memory that is the card's own and that the processor can write to, wherever there is some.
With resizable BAR that is all of the card's memory, so the source of each copy takes as much of it as the copy itself. A
page that wrote 1.1 GB of buffers before its first submit had 0 bytes left of an RTX 5070 Laptop's 8 GB for that moment,
and now and then an allocation failed. `create_buffer` (`src/vulkan/device.rs`) takes an upload buffer (`MAP_WRITE` and
`COPY_SRC`, nothing else) of 16 MiB or more from the computer's memory (`GpuToCpu`). Smaller ones, which are what a frame
writes while it runs, stay where they were: the copy out of them costs the GPU less. DirectX 12's upload heap is in the
computer's memory already.

## Clusters as acceleration structures

`src/vulkan/adapter.rs` enables `VK_NV_cluster_acceleration_structure` wherever a driver has it. A device of wgpu's can't be
given an extension after it was made, and ash 0.38 has no bindings, so the feature's structure is written out there, from
the specification. wgpu's own commands don't use it. `gpu/crates/rt-scene/src/clusters` records them into command buffers of
its own. Clusters live in ordinary buffers, so `create_buffer` (`src/vulkan/device.rs`) gives
`ACCELERATION_STRUCTURE_STORAGE_KHR` to those that are both `BLAS_INPUT` and `TLAS_INPUT`, a pair that nothing else asks for.
Drop the structure when ash has it, and the rest when wgpu has clusters.
