# wgpu 31.0.1 and wgpu-core 31.0.1, patched for ThreeRT

These are wgpu 31.0.1 (`third_party/wgpu`), wgpu-core 31.0.1 (this directory) and wgpu-hal 31.0.1 (`third_party/wgpu-hal`)
from crates.io (MIT OR Apache-2.0, the licenses beside each). ThreeRT makes thirteen changes.
1. **a TLAS build writes only the instances that changed since the last one** (below);
2. **display-compositor timed presentation** (`src/present.rs` `Surface::present_after`, `Queue::present_after` and
   `Surface::supports_timed_present`, see `../wgpu-hal/PATCH.md`).
3. Android releases outstanding acquisitions on presentation and discard after device loss in
   `src/present.rs`. Errors on a valid device still reach the normal error handler.
   wgpu-core 31 already defers destruction of resources until the queue is idle.
4. Per-command BLAS and TLAS updates, including validation in submission order.
5. A Vulkan driver that answers `VK_ERROR_UNKNOWN` when it creates a pipeline fails that pipeline, not the device
   (`../wgpu-hal/src/vulkan/mod.rs` `map_pipeline_build_err`, see `../wgpu-hal/PATCH.md`).
6. On Metal, each TLAS build keeps its full BLAS snapshot resident, including unchanged meshes.
   A later trace can bind the TLAS in a separate submission. Listing only newly built BLASes on the
   build submission lost shadows after a single pose change on Apple M5. In `src/command/ray_tracing.rs`
   the residency list now includes each allocation once across builds and binds in a command buffer.
   Other wgpu 31 backends implement the residency hook as a no-op.
7. **A submission keeps the BLASes of the TLASes it binds** (`src/command/ray_tracing.rs`
   `validate_acceleration_structure_actions`, `src/track/mod.rs` `bound_blas_s`). Upstream keeps them only for the
   submission that builds the TLAS. A later build can take a mesh out of the TLAS while a submission that only traces
   it is still running, and its memory went back to the allocator then. A TLAS shares its list of BLASes (`Arc`), so
   this costs one reference per bind.
8. **The compacted size of a BLAS is also asked for on the host** (`src/resource.rs` `read_back_compact_size`,
   `../wgpu-hal/PATCH.md`). A structure whose size stays unknown keeps the memory it was built in.
9. **Free command encoders are used last in, first out, and those a burst of work left behind are dropped**
   (`src/command/allocator.rs` `FreeEncoders`). Each keeps the memory of the largest work it recorded: a game that
   uploads its scene through many submissions was left with 1918 chunks of 128 KiB (240 MB) on an Adreno 740, now 151.
10. **The copy that compacts a BLAS has a barrier before and after it** (`src/device/queue.rs` `compact_blas_inner`).
   Upstream has none, so a TLAS build that refers to the copy had to wait for the queue to be idle. With them the copy
   and the build go out in one submission.
11. **Passes that need nothing but transitions between them can share a native command buffer** (`src/command/mod.rs`
   `open_pass_after`, `continue_last` and `is_cut`, used in `src/command/{render,compute,ray_tracing_pass}.rs`). Upstream
   ends the encoding at each pass, to put what the pass needs before it. The backend is told when that is no more than
   transitions and resets of queries (`continue_encoding`, see `../wgpu-hal/PATCH.md`). Only Metal makes use of it.
12. **Shaders can place instances** (`src/resource.rs` `TlasInstanceBuffer`, `src/device/ray_tracing.rs`
   `create_tlas_in`, `../wgpu/src/api/device.rs` `Device::create_tlas_in`). A TLAS can keep its instances in a buffer of
   the caller's, which is tracked like any other. The transform is the first 48 bytes of an instance on every backend:
   rows of 3x4 on Vulkan and DirectX 12, columns on Metal. A build leaves the transforms of those instances alone that
   are `TlasInstance::placed` (`Tlas::leave_to_shader`) and writes the rest of them as ever, so a pose never has to come
   to the host. Nothing checks what a shader writes elsewhere in that buffer.
