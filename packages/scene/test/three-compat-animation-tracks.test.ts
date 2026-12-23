// three.js r188 parity of the animation port, differentially (three-compat-animation-harness.test.ts): the keyframe
// tracks and the interpolants. Every track type under every interpolation it takes (and the ones it refuses), played
// by a mixer and evaluated directly; the interval search of an interpolant under times asked for in any order; the
// endings of the cubic one; Bezier tangents.
import { bool, clip, col, differential, num, prng, quat, str, summary, turns, vec, type Tracer } from "./three-compat-animation-harness.test.ts";

const MODES = ["InterpolateDiscrete", "InterpolateLinear", "InterpolateSmooth", "InterpolateBezier"] as const;
const DT = [0, 0.1, 0.25, 0.016, 0.3, 0, 0.334, 0.05, 0.2, 0.4, 0.033, 0.15, 0.6, 0.1, 0.1, 0.25, 0.3, 0.9, 1.7];

/** Uneven key times (two of them equal), over 2 s. */
const TIMES = [0, 0.3, 0.3, 0.8, 1.1, 1.6, 2];

function describe(track: any): unknown {
  const interpolant = track.createInterpolant();
  return {
    class: track.constructor.name, name: track.name, ValueTypeName: track.ValueTypeName, TimeBufferType: track.TimeBufferType.name, ValueBufferType: track.ValueBufferType.name,
    DefaultInterpolation: track.DefaultInterpolation, interpolation: track.getInterpolation(), valueSize: track.getValueSize(),
    times: [track.times.constructor.name, ...track.times], values: [track.values.constructor.name, ...track.values],
    interpolant: [interpolant.constructor.name, interpolant.resultBuffer.constructor.name, interpolant.resultBuffer.length, interpolant.valueSize, interpolant.settings],
    factories: ["Discrete", "Linear", "Smooth", "Bezier"].map((m) => typeof track["InterpolantFactoryMethod" + m]),
  };
}

for (const mode of MODES) {
  differential(`every track type with ${mode}: what the track is, and a mixer playing it`, (t) => {
    const w = t.world();
    const m = t.N[mode];
    const k = TIMES.length;
    const wobble = (n: number, f: number) => Array.from({ length: n }, (_, i) => Math.sin(i * f) * 1.5 + 0.25 * i);
    const tracks = [
      vec(t, "hips.position", TIMES, wobble(3 * k, 0.9), m),
      vec(t, "head.scale", TIMES, wobble(3 * k, 1.7).map((v) => 1 + 0.2 * v), m),
      quat(t, "spine.quaternion", TIMES, turns([0.2, 1, -0.4], wobble(k, 2.3)), m),
      quat(t, "hips.quaternion", TIMES, [...turns([1, 0, 0], wobble(k - 2, 1.1)), -0.5, -0.5, -0.5, -0.5, 0, 0, 0, -1], m),
      num(t, "body.material.opacity", TIMES, wobble(k, 0.6), m),
      num(t, "lamp.intensity", TIMES, wobble(k, 1.3).map((v) => v * v), m),
      num(t, "head.rotation[y]", TIMES, wobble(k, 0.4), m),
      col(t, "body.material.color", TIMES, wobble(3 * k, 0.37).map(Math.abs), m),
      col(t, "lamp.color", TIMES, wobble(3 * k, 2.9).map(Math.abs), m),
      vec(t, "sign.values", TIMES, wobble(3 * k, 0.21), m),
      num(t, "sign.values[1]", TIMES, wobble(k, 3.1), m),
      num(t, "face.morphTargetInfluences[blink]", TIMES, wobble(k, 0.77), m),
      num(t, "face.morphTargetInfluences[1]", TIMES, wobble(k, 1.77), m),
    ];
    // (the same interpolation asked of a boolean and a string track, through setInterpolation: they take discrete only)
    const flags = bool(t, "prop.visible", TIMES, [true, false, false, true, true, false, true]);
    const words = str(t, "sign.text", TIMES, ["a", "b", "c", "d", "e", "f", "g"]);
    t.note("setInterpolation on a boolean track returns the track", flags.setInterpolation(m) === flags);
    words.setInterpolation(m);
    tracks.push(flags, words);
    for (const track of tracks) t.note(track.name, describe(track));
    const mixer = t.mixer(w.root);
    const a = t.action("a", mixer.clipAction(clip(t, mode, tracks)));
    a.play();
    t.run(mixer, DT);
    a.timeScale = -1.3;
    t.run(mixer, DT.slice(0, 12));
    a.setLoop(t.N.LoopPingPong, Infinity);
    a.timeScale = 1;
    t.run(mixer, DT.slice(0, 12));
  });
}

