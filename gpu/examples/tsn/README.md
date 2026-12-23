# A TypeScript simulation in a native GPU host

The Rust host asks [threert-gpu](../../crates/core) for a device and queue, then draws eight frames of a four-lane race with wgpu. [race.ts](race.ts) compiles to a static library with [tsn](https://github.com/typenoon/tsn/releases/tag/v0.6.0). The example has its own Cargo workspace. Only this example needs tsn. CI checks its wgpu pins but does not build it, so run it after changing `threert-gpu` or the wgpu patches.

## Run

Use a native Linux or macOS build with Rust, a C compiler, `ar`, a wgpu adapter and tsn 0.6.0. The prebuilt tsn for Linux needs glibc 2.39 or newer. Put `tsn` on `PATH` or set `TSN` to the absolute path of its executable. From the repository root, run

```sh
cd gpu/examples/tsn
cargo run --locked
```

No window is needed. The program checks the white stripe of each car in the final frame, writes or replaces `frame.ppm` in the working directory and prints

```text
frame.ppm: 256x128, 8 frames, 4 cars
```

To exercise collection between calls, run `TSN2_GC_STRESS=1 cargo run --locked`. The image should be identical.

## How a frame works

1. [The host](src/main.rs) initializes one runtime on the calling thread. Each `advance()` updates the same `Float32Array`. Each lane holds four floats for position and RGB.
2. The synchronous `upload` callback borrows the array. Rust copies the 16 floats before returning, checks that the runtime has no queued work and writes the batch to one uniform buffer.
3. [The shader](src/track.wgsl) reads one `vec4f` per lane. Rust submits each frame before reusing the buffer and reads the texture back only after the last frame.

This path uses the GPU crate directly. It does not load three.js or JavaScriptCore. Run only trusted modules because the code runs in the host process.

[build.rs](build.rs) runs `tsn build --staticlib -v` and uses the compiler's host link flags. The [embedding interface](https://github.com/typenoon/tsn/blob/v0.6.0/docs/embedding.md) is experimental. When changing the TS interface or upgrading tsn, check the Rust declarations against `librace.h` in Cargo's `OUT_DIR`. Run `cargo clean` in this example if you replace the compiler in place.