13. **A request for a BLAS's compacted size belongs to one build** (`src/device/life.rs` `prepare_compact`,
   `src/resource.rs` `read_back_compact_size`). A build cancels a request that still waits, but upstream leaves its
   entry in the queue's list. With a second request after that build the BLAS stood there twice: the older entry took
   the newer request's place and read the size, maybe before the newer build was done, and the other one then met
   `Ready` and panicked. Each entry now names its build, and one of an older build is passed over.

The renderer and native host workspaces select the same patches through `[patch.crates-io]`.

## Why

A live view that streams a world adds and removes instances every frame (a city's cells, their kit pieces as
instances: docs/RUNTIME.md "Streaming"). Every commit builds the TLAS, and upstream's build is linear in the
instances on the CPU, whatever changed:

- `wgpu` hands wgpu-core every instance slot (`Tlas::instances`, empty ones too);
- wgpu-core checks each one, serialises it into the build's staging bytes and copies all of them to the TLAS's
  instance buffer.

(Until 31 there was a third: a TLAS's dependencies were one entry per instance, and every command buffer that used
the TLAS validated and marked resident that list entry by entry. 31 lists each BLAS once, as this patch did.)

With 470,000 instances (TokyoRT's streamed Shinjuku, its windows as kit instances) the build took 14.6 ms of a
commit and the frames paid for the list again. `Tlas::lowest_unmodified` was meant for this, but it records only how
far up a slot was touched, nothing uses it, and its comment says as much.

## What

- **wgpu** (`src/api/tlas.rs`, `src/api/device.rs`, `src/backend/wgpu_core.rs`): a `Tlas` keeps the ranges of
  slots touched since its last build (`dirty`, behind a mutex: a build reads it through `&Tlas`). Every mutable
  accessor (`index_mut`, `get_mut_single`, `get_mut_slice`, both `IndexMut`s) adds to it; a new TLAS starts with all
  of its slots dirty. A build hands wgpu-core those slots alone, as sorted ranges (a few slots apart or closer merged),
  with how many slots the TLAS has (`total`), and empties the list. (One range from the lowest touched slot to the
  highest, the first version, wrote 340,000 of a streamed city's 575,000 slots at the 90th percentile: its changes fall
  in free slots all over.)
- **wgpu-core** (`src/ray_tracing.rs`, `src/resource.rs`, `src/device/ray_tracing.rs`, `src/command/ray_tracing.rs`,
  `src/lock/rank.rs`, `src/device/trace/record.rs`): `TlasPackage` / `OwnedTlasPackage` carry `ranges` and `total`. A
  TLAS keeps its slots between builds (`resource::TlasSlots`: each slot's BLAS and intersection index; each BLAS once
  with how many slots name it; each pair of intersection index and kind of geometry once with how many slots name it,
  which is what 31 checks a ray tracing pipeline's hit groups against). A build:
  - serialises the changed slots alone and copies each run of them to its place in the TLAS's instance buffer (the
    slots keep their positions: upstream packs the present instances together, so one removed moved all after it);
  - writes an empty slot as a copy of the TLAS's first BLAS (`TlasSlots::null`, held for the TLAS's life) with mask 0,
    scaled to a point (1e-6 of its size) where the instance that gave it stood (`TlasSlots::null_at`): never hit, and
    an instance as any other to the build. (It was a zero transform until 2026-11-27. Among such instances Metal's
    structure lost a scene's only wall to every ray, and a ray from the world origin its hits: a scene with room
    for edits has a thousand empty slots.) The slots left empty before the first BLAS came are written so when it
    comes (the builds until then take no instance);
  - builds from the instance buffer as it now is, up to the last slot that holds an instance (`TlasSlots::end`). An
    owner keeps up to twice the slots it needs, and the empty ones, all at one point, cost a build more than instances
    do: 35,000 instances in 65,536 slots took 1.0 ms on an RTX 5070, and 0.27 ms without the slots after them;
  - gives the TLAS its BLASes once each as its dependencies, and its highest intersection index and the kinds of
    geometry its intersection indices name, all from the slots it keeps (an empty slot is never hit and is not among
    them).

