# web-audio-api 1.8.0, patched for ThreeRT

This is web-audio-api 1.8.0 from crates.io (MIT, `LICENSE`; upstream commit c7908bb7). `runtime/crates/audio` uses it
as the audio graph of Web Audio (docs/WEB-AUDIO.md). ThreeRT makes nine changes.

1. **A context whose host owns the output** (`src/context/hosted.rs`, with `skip`, `has_events`, `removed_nodes` and
   `garbage_consumer` in `src/render/thread.rs` and `clear_handlers` in `src/events.rs`). Upstream's `AudioContext`
   owns a device stream and the stream owns the graph. When the device goes, the graph goes with it, and calls that
   wait for the render thread never return. `HostedAudioContext::new` returns the control side and a `HostRenderer`.
   The host pulls frames from the renderer on any thread, into any device or none. Neither side waits for the other,
   events are delivered on the thread that calls `handle_events`, and `skip` moves time on while the output rests.
2. **A node's id is used again only after its events are delivered** (`src/render/graph.rs`, `src/context/hosted.rs`
   `RemovedNodes`). Upstream recycles an id as soon as the node leaves the graph. A new source could then receive the
   pending `ended` event of the old one, and its own was lost. The handlers of a removed node are dropped with it.
3. **A value curve that overlaps another event is dropped** (`src/param.rs`). Upstream asserts this in the audio
   callback, which ends a program built with `panic = "abort"`. The caller checks the overlap first and reports it.
4. **A wave shaper's curve can be replaced or cleared** (`src/node/waveshaper.rs`), as browsers allow.
5. **`media` feature** (`Cargo.toml`): media elements, the media recorder and `decode_audio_data`, with creek, hound and
   symphonia. On by default as upstream, off in ThreeRT, which decodes sound files itself.
6. **HRTF panning sounds as in browsers** (`src/node/panner.rs`, `resources`, hrtf 0.10). Upstream swaps the up and front
   axes on the way to the response sphere, so a sound in front was rendered with the response for one overhead. The
   responses are now the `Composite` set of WebKit and Chromium instead of those of one listener (IRC_1003), whose two
   ears differ. `resources/composite.mjs` builds the file. hrtf 0.9 put 128 empty frames before each response when it
   resampled, and cut its end off. Tones from 200 to 4000 Hz in front, behind and at the sides are now within 0.8 dB
   of a Chromium browser at each ear.
7. **An HRTF panner shares the responses and has its own convolver** (`src/node/hrtf.rs`). Upstream copies all responses
   for every panner: 1.4 MB and 0.35 ms each. Its transform had a prime length, 383 at 44.1 kHz, and a direction
   changed at once, which a moving sound shows as crackle. Panners now share one table, the transform is real and of
   a fast length, and a new direction is faded in over a quantum.
8. **A feedback loop leaves the graph when it is done** (`src/render/graph.rs` `collect_cycles`, `src/node/delay.rs`).
   Upstream removes a node once nothing feeds it. The nodes of a loop feed each other, so a loop that the page let go
   of rendered forever. Loops now go when no held node and no sound leads to them any more, and a delay says when its
   buffer has run out of sound.
9. `Cargo.toml` leaves out the development dependencies, examples and benchmarks, and allows unused code, which the
   device backends leave when they are off.

The library's own tests need upstream's `samples` directory, which is not here. To run them, copy it from the upstream
commit into this directory, add upstream's development dependencies, and run `cargo test --lib`.
