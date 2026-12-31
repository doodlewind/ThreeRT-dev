# Web Audio and `<audio>` in the native runtime

> Native: `runtime/crates/audio` (`threert-audio`, mounted as `__native.audio`) over the `web-audio-api` crate
> (`runtime/third_party/web-audio-api`, changes in its `PATCH.md`). JavaScript: `runtime/js/audio.ts`, installed by
> `installRuntime()` when the host has `__native.audio`, and `runtime/dom/media.ts`, part of the page's document.
> Contract: `NativeAudio` in `runtime/js/native.d.ts`. Tests: `tools/runtime/test/webaudio.test.ts`,
> `tools/three/test/dom-media.test.ts` and `cargo test -p threert-audio`. A page run end to end:
> `cargo run --release -p threert-audio --example webaudio -- page.js [out.wav] [file]`.

A three.js game keeps its sound: `THREE.Audio`, `THREE.PositionalAudio`, `THREE.AudioAnalyser` and pages that use Web
Audio directly run unchanged. The graph is rendered in Rust, without a WebView.

```ts
const ctx = new AudioContext();
const comp = ctx.createDynamicsCompressor();
comp.threshold.value = -14; comp.ratio.value = 4;
comp.connect(ctx.destination);
const noise = ctx.createBuffer(1, ctx.sampleRate * 0.05, ctx.sampleRate);
noise.getChannelData(0).forEach((_, i, d) => (d[i] = Math.random() * 2 - 1));
const src = new AudioBufferSourceNode(ctx, { buffer: noise });
const bp = new BiquadFilterNode(ctx, { type: "bandpass", frequency: 2300, Q: 2.5 });
src.connect(bp).connect(comp);
src.start(ctx.currentTime, 0.01, 0.03);
const music = await ctx.decodeAudioData(await (await fetch("theme.m4a")).arrayBuffer());
```

## Capability

`ThreeRT.capabilities.audio` lists what the host can do, as the other capabilities do ([CAPABILITIES.md](CAPABILITIES.md)).
It is empty on a host without Web Audio, and `AudioContext` is then not defined.

| Feature | Meaning |
|---|---|
| `output` | it reaches a loudspeaker: Windows, macOS, iOS, Android |
| `graph` | sources, gains, filters, delays, compressor, wave shaper, channel splitter and merger, automation |
| `spatial` | `PannerNode` (equal power and HRTF) and `AudioListener` |
| `convolution` | `ConvolverNode` |
| `analyser` | `AnalyserNode` |
| `decode` | `decodeAudioData` |
| `media` | `<audio>`, `new Audio()` and `MediaElementAudioSourceNode` |

Without `output` (Linux), contexts run in real time and sounds end when they should, in silence.

## What a page gets

Every node of the specification except those listed under "Not there yet", with its constructor, factory, params,
channel settings and exceptions. Notes on single parts:

- **Rate.** Contexts run at 48 kHz, on macOS at the device's rate. The `sampleRate` and `latencyHint` options are not
  applied. `AudioBuffer`s can have any rate.
- **`decodeAudioData`** decodes on a worker thread and resamples to the context's rate. WAV, MP3, Ogg Vorbis, FLAC, AAC
  and ALAC (M4A) are read everywhere. macOS and iOS also read what Core Audio does, and Android what MediaCodec does.
  Failures reject with `EncodingError`, a detached buffer with `DataCloneError`.
- **AudioBuffer data** is copied when a node takes it: a source at `start()`, a convolver when `buffer` is set. It is
  copied again only if it may have changed: `getChannelData` and `copyToChannel` mark it changed. Writes through an
  array from `getChannelData` after a `start()` are not heard unless the page calls `getChannelData` again. Decoded
  buffers stay native, and their JS arrays are made on first use.
- **`state`** is `running` from the start: a native app needs no click before it may play.
- **HRTF** costs about four times as much as equal power per sound, and eight times while the sound or the listener
  moves. three.js selects it for every `PositionalAudio`. A game with a hundred sounds at once can set
  `sound.panner.panningModel = "equalpower"` on the less important ones.

## `<audio>`

```ts
const music = new Audio();
ctx.createMediaElementSource(music).connect(gain).connect(ctx.destination); // once: every song goes this way
music.onended = () => { music.src = next(); music.play(); };
music.src = "theme.mp3";
await music.play();
```

An element is for music: its file is decoded while it plays (`runtime/crates/audio/src/media.rs`), a couple of seconds
ahead, where `decodeAudioData` has the whole song in memory as samples, about 23 MB a minute. It plays in the graph it is a
source of, or on its own. States, events and errors are the HTML standard's, in Chromium's order where the standard
leaves it open.

- **Files.** What `decodeAudioData` reads. `canPlayType` answers for the platform the game runs on, so a game with several
  files of a song takes one that plays. The file is fetched whole before it plays.
- **Time** is what was played: `currentTime` stands while the output does. `loop` has no gap.
- **`playbackRate`** makes a sound higher or lower too: `preservesPitch` is always false.
- **No click is needed** for `play()` and `autoplay`.
- **What cannot be played** says so as in a browser: `play()` rejects with `NotSupportedError`, and there is an `error` event.
  `<video>`, live streams (HLS) and formats the platform does not read end there, and so does every file on a host without
  sound.
- **Not here:** the bar that `controls` shows, `played`, text tracks, `MediaSource`, encrypted media.

## Threads and the device

The graph belongs to the runtime and not to the device (`runtime/crates/audio/src/output.rs`). A device only pulls
frames, so one that goes away takes nothing with it: the next default device carries on from the same frame. While there
is none, a thread renders in real time. The main thread never waits for a device or for the audio thread.

The device is opened when the first context is made, and stays paused until a sound starts. It pauses again after a
second of silence with no source playing. `currentTime` then follows the monotonic clock and no audio thread runs.

A broken rule of the specification is found on the main thread before it reaches the graph
(`runtime/crates/audio/src/engine.rs`) and thrown as the exception the specification names.

## Not there yet

`AudioWorklet`, `ScriptProcessorNode`, `OfflineAudioContext`, media stream nodes, more than two output channels, WebM and
Opus where neither Core Audio (macOS, iOS) nor MediaCodec (Android) reads them, and output on Linux.

## For a host

Depend on `threert-audio` and call `threert_audio::install(ctx, native)` on the `__native` object before the runtime
JS runs. `rt::set_waker`, `rt::drain()` and `rt::reset_page()` work as for any native module: decode results and `ended`
events arrive through the first two, and the last silences and drops the page's graph. An app that goes to the
background calls `suspend_for_background()` and hands the result to `resume_from_background` when it returns. On
Android, first tell `ndk-context` of the app (`android/native/src/android.rs`): without it the device does not open.

Desktop hybrid games have it (`audio` feature of `threert-webgpu-sample`, set by `tools/build.ts`). The plain
`--renderer webgpu` host leaves it out, and `tools/check-webgpu-gate.ts` checks that no audio crate gets in.

Test hooks: `capture_output(true)` plays into memory instead of a device, `take_captured()` returns it, `encode_wav`
writes it, `sounding()` tells whether frames are pulled, and `lose_device()` drops the device.