differential("setInterpolation after construction, and an interpolation that is not one", (t) => {
  const track = vec(t, ".position", [0, 1], [0, 0, 0, 1, 1, 1]);
  const answers = [];
  for (const mode of [t.N.InterpolateSmooth, t.N.InterpolateDiscrete, t.N.InterpolateBezier, 1234, undefined, t.N.InterpolateLinear]) {
    answers.push([track.setInterpolation(mode) === track, track.getInterpolation(), track.createInterpolant().constructor.name]);
  }
  t.note("a vector track", answers);
  const q = quat(t, ".quaternion", [0, 1], [0, 0, 0, 1, 1, 0, 0, 0]);
  t.note("a quaternion track refuses smooth and keeps what it had", [q.setInterpolation(t.N.InterpolateDiscrete).getInterpolation(), q.setInterpolation(t.N.InterpolateSmooth).getInterpolation(), q.createInterpolant().constructor.name]);
  // a track whose default interpolation it cannot make has nothing to fall back to
  const Odd: any = class Odd extends t.N.KeyframeTrack {};
  Odd.prototype.DefaultInterpolation = 4321;
  t.attempt("a track whose default is unsupported", () => new Odd("odd", [0], [0]));
  t.attempt("the same, asked for a supported one", () => new Odd("odd", [0], [0], t.N.InterpolateLinear).getInterpolation());
  // a track class of its own value type and buffers
  const Wide: any = class Wide extends t.N.KeyframeTrack {};
  Object.assign(Wide.prototype, { ValueTypeName: "vector", TimeBufferType: Float64Array, ValueBufferType: Float64Array, DefaultInterpolation: t.N.InterpolateSmooth });
  t.note("a subclass with Float64Array buffers", describe(new Wide("wide", [0, 0.1, 0.7], [1, 2, 3, 4, 5, 6])));
}, { still: true });

