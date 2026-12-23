// The Web Audio classes of runtime/js/audio.ts over a fake `__native.audio`: what they send, keep and convert, the
// errors they throw, and how they appear in `ThreeRT.capabilities`. The sound itself, and the rules of the
// specification, are tested in runtime/crates/audio.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { build } from "esbuild";

type Call = [string, ...any[]];
const calls: Call[] = [];
let nextId = 100;
let ended: (node: number) => void = () => {};
let refuse = "";
const values = new Map<string, number>();
const stores = new Map<number, { rate: number; len: number; channels: (Float32Array | null)[] }>();
const decodes: { data: ArrayBuffer; f: (...a: any[]) => void }[] = [];
const plain = (v: any) => ArrayBuffer.isView(v) ? Array.from(v as any) : v;
const log = (...c: Call) => {
  if (refuse) { const message = refuse; refuse = ""; throw new Error(message); }
  calls.push(c.map(plain) as Call);
};
const last = (name: string) => calls.filter((c) => c[0] === name).at(-1)!;
const count = (name: string) => calls.filter((c) => c[0] === name).length;
const logged = (name: string) => (...a: any[]) => log(name, ...a);

const audio = {
  setHandler(f: typeof ended) { ended = f; },
  features: () => ["output", "graph", "spatial"],
  rate: () => 48000,
  latency: () => 0.02,
  create: () => [nextId++, nextId++, nextId++],
  time: () => 1.5,
  pause: logged("pause"),
  close: logged("close"),
  node: (context: number, kind: number, ...rest: any[]) => { const id = nextId++; log("node", id, kind, context, ...rest.map(plain)); return id; },
  release: logged("release"),
  connect: logged("connect"),
  disconnect: logged("disconnect"),
  param: (node: number, i: number, op: number, value: any, time: number, extra: number) => {
    log("param", node, i, op, value, time, extra);
    if (op === 0) values.set(node + ":" + i, value);
  },
  paramValue: (node: number, i: number) => values.get(node + ":" + i) ?? 0,
  paramRate: logged("paramRate"),
  start: logged("start"),
  stop: logged("stop"),
  set: logged("set"),
  wave: logged("wave"),
  curve: logged("curve"),
  reduction: () => -3.25,
  response: (node: number, hz: Float32Array, mag: Float32Array, phase: Float32Array) => {
    log("response", node);
    hz.forEach((x, i) => { mag[i] = x / 1000; phase[i] = -x / 1000; });
  },
  analyse: (node: number, frequency: boolean, out: any) => { log("analyse", node, frequency, out.length); out.fill(7); },
  bufferStore: (id: number, rate: number, len: number, channels: (Float32Array | null)[]) => {
    const nid = id || nextId++;
    stores.set(nid, { rate, len, channels });
    log("store", nid, channels.map((c) => (c ? Array.from(c.subarray(0, 4)) : null)));
    return nid;
  },
  bufferRead: (id: number, ch: number) => { log("read", id, ch); return Float32Array.from({ length: stores.get(id)!.len }, (_, i) => ch + i / 10); },
  bufferRelease: (id: number) => { stores.delete(id); },
  setBuffer: logged("setBuffer"),
  decode: (data: ArrayBuffer, f: (...a: any[]) => void) => { decodes.push({ data, f }); },
};