The validation upstream does per instance is done for the changed ones (custom data, flags, intersection index, vertex
return), and the count against `max_instances` for `total`. An error names the slot, where upstream's names the
instance's place in the package.

## Measured

TokyoRT's day tour (90 s of fast flight over Shinjuku, streaming all the way; M3 Max; means after the first 20 s):

| | commit | of which the TLAS | CPU a frame | interval p50 / p95 |
|---|---|---|---|---|
| merged cells, upstream | 13.7 ms | 6.5 ms | 28.1 ms | 23.7 / 55.1 ms |
| merged cells, patched | 6.5 ms | 1.4 ms | 20.4 ms | 20.3 / 38.4 ms |
| kit instances (470 k), upstream | 18.9 ms | 14.6 ms | 33.6 ms | 34.0 / 69.8 ms |
| kit instances (470 k), patched | 4.9 ms | 2.4 ms | 16.4 ms | 16.7 / 43.3 ms |

(Measured with 30.0.1.) The in-place tests add, move, hide and remove instances and compare with the scene rebuilt.

## In-place acceleration structure updates

Derived from [gfx-rs/wgpu PR 11078](https://github.com/gfx-rs/wgpu/pull/11078),
[revision b7aab93a](https://github.com/gfx-rs/wgpu/commit/b7aab93a1e613505b0e18eb57cd4714fadd4e08e)
by JMS55, under the same MIT OR Apache-2.0 terms. The local port retains the 31.0.1
`wgpu-types` descriptors and the existing build-only entry point. The new explicit
`build_acceleration_structures_with_modes` entry point takes a mode per structure.
The core command stores an `update` bit. Existing custom dispatchers fall back to full builds.

- `ALLOW_UPDATE` is a creation flag. The first command must build. A later update uses
  the same source and destination and reserves the update scratch size. Native size queries
  expose the driver's pre-compaction storage and scratch requirements for profiling.
- The last submitted BLAS signature records the ordered geometry counts and strides.
  Creation descriptors constrain formats, geometry flags and transform availability.
  The caller must keep index values and active primitives stable. ThreeRT checks an
  index revision separately and limits refitting to known deformation sources.
- A slot layout revision advances on a change of length or occupancy, including swaps
  between slots. It is maintained alongside the existing sparse records. Transform or
  visibility mask edits preserve it. Submission validation compares the recorded revision
  with the last submitted one.
- Each upload also records its table version. Partial copies require the previous
  version in both the CPU dependency table and the submitted GPU table. Dropped
  commands, cloned handles with stale edits and failed submissions force the next
  recording to resend all slots, including on build-only devices. Submitting a stale
  partial copy out of order fails validation. A failed submission also invalidates
  the affected update sources until the next successful full build.

Run `cargo test --manifest-path gpu/Cargo.toml -p threert-rt-scene -- --nocapture`
on a ray-query device. The native tests check moved hits, mask and slot changes, submission
ordering, missing flags, mismatched strides, failure and recovery.

## Updating wgpu

Take the new release's three crates, apply the changes above, and keep these files: a three-way merge of the release
these were made from, these, and the new release. Upstream may grow partial TLAS updates of its own (the comments on
`Tlas::get_mut_slice` expect them): then this patch can go.

From 30.0.1 to 31.0.1 the merge left by hand: the build's loop (`src/command/ray_tracing.rs`: 31 has instance flags,
intersection indices and the record of geometry kinds, and serialises into the staging bytes in place); the present
path (`src/present.rs`: 31's surfaces are `Arc`s, not ids, and a present takes damage rectangles, which the timed one
passes on); the slots' lock's place among the ranks (`src/lock/rank.rs`: wherever a BLAS's compaction state may be
taken); and in wgpu-hal the present's signature and the display-timing extension, which 31 enables wherever the adapter
has it (its feature is gone).