differential("an interpolant asked for times in any order: the cached interval, the scans either way, the binary search, both ends", (t) => {
  const N = t.N;
  const random = prng(7);
  const n = 40;
  const times = new Float32Array(n), values = new Float32Array(n * 3), turnsAt = [];
  for (let i = 0, at = 0; i < n; i++) {
    times[i] = at;
    at += i % 9 === 4 ? 0 : 0.05 + random() * 0.4;
    for (let c = 0; c < 3; c++) values[i * 3 + c] = random() * 10 - 5;
    turnsAt.push(random() * 20);
  }
  const quats = new Float32Array(turns([0.3, -1, 0.5], turnsAt));
  const end = times[n - 1];
  const asked: number[] = [-1, 0, end, end + 1, end / 2, times[3], times[5], times[4], -0, NaN, Infinity, -Infinity, end, 0, times[n - 2], times[1], times[0]];
  for (let i = 0; i < 400; i++) {
    const kind = random();
    const last = asked[asked.length - 1];
    asked.push(kind < 0.4 ? last + (random() - 0.4) * 0.3 : kind < 0.7 ? random() * end : kind < 0.8 ? times[Math.floor(random() * n)] : kind < 0.9 ? last : (random() - 0.5) * 3 * end);
  }
  const settings = [null, { endingStart: N.ZeroSlopeEnding, endingEnd: N.WrapAroundEnding }, { endingStart: N.WrapAroundEnding, endingEnd: N.ZeroCurvatureEnding }, { endingStart: N.ZeroCurvatureEnding, endingEnd: N.ZeroSlopeEnding }, { endingStart: N.WrapAroundEnding, endingEnd: N.WrapAroundEnding }, {}];
  const made: Array<[string, any]> = [
    ["discrete", new N.DiscreteInterpolant(times, values, 3)],
    ["linear", new N.LinearInterpolant(times, values, 3)],
    ["linear into a given buffer", new N.LinearInterpolant(times, values, 3, new Float64Array(5))],
    ["quaternion", new N.QuaternionLinearInterpolant(times, quats, 4)],
    ["two quaternions a key", new N.QuaternionLinearInterpolant(times.subarray(0, 20), quats, 8)],
    ["bezier without tangents", new N.BezierInterpolant(times, values, 3)],
    ...settings.map((s, i): [string, any] => {
      const cubic = new N.CubicInterpolant(times, values, 3);
      cubic.settings = s;
      return ["cubic, settings " + i, cubic];
    }),
    // (key times in doubles that do not begin at zero: the endings' arithmetic is not exact there)
    ...settings.map((s, i): [string, any] => {
      const cubic = new N.CubicInterpolant(Float64Array.from(times, (at, k) => 0.1 + at * 1.1 + k / 3), Float64Array.from(values, (v) => v / 3), 3);
      cubic.settings = s;
      return ["cubic over doubles, settings " + i, cubic];
    }),
    ["cubic of two keys", new N.CubicInterpolant(times.subarray(0, 2), values, 3)],
    ["one key", new N.LinearInterpolant(times.subarray(0, 1), values, 3)],
    ["plain arrays", new N.LinearInterpolant([0, 1, 2], [5, 6, 9], 1)],
    ["strings, discrete", new N.DiscreteInterpolant([0, 1, 2], ["a", "b", "c"], 1)],
  ];
  for (const [name, interpolant] of made) {
    const scale = name.startsWith("cubic over doubles") ? (0.1 + end * 1.1 + (n - 1) / 3) / end : 1;
    t.note(name, [interpolant.resultBuffer.constructor.name, interpolant.valueSize, interpolant._cachedIndex, interpolant.settings, interpolant.DefaultSettings_, interpolant.getSettings_() === (interpolant.settings || interpolant.DefaultSettings_)]);
    const results = [];
    for (const at of asked) {
      const result = interpolant.evaluate(at * scale);
      results.push([result === interpolant.resultBuffer, interpolant._cachedIndex, ...result]);
    }
    t.note(name + ", evaluated", results);
    if (name.startsWith("cubic")) t.note(name + ", weights", [interpolant._weightPrev, interpolant._weightNext, interpolant._offsetPrev, interpolant._offsetNext]);
  }
  t.attempt("the base class cannot interpolate", () => new N.Interpolant([0, 1], [0, 1], 1).evaluate(0.5));
  t.note("the base class at a key it need not interpolate for", [...new N.Interpolant([0, 1], [3, 4], 1).evaluate(2)]);
}, { still: true });

differential("the cubic interpolant's endings, each kind at each end, over key times in doubles", (t) => {
  const N = t.N;
  const random = prng(23);
  const endings = [N.ZeroCurvatureEnding, N.ZeroSlopeEnding, N.WrapAroundEnding];
  const out = [];
  for (let round = 0; round < 12; round++) {
    const n = 2 + (round % 4);
    const times = new Float64Array(n), values = new Float64Array(n * 2);
    for (let i = 0, at = random() * 3; i < n; i++, at += 0.01 + random() * (round % 2 ? 0.2 : 5)) times[i] = at;
    for (let i = 0; i < values.length; i++) values[i] = random() * 6 - 3;
    for (const endingStart of endings) {
      for (const endingEnd of endings) {
        const cubic = new N.CubicInterpolant(times, values, 2);
        cubic.settings = { endingStart, endingEnd };
        const row = [];
        for (let i = 0; i < n - 1; i++) {
          for (const f of [0.03, 0.5, 0.97]) row.push(...cubic.evaluate(times[i] + (times[i + 1] - times[i]) * f), cubic._weightPrev, cubic._weightNext, cubic._offsetPrev, cubic._offsetNext);
        }
        // and backwards, so that every interval is entered from the other side too
        for (let i = n - 2; i >= 0; i--) row.push(...cubic.evaluate((times[i] + times[i + 1]) / 2), cubic._weightPrev, cubic._weightNext);
        out.push(row);
      }
    }
  }
  t.note("results", out);
}, { still: true });