const g = globalThis as any;
g.__boot = { width: 800, height: 600, dpr: 1, url: "https://pet.example/", title: "", lang: "en-US" };
g.__native = {
  sys: { now: () => 0, wakeAt() {}, requestFrame() {}, log() {}, navigate() {}, storageGet: () => null, storageSet() {}, locale: () => "en-US", randomBytes: (a: any) => a },
  audio,
};
// bundled first: its imports use TypeScript that node's type stripping doesn't take
const out = await build({ entryPoints: [join(import.meta.dirname, "../../../runtime/js/audio.ts")], bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent" });
const mod = await import("data:text/javascript," + encodeURIComponent(out.outputFiles[0].text));
mod.installAudio();
const { AudioContext, AudioBuffer, AudioBufferSourceNode, BiquadFilterNode, DynamicsCompressorNode, PannerNode } = mod;

const tick = () => new Promise((r) => setTimeout(r, 0));
const throws = (f: () => void, name: string) => assert.throws(f, (e: any) => e.name === name);

describe("Web Audio globals", () => {
  it("reports what the host can do as a capability", () => {
    assert.deepEqual(g.ThreeRT.capabilities.audio, ["output", "graph", "spatial"]);
  });

  it("has a class and a factory for every node", () => {
    const ctx = new AudioContext();
    const made: [string, any, number][] = [
      ["GainNode", ctx.createGain(), 1], ["OscillatorNode", ctx.createOscillator(), 2], ["AudioBufferSourceNode", ctx.createBufferSource(), 3],
      ["BiquadFilterNode", ctx.createBiquadFilter(), 4], ["DynamicsCompressorNode", ctx.createDynamicsCompressor(), 5],
      ["StereoPannerNode", ctx.createStereoPanner(), 6], ["DelayNode", ctx.createDelay(2), 7], ["PannerNode", ctx.createPanner(), 8],
      ["ConvolverNode", ctx.createConvolver(), 9], ["WaveShaperNode", ctx.createWaveShaper(), 10], ["AnalyserNode", ctx.createAnalyser(), 11],
      ["ConstantSourceNode", ctx.createConstantSource(), 12], ["IIRFilterNode", ctx.createIIRFilter([1], [1, 0.5]), 13],
      ["ChannelSplitterNode", ctx.createChannelSplitter(4), 14], ["ChannelMergerNode", ctx.createChannelMerger(), 15],
    ];
    for (const [name, node, kind] of made) {
      assert.ok(node instanceof g[name], name);
      assert.ok(node instanceof g.AudioNode, name);
      assert.equal(calls.find((c) => c[0] === "node" && c[1] === node._id)![2], kind, name);
    }
    assert.deepEqual(calls.filter((c) => c[0] === "node").at(-9)!.slice(4), [2], "a delay's longest time");
    assert.deepEqual(calls.filter((c) => c[0] === "node").at(-3)!.slice(4), [0, [1], [1, 0.5]]);
    assert.equal(ctx.createChannelSplitter(4).numberOfOutputs, 4);
    assert.equal(ctx.createChannelMerger(3).numberOfInputs, 3);
    assert.equal(g.webkitAudioContext, AudioContext);
    assert.ok(ctx.createBuffer(1, 10, 48000) instanceof AudioBuffer);
  });

  it("throws a native refusal as the exception it names", () => {
    const gain = new AudioContext().createGain();
    refuse = "RangeError - too far\nout";
    assert.throws(() => gain.gain.setValueAtTime(1, -1), (e: any) => e instanceof RangeError && e.message === "too far\nout");
    refuse = "TypeError - non-finite";
    assert.throws(() => { gain.gain.value = NaN; }, TypeError);
    refuse = "NotSupportedError - overlap";
    throws(() => gain.gain.setValueCurveAtTime([0, 1], 0, 1), "NotSupportedError");
    refuse = "InvalidAccessError - elsewhere";
    throws(() => gain.connect(gain), "InvalidAccessError");
    refuse = "NotSupportedError - three";
    throws(() => { gain.channelCount = 3; }, "NotSupportedError");
    assert.equal(gain.channelCount, 2, "a refused value is not kept");
  });
});

describe("AudioNode", () => {
  it("connects outputs to inputs and params, and disconnects what is named", () => {
    const ctx = new AudioContext();
    const [a, b] = [ctx.createChannelSplitter(2), ctx.createGain()];
    assert.equal(a.connect(b, 1), b);
    assert.deepEqual(last("connect"), ["connect", a._id, 1, b._id, 0, -1]);
    assert.equal(a.connect(b.gain, 1), undefined);
    assert.deepEqual(last("connect"), ["connect", a._id, 1, b._id, 0, 0]);
    a.connect(ctx.listener.upY);
    assert.deepEqual(last("connect").slice(4), [0, 7]);
    a.disconnect();
    assert.deepEqual(last("disconnect"), ["disconnect", a._id, -1, 0, -1, -1]);
    a.disconnect(1);
    assert.deepEqual(last("disconnect"), ["disconnect", a._id, 1, 0, -1, -1]);
    a.disconnect(b, 1, 0);
    assert.deepEqual(last("disconnect"), ["disconnect", a._id, 1, b._id, 0, -1]);
    a.disconnect(b.gain);
    assert.deepEqual(last("disconnect"), ["disconnect", a._id, -1, b._id, -1, 0]);
    assert.throws(() => a.connect({} as any), TypeError);
  });

  it("starts from the specification's channel settings", () => {
    const ctx = new AudioContext();
    const of = (n: any) => [n.channelCount, n.channelCountMode, n.channelInterpretation];
    assert.deepEqual(of(ctx.createGain()), [2, "max", "speakers"]);
    assert.deepEqual(of(ctx.createPanner()), [2, "clamped-max", "speakers"]);
    assert.deepEqual(of(ctx.destination), [2, "explicit", "speakers"]);
    assert.deepEqual(of(ctx.createChannelSplitter(4)), [4, "explicit", "discrete"]);
    assert.deepEqual(of(ctx.createChannelMerger(4)), [1, "explicit", "speakers"]);
    const gain = new g.GainNode(ctx, { gain: 0.5, channelCount: 1, channelCountMode: "explicit" });
    assert.deepEqual(of(gain), [1, "explicit", "speakers"]);
    assert.equal(gain.gain.value, 0.5);
    gain.channelCountMode = "nonsense";
    assert.equal(gain.channelCountMode, "explicit");
  });
});

describe("AudioParam", () => {
  it("passes every automation call on and reads its value natively", () => {
    const p = new AudioContext().createGain().gain;
    p.setValueAtTime(1, 2).linearRampToValueAtTime(3, 4).exponentialRampToValueAtTime(5, 6).setTargetAtTime(7, 8, 9)
      .setValueCurveAtTime([0, 0.5], 10, 11).cancelScheduledValues(12).cancelAndHoldAtTime(13);
    assert.deepEqual(calls.slice(-7).map((c) => c.slice(3)), [
      [1, 1, 2, 0], [2, 3, 4, 0], [3, 5, 6, 0], [4, 7, 8, 9], [5, [0, 0.5], 10, 11], [6, 0, 12, 0], [7, 0, 13, 0],
    ]);
    p.value = 0.25;
    assert.equal(p.value, 0.25);
    p.automationRate = "k-rate";
    assert.deepEqual(last("paramRate").slice(2), [0, true]);
    assert.equal(p.automationRate, "k-rate");
  });
});

describe("PannerNode and AudioListener", () => {
  it("are what three.js positions sounds with", () => {
    const ctx = new AudioContext();
    const p = ctx.createPanner();
    p.panningModel = "HRTF";
    assert.deepEqual(last("set"), ["set", p._id, "panningModel", "HRTF"]);
    p.refDistance = 20;
    assert.deepEqual(last("set"), ["set", p._id, "refDistance", 20]);
    assert.deepEqual([p.panningModel, p.refDistance, p.distanceModel, p.maxDistance, p.coneOuterGain], ["HRTF", 20, "inverse", 10000, 0]);
    assert.equal(p.orientationX.defaultValue, 1);
    p.positionZ.linearRampToValueAtTime(4, 1);
    assert.deepEqual(last("param"), ["param", p._id, 2, 2, 4, 1, 0]);
    p.setPosition(1, 2, 3);
    assert.deepEqual([p.positionX.value, p.positionY.value, p.positionZ.value], [1, 2, 3]);
    const l = ctx.listener;
    assert.deepEqual([l.forwardZ.defaultValue, l.upY.defaultValue], [-1, 1]);
    l.setOrientation(1, 2, 3, 4, 5, 6);
    assert.deepEqual([l.forwardX, l.forwardY, l.forwardZ, l.upX, l.upY, l.upZ].map((a: any) => a.value), [1, 2, 3, 4, 5, 6]);
    assert.notEqual(l.positionX._id, p._id);
    assert.equal(new PannerNode(ctx, { positionX: 9, coneInnerAngle: 90 }).positionX.value, 9);
  });
});

describe("AudioBuffer", () => {
  it("validates its options like Chromium", () => {
    throws(() => new AudioBuffer({ length: 0, sampleRate: 48000 }), "NotSupportedError");
    throws(() => new AudioBuffer({ length: 1, numberOfChannels: 0, sampleRate: 48000 }), "NotSupportedError");
    throws(() => new AudioBuffer({ length: 1, numberOfChannels: 33, sampleRate: 48000 }), "NotSupportedError");
    throws(() => new AudioBuffer({ length: 1, sampleRate: 1000 }), "NotSupportedError");
    assert.throws(() => new AudioBuffer({ sampleRate: 48000 } as any), TypeError);
    const b = new AudioBuffer({ length: 4800, numberOfChannels: 2, sampleRate: 48000 });
    assert.equal(b.duration, 0.1);
    assert.equal(b.numberOfChannels, 2);
    assert.equal(b.getChannelData(1), b.getChannelData(1));
    throws(() => b.getChannelData(2), "IndexSizeError");
  });

  it("copies from and to channels within bounds", () => {
    const b = new AudioBuffer({ length: 6, sampleRate: 48000 });
    b.copyToChannel(Float32Array.of(1, 2, 3), 0, 4); // only two fit
    assert.deepEqual(Array.from(b.getChannelData(0)), [0, 0, 0, 0, 1, 2]);
    const d = new Float32Array(4);
    b.copyFromChannel(d, 0, 3);
    assert.deepEqual(Array.from(d), [0, 1, 2, 0]);
    b.copyFromChannel(d, 0, 99); // past the end: nothing
    throws(() => b.copyFromChannel(d, 1), "IndexSizeError");
    assert.throws(() => b.copyToChannel([1] as any, 0), TypeError);
  });
});

describe("AudioBufferSourceNode", () => {
  it("copies a buffer to native once, again only after it may have changed", () => {
    const ctx = new AudioContext();
    const buf = ctx.createBuffer(1, 8, 48000);
    buf.getChannelData(0).set([0.5, -0.5]);
    const stores0 = count("store");
    const a = ctx.createBufferSource();
    a.buffer = buf;
    assert.equal(count("store"), stores0, "not acquired before start");
    a.start(0);
    assert.equal(count("store"), stores0 + 1);
    const id = last("store")[1];
    assert.deepEqual(last("store")[2], [[0.5, -0.5, 0, 0]]);
    assert.deepEqual(last("setBuffer"), ["setBuffer", a._id, id]);
    // unchanged: a second source reuses the stored content
    const b = ctx.createBufferSource();
    b.buffer = buf;
    b.start(0);
    assert.equal(count("store"), stores0 + 1);
    assert.deepEqual(last("setBuffer"), ["setBuffer", b._id, id]);
    // getChannelData hands out a writable view: the next start copies again, under the same id
    buf.getChannelData(0)[0] = 0.25;
    const c = ctx.createBufferSource();
    c.buffer = buf;
    c.start(0);
    assert.equal(last("store")[1], id);
    assert.equal(last("store")[2][0][0], 0.25);
    buf.copyToChannel(Float32Array.of(0.75), 0);
    new AudioBufferSourceNode(ctx, { buffer: buf }).start();
    assert.equal(count("store"), stores0 + 3);
  });

  it("acquires on assignment once started, and sets a buffer only once", () => {
    const ctx = new AudioContext();
    const s = ctx.createBufferSource();
    s.start(0.5);
    const buf = ctx.createBuffer(2, 4, 44100);
    s.buffer = buf;
    assert.deepEqual(last("setBuffer"), ["setBuffer", s._id, last("store")[1]]);
    assert.deepEqual(last("store")[2], [null, null], "untouched channels are silent natively");
    throws(() => { s.buffer = buf; }, "InvalidStateError");
    s.buffer = null;
    assert.deepEqual(last("setBuffer"), ["setBuffer", s._id, 0]);
    throws(() => { s.buffer = buf; }, "InvalidStateError");
    assert.throws(() => { (s as any).buffer = {}; }, TypeError);
  });

  it("passes start arguments and the loop on", () => {
    const ctx = new AudioContext();
    const s = new AudioBufferSourceNode(ctx, { loop: true, loopStart: 0.1, loopEnd: 0.2, playbackRate: 1.5 });
    assert.deepEqual(calls.slice(-3).map((c) => c.slice(2)), [["loop", 1], ["loopStart", 0.1], ["loopEnd", 0.2]]);
    assert.deepEqual([s.loop, s.loopStart, s.loopEnd, s.playbackRate.value, s.playbackRate.automationRate], [true, 0.1, 0.2, 1.5, "k-rate"]);
    s.start(2, 0.25, 0.5);
    assert.deepEqual(last("start"), ["start", s._id, 2, 0.25, 0.5]);
    s.stop();
    assert.deepEqual(last("stop"), ["stop", s._id, 0]);
    const o = ctx.createOscillator();
    o.start(1);
    assert.deepEqual(last("start"), ["start", o._id, 1, undefined, undefined]);
  });

  it("fires ended, through onended and listeners, even when dropped, and not after close", () => {
    const ctx = new AudioContext();
    let fired = 0;
    const play = () => {
      const s = ctx.createBufferSource();
      s.onended = () => { fired++; };
      s.addEventListener("ended", () => { fired++; });
      s.start(0);
      return s._id;
    };
    ended(play());
    assert.equal(fired, 2);
    const id = play();
    ctx.close();
    ended(id);
    assert.equal(fired, 2);
  });
});

describe("effects", () => {
  it("biquad: params, type and response", () => {
    const f = new BiquadFilterNode(new AudioContext(), { type: "bandpass", frequency: 2300, Q: 2.5 });
    assert.deepEqual(last("set"), ["set", f._id, "type", "bandpass"]);
    assert.deepEqual([f.frequency.maxValue, f.frequency.defaultValue, f.Q.defaultValue, f.Q.value, f.gain.maxValue], [24000, 350, 1, 2.5, 1541]);
    f.type = "nope" as any;
    assert.equal(f.type, "bandpass");
    const hz = Float32Array.of(100, 1000), mag = new Float32Array(2), phase = new Float32Array(2);
    f.getFrequencyResponse(hz, mag, phase);
    assert.deepEqual(Array.from(mag), [Math.fround(0.1), 1]);
    assert.throws(() => f.getFrequencyResponse(hz, [0, 0] as any, phase), TypeError);
  });

  it("compressor: k-rate params with the spec's defaults, reduction from native", () => {
    const c = new DynamicsCompressorNode(new AudioContext(), { threshold: -14 });
    assert.deepEqual([c.threshold.value, c.knee.defaultValue, c.ratio.defaultValue, c.threshold.minValue], [-14, 30, 12, -100]);
    assert.equal(c.attack.automationRate, "k-rate");
    assert.equal(c.reduction, -3.25);
  });

  it("oscillator: named and custom waves", () => {
    const ctx = new AudioContext();
    const o = ctx.createOscillator();
    o.type = "square";
    assert.deepEqual(last("set"), ["set", o._id, "type", "square"]);
    throws(() => { o.type = "custom"; }, "InvalidStateError");
    o.setPeriodicWave(ctx.createPeriodicWave([0, 1], [0, 2], { disableNormalization: true }));
    assert.deepEqual(last("wave"), ["wave", o._id, [0, 1], [0, 2], true]);
    assert.equal(o.type, "custom");
    throws(() => ctx.createPeriodicWave([0, 1], [0]), "IndexSizeError");
  });

  it("convolver, wave shaper and analyser", () => {
    const ctx = new AudioContext();
    const c = ctx.createConvolver();
    const room = ctx.createBuffer(2, 4, 48000);
    c.normalize = false;
    assert.deepEqual(last("set"), ["set", c._id, "normalize", 0]);
    c.buffer = room;
    assert.deepEqual(last("setBuffer"), ["setBuffer", c._id, last("store")[1]]);
    assert.equal(c.buffer, room);

    const w = ctx.createWaveShaper();
    const curve = Float32Array.of(-1, 0, 1);
    w.curve = curve;
    curve[1] = 5;
    assert.deepEqual(last("curve"), ["curve", w._id, [-1, 0, 1]]);
    assert.deepEqual(Array.from(w.curve), [-1, 0, 1]);
    w.curve = null;
    assert.deepEqual(last("curve"), ["curve", w._id, null]);

    const a = ctx.createAnalyser();
    a.fftSize = 64;
    assert.equal(a.frequencyBinCount, 32);
    const bytes = new Uint8Array(32);
    a.getByteFrequencyData(bytes);
    assert.deepEqual(last("analyse"), ["analyse", a._id, true, 32]);
    assert.equal(bytes[31], 7);
    a.getFloatTimeDomainData(new Float32Array(8));
    assert.deepEqual(last("analyse"), ["analyse", a._id, false, 8]);
    assert.throws(() => a.getFloatFrequencyData(bytes as any), TypeError);
    const loud = new g.AnalyserNode(ctx, { minDecibels: -20, maxDecibels: -5 });
    assert.deepEqual(calls.slice(-2).map((x) => x[2]), ["maxDecibels", "minDecibels"]);
    assert.equal(loud.minDecibels, -20);
  });
});

describe("AudioContext", () => {
  it("suspends, resumes and closes", async () => {
    const ctx = new AudioContext();
    let changes = 0;
    ctx.onstatechange = () => { changes++; };
    assert.equal(ctx.state, "running");
    await ctx.suspend();
    assert.deepEqual(last("pause").slice(1), [ctx._id, true]);
    assert.equal(ctx.state, "suspended");
    await ctx.resume();
    assert.deepEqual(last("pause").slice(1), [ctx._id, false]);
    await ctx.close();
    assert.equal(ctx.currentTime, 1.5);
    await assert.rejects(ctx.resume(), (e: any) => e.name === "InvalidStateError");
    await tick();
    assert.equal(changes, 3);
  });
});

describe("decodeAudioData", () => {
  it("resolves an AudioBuffer whose samples are read from native on first use", async () => {
    const ctx = new AudioContext();
    const data = new Uint8Array([1, 2, 3, 4]).buffer;
    let cb: any = null;
    const p = ctx.decodeAudioData(data, (b: any) => { cb = b; });
    assert.equal(data.byteLength, 0, "the page's ArrayBuffer is detached");
    const d = decodes.at(-1)!;
    assert.deepEqual(Array.from(new Uint8Array(d.data)), [1, 2, 3, 4]);
    stores.set(555, { rate: 48000, len: 3, channels: [null, null] });
    d.f(555, 2, 3, 48000);
    const b = await p;
    assert.equal(cb, b);
    assert.ok(b instanceof AudioBuffer);
    assert.deepEqual([b.length, b.numberOfChannels], [3, 2]);
    // a source copies nothing for an untouched decoded buffer...
    const stores0 = count("store");
    const s = ctx.createBufferSource();
    s.buffer = b;
    s.start();
    assert.equal(count("store"), stores0);
    assert.deepEqual(last("setBuffer"), ["setBuffer", s._id, 555]);
    // ... its JS arrays are made on first use ...
    const reads = count("read");
    assert.ok(Math.abs(b.getChannelData(1)[1] - 1.1) < 1e-6);
    assert.equal(count("read"), reads + 1);
    // ... and once changed, the next start sends the changed channel; the untouched one (null) keeps the decoded samples
    const s2 = ctx.createBufferSource();
    s2.buffer = b;
    s2.start();
    assert.equal(count("store"), stores0 + 1);
    assert.deepEqual(last("store"), ["store", 555, [null, [1, 1.100000023841858, 1.2000000476837158]]]);
  });

  it("rejects bad input with the spec's errors and calls the error callback", async () => {
    const ctx = new AudioContext();
    const errs: string[] = [];
    const data = new ArrayBuffer(8);
    const p = ctx.decodeAudioData(data, null, (e: any) => { errs.push(e.name); });
    decodes.at(-1)!.f(0, "unsupported audio format");
    await assert.rejects(p, (e: any) => e.name === "EncodingError" && /unsupported audio format/.test(e.message));
    assert.deepEqual(errs, ["EncodingError"]);
    // detached by the first call
    await assert.rejects(ctx.decodeAudioData(data, null, (e: any) => { errs.push(e.name); }), (e: any) => e.name === "DataCloneError");
    await tick();
    assert.deepEqual(errs, ["EncodingError", "DataCloneError"]);
    await assert.rejects(ctx.decodeAudioData("nope" as any), TypeError);
  });
});