differential("Bezier tangents: a track's settings reach its interpolant, are shifted, scaled, cloned and serialised with it", (t) => {
  const w = t.world();
  const N = t.N;
  const track = num(t, "lamp.intensity", [0, 1, 2.5], [1, 4, 2], N.InterpolateBezier);
  track.settings = { inTangents: new Float32Array([-0.3, 1, 0.6, 5, 2, 2.5]), outTangents: new Float32Array([0.4, 0.5, 1.5, 3, 3, 2]) };
  const wide = vec(t, "hips.position", [0, 1, 2.5], [0, 0, 0, 1, 2, 3, -1, 0, 4], N.InterpolateBezier);
  wide.settings = {
    inTangents: [-0.2, 0, -0.2, 0, -0.2, 0, 0.5, 1, 0.75, 2.5, 0.9, 3.5, 2, -1, 2.2, 0, 1.2, 4],
    outTangents: [0.3, 0, 0.5, 0.5, 0.25, -1, 1.5, 1, 1.2, 1, 2, 2, 3, -1, 3, 0, 3, 4],
  };
  const flat = num(t, "body.material.opacity", [0, 1, 2.5], [0.2, 1, 0.4], N.InterpolateBezier);
  const tangents = (k: any) => (k.settings ? [k.settings.inTangents.constructor.name, ...k.settings.inTangents, k.settings.outTangents.constructor.name, ...k.settings.outTangents] : null);
  const interpolant = track.createInterpolant();
  t.note("the interpolant has the track's tangents", [interpolant.inTangents === track.settings.inTangents, interpolant.outTangents === track.settings.outTangents, flat.createInterpolant().inTangents]);
  const samples = [];
  for (let at = -0.25; at < 2.8; at += 0.07) samples.push([...interpolant.evaluate(at), ...wide.createInterpolant().evaluate(at)]);
  t.note("evaluated", samples);
  const mixer = t.mixer(w.root);
  const a = t.action("a", mixer.clipAction(clip(t, "bezier", [track, wide, flat])));
  a.play();
  t.run(mixer, DT);
  const copy = track.clone();
  t.note("a clone has its own tangents", [copy.settings.inTangents !== track.settings.inTangents, tangents(copy), copy.getInterpolation()]);
  copy.shift(0.5).scale(2);
  wide.shift(-1).scale(0.5).shift(0).scale(1);
  t.note("shifted and scaled", [[...copy.times], tangents(copy), [...wide.times], tangents(wide), tangents(track)]);
  const json = N.KeyframeTrack.toJSON(copy);
  t.note("serialised", json);
  const back = N.AnimationClip.parse({ name: "back", duration: -1, tracks: [json, N.KeyframeTrack.toJSON(flat), N.KeyframeTrack.toJSON(wide)] });
  t.note("parsed", back.tracks.map((k: any) => [describe(k), tangents(k)]));
  t.note("hasTangents", [undefined, {}, { inTangents: [] }, { inTangents: [], outTangents: [] }].map((s) => N.AnimationUtils.hasTangents(s)));
  // a track with only one of the two kinds of tangents: its interpolant falls back to linear
  const half = num(t, "lamp.intensity", [0, 1], [0, 10], N.InterpolateBezier);
  half.settings = { inTangents: [0, 0, 1, 1] };
  t.note("half the tangents", [...half.createInterpolant().evaluate(0.25), tangents(half.clone()), N.KeyframeTrack.toJSON(half).settings]);
});

differential("a track's interpolation kept by clone, optimize and trim; value sizes that are not whole", (t) => {
  const N = t.N;
  const out = [];
  for (const mode of [N.InterpolateDiscrete, N.InterpolateLinear, N.InterpolateSmooth]) {
    const track = vec(t, ".position", [0, 1, 2, 3, 4, 5, 6], [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0], mode);
    const copy = track.clone();
    out.push([describe(copy), describe(copy.optimize()), describe(copy.trim(0.5, 4.5)), describe(copy.trim(10, 20)), describe(copy.shift(-3).scale(-2)), describe(track)]);
  }
  t.note("clone / optimize / trim / shift / scale", out);
  const ragged = num(t, ".x", [0, 1, 2], [1, 2, 3, 4]);
  t.note("four values for three keys", [ragged.getValueSize(), ragged.validate()]);
}, { still: true });

summary();
