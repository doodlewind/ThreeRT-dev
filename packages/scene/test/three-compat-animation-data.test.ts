// three.js r188 parity of the animation port, differentially (three-compat-animation-harness.test.ts): everything
// that is not playback. Track names taken apart, node names and nodes found; clips to JSON and back, cloned,
// optimized, trimmed, validated; what a track refuses at construction; AnimationUtils; clips from morph target
// sequences; the constants; Clock and Timer on a scripted `performance.now`; EventDispatcher.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bool, clip, col, differential, num, prng, quat, RT, str, summary, THREE, turns, vec, type Tracer } from "./three-compat-animation-harness.test.ts";

function describeTrack(k: any): unknown {
  return {
    class: k.constructor.name, name: k.name, type: k.ValueTypeName, interpolation: k.getInterpolation(), valueSize: k.getValueSize(),
    times: [k.times.constructor.name, ...k.times], values: [k.values.constructor.name, ...k.values],
    settings: k.settings === undefined ? null : [k.settings.inTangents.constructor.name, ...k.settings.inTangents, k.settings.outTangents.constructor.name, ...k.settings.outTangents],
  };
}
function describeClip(c: any): unknown {
  return { class: c.constructor.name, name: c.name, duration: c.duration, blendMode: c.blendMode, userData: JSON.stringify(c.userData), uuid: [typeof c.uuid, c.uuid.length], tracks: c.tracks.map(describeTrack) };
}

test("the constants are three.js's, under three.js's names", () => {
  const names = ["LoopOnce", "LoopRepeat", "LoopPingPong", "InterpolateDiscrete", "InterpolateLinear", "InterpolateSmooth", "InterpolateBezier", "ZeroCurvatureEnding", "ZeroSlopeEnding", "WrapAroundEnding", "NormalAnimationBlendMode", "AdditiveAnimationBlendMode"];
  for (const name of names) {
    assert.equal(typeof THREE[name], "number", `three.js r188 has ${name}`);
    assert.equal(RT[name], THREE[name], name);
  }
});

test("every class is exported under three.js's name, with three.js's members", () => {
  const names = ["AnimationMixer", "AnimationAction", "AnimationClip", "AnimationObjectGroup", "AnimationUtils", "KeyframeTrack", "BooleanKeyframeTrack", "ColorKeyframeTrack", "NumberKeyframeTrack", "QuaternionKeyframeTrack", "StringKeyframeTrack", "VectorKeyframeTrack", "PropertyBinding", "PropertyMixer", "Interpolant", "DiscreteInterpolant", "LinearInterpolant", "CubicInterpolant", "QuaternionLinearInterpolant", "BezierInterpolant", "Clock", "Timer", "EventDispatcher"];
  const members = (C: any) => {
    const own = (o: any) => Object.getOwnPropertyNames(o).filter((k) => !["length", "name", "prototype", "constructor"].includes(k)).sort();
    return { static: own(C), prototype: own(C.prototype), extends: Object.getPrototypeOf(C.prototype)?.constructor.name, name: C.name, arity: C.length };
  };
  // What this package's module has beyond three.js's: the methods by which a root that samples its own clips (a
  // `GLTFModel`: animation.ts `ClipHost`) is handed a mixer's actions. Everything else is three.js's, name for name.
  const ADDED: Record<string, string[]> = { AnimationAction: ["_unhost"], AnimationMixer: ["_giveLayers", "_unhostScripted"] };
  for (const name of names) {
    assert.equal(typeof THREE[name], "function", `three.js r188 has ${name}`);
    assert.equal(typeof RT[name], "function", `${name} is exported`);
    const ours = members(RT[name]);
    for (const added of ADDED[name] ?? []) assert.ok(ours.prototype.includes(added), `${name}.${added}`);
    ours.prototype = ours.prototype.filter((k: string) => !(ADDED[name] ?? []).includes(k));
    assert.deepEqual(ours, members(THREE[name]), name);
  }
  assert.deepEqual(Object.getOwnPropertyNames(RT.PropertyBinding.Composite.prototype).sort(), Object.getOwnPropertyNames(THREE.PropertyBinding.Composite.prototype).sort());
  // the two flat quaternion operations the port needed of this package's Quaternion
  assert.equal(typeof RT.Quaternion.slerpFlat, "function");
  assert.equal(typeof RT.Quaternion.multiplyQuaternionsFlat, "function");
});

const TRACK_NAMES = [
  ".position", "hips.position", ".material.opacity", "body.material.opacity", ".materials[0].opacity", "mesh.materials[1].color[r]", ".bones[hand].position", "rig.bones[2].quaternion[w]",
  ".morphTargetInfluences[smile]", "face.morphTargetInfluences[0]", ".map.offset", "mesh.map.repeat[x]", "a/b/c/node.property", "dir:node.prop", "a:b/c.d[1]", "node.with.dots.position",
  "node.material.map.offset", "node.bones.position", "node.material", ".material", "x.y", ".x[y].z[w]", "node.object[key with spaces].prop[idx]", "名前.位置", "nöde-1_2.prøp", "some uuid-1234.scale",
  ".rotation[x]", "a.b[c]", "a.b[[c]]", "a.b[c].d[e][f]", ".a[].b", ".a[b].c[]", "position", "", ".", "..", "node.", ".[x]", "a/b", "a:b", "a.b:c", "a.b/c", "a[b].c", "a.b]c", "[a].b", "a..b", "...a", "/a.b", "a/.b", "a b.c d",
  "-1.position", "0.x", ".0", "node.materials.x", "node.map.x", "node.material.materials[0].x", "x.bones", "bones.map", "material.materials", ".userData.speed", "root.child.grandchild.userData.value[3]",
];

differential("PropertyBinding.parseTrackName over a table of names, and what it throws for the ones it cannot parse", (t) => {
  for (const name of TRACK_NAMES) {
    try {
      const p = t.N.PropertyBinding.parseTrackName(name);
      t.note(JSON.stringify(name), { keys: Object.keys(p), nodeName: p.nodeName, objectName: p.objectName, objectIndex: p.objectIndex, propertyName: p.propertyName, propertyIndex: p.propertyIndex });
    } catch (e) {
      t.note(JSON.stringify(name), "throws " + (e as Error).message);
    }
  }
  t.attempt("not a string", () => t.N.PropertyBinding.parseTrackName(undefined));
}, { still: true });

differential("PropertyBinding.sanitizeNodeName, findNode, and a binding used on its own", (t) => {
  const P = t.N.PropertyBinding;
  t.note("sanitizeNodeName", ["plain", "with space", " two  spaces\ttab\nline ", "a.b", "a[0]", "a:b/c", "[].:/", "mixamorig:Hips", "名前 一", "", "a b", "--__"].map((n) => P.sanitizeNodeName(n)));
  const w = t.world();
  const found = (root: any, name: any) => {
    const node = P.findNode(root, name);
    return node === null ? null : node === root ? "(the root)" : node.name;
  };
  t.note("findNode", [undefined, "", ".", -1, "root", "hips", "spine", "head", "body", "sign", "meter", "nobody", "duck-sign", "Hips", 0].map((name) => [String(name), found(w.root, name), found(w.spine, name), found(w.rig, name), found(w.sign, name)]));
  t.note("findNode among bones before children", [found(w.rig, "foreArm"), found(w.rig, "upperArm"), found({ name: "x", skeleton: w.rig.skeleton, children: [{ name: "hand", children: [] }, { name: "toe", children: [] }] }, "hand") === "hand", found({ name: "x", skeleton: w.rig.skeleton, children: [{ name: "toe", children: [] }] }, "toe")]);
  t.attempt("findNode in a root without children or name", () => P.findNode({}, "a"));
  // a binding by itself: unbound until first used, then bound to what the path names
  const state = (b: any) => [b.path, b.node ? b.node.name : b.node, b.rootNode === w.root, b.getValue.name, b.setValue.name, b.parsedPath.propertyName, b.targetObject === undefined ? "none" : b.targetObject === b.node, b.propertyName, b.propertyIndex, b.resolvedProperty === undefined];
  const out: unknown[] = [];
  for (const path of ["hips.position", "spine.quaternion", "body.material.opacity", "body.material.color", "prop.visible", "sign.values", "sign.values[1]", "face.morphTargetInfluences[frown]", "sign.text", "lamp.intensity", "head.rotation[z]", "nobody.x", "hips.nothing"]) {
    const b = new P(w.root, path);
    const before = state(b);
    const buffer = [-1, -1, -1, -1, -1, -1];
    b.getValue(buffer, 1);
    const read = buffer.slice();
    b.setValue(typeof read[1] === "number" ? [0, 0.25, 0.5, 0.75, 1, 0] : read, 1);
    const written = state(b);
    b.unbind();
    out.push([before, read, written, state(b), b.BindingType, b.Versioning, b.GetterByBindingType.map((f: any) => f.name), b.SetterByBindingTypeAndVersioning.map((row: any) => row.map((f: any) => f.name))]);
  }
  t.note("bindings", out);
  t.snap("what the bindings wrote");
  t.attempt("a binding with a parsed path given", () => new P(w.root, "anything at all", P.parseTrackName("hips.position")).node.name);
  t.attempt("a binding of a path that does not parse", () => new P(w.root, "nonsense"));
}, { still: true });

differential("Quaternion.slerpFlat and multiplyQuaternionsFlat: every branch, at and around the small-angle threshold, in place", (t) => {
  const Q = t.N.Quaternion;
  const random = prng(11);
  const r = () => random() * 2 - 1;
  const pairs: number[][][] = [
    [[0, 0, 0, 1], [0, 0, 0, 1]], [[0, 0, 0, 1], [0, 0, 0, -1]], [[0, 0, 0, 1], [1, 0, 0, 0]], [[0, 0, 0, 0], [0, 0, 0, 0]], [[0, 0, 0, 0], [1, 2, 3, 4]], [[-0, 0, -0, 1], [0, -0, 0, 1]],
    // a dot product of exactly 0.9995, and its neighbours
    [[0, 0, 0, 1], [0.03, 0, 0, 0.9995]], [[0, 0, 0, 1], [0.03, 0, 0, 0.9995000000000001]], [[0, 0, 0, 1], [0.03, 0, 0, 0.9994999999999999]], [[0, 0, 0, -1], [0.03, 0, 0, 0.9995]], [[0, 0, 0, 1], [0, 0, 0, 1.5]],
    [[NaN, 0, 0, 1], [0, 0, 0, 1]], [[0, 0, 0, Infinity], [0, 0, 0, 1]],
  ];
  for (let i = 0; i < 300; i++) {
    const a = [r(), r(), r(), r()];
    pairs.push([a, i % 3 === 0 ? a.map((v) => v + r() * 0.01) : i % 7 === 0 ? a.map((v) => -v + r() * 0.01) : [r(), r(), r(), r()]]);
  }
  const out = [];
  for (const [a, b] of pairs) {
    for (const at of [0, 1, 0.5, 0.25, 0.999, 1e-9, -0.5, 1.5, random()]) {
      const dst = [7, 7, 7, 7, 7, 7], shared = new Float64Array([9, ...a, ...b, 9]), product = new Float32Array(5);
      const returned = Q.slerpFlat(dst, 1, [5, 5, ...a], 2, b, 0, at);
      Q.slerpFlat(shared, 1, shared, 1, shared, 5, at);
      out.push([returned, ...dst, ...shared, Q.multiplyQuaternionsFlat(product, 1, a, 0, b, 0) === product, ...product]);
    }
    const inPlace = [...a, ...b];
    Q.multiplyQuaternionsFlat(inPlace, 0, inPlace, 0, inPlace, 4);
    out.push(inPlace);
  }
  t.note("results", out);
}, { still: true });

/** A clip with one track of every type, some with their own interpolation. */
function everything(t: Tracer): any {
  const N = t.N;
  const c = clip(t, "everything", [
    vec(t, "hips.position", [0, 0.5, 1], [0, 0, 0, 1, 2, 3, 4, 5, 6]),
    vec(t, "head.scale", [0, 1, 2], [1, 1, 1, 2, 2, 2, 1, 1, 1], N.InterpolateSmooth),
    quat(t, "spine.quaternion", [0, 1.5], turns([0, 1, 0], [0, 2])),
    quat(t, "hips.quaternion", [0, 1.5], turns([1, 0, 0], [0, 1]), N.InterpolateDiscrete),
    num(t, "lamp.intensity", [0, 0.25, 3], [1, 2, 3], N.InterpolateDiscrete),
    num(t, "body.material.opacity", [0, 3], [0, 1], N.InterpolateBezier),
    col(t, "body.material.color", [0, 3], [1, 0, 0, 0, 0, 1]),
    bool(t, "prop.visible", [0, 1, 2], [true, false, true]),
    str(t, "sign.text", [0, 1, 2], ["a", "b", "c"]),
  ]);
  c.tracks[5].settings = { inTangents: new Float32Array([-1, 0, 2, 1]), outTangents: new Float32Array([1, 0, 4, 1]) };
  c.userData = { speed: 2, tags: ["loop"], nested: { a: null } };
  return c;
}

differential("AnimationClip: toJSON, parse of it, clone; and what a JSON clip may leave out", (t) => {
  const A = t.N.AnimationClip;
  const c = everything(t);
  t.note("the clip", describeClip(c));
  const json = A.toJSON(c);
  t.note("toJSON", { ...json, uuid: json.uuid === c.uuid });
  t.note("the method is the static one", JSON.stringify(c.toJSON()) === JSON.stringify(json));
  const text = JSON.stringify(json);
  const back = A.parse(JSON.parse(text));
  t.note("parsed", [describeClip(back), back.uuid === c.uuid, back instanceof A]);
  t.note("parsed again from its own JSON", JSON.stringify(back.toJSON()) === text);
  const copy = c.clone();
  t.note("clone", [describeClip(copy), copy.uuid !== c.uuid, copy.tracks[0] !== c.tracks[0], copy.tracks[0].times !== c.tracks[0].times, copy.userData !== c.userData, copy.userData.nested !== c.userData.nested]);
  // the fps of the old format scales the times; a blend mode and user data carry over; keys in the oldest format
  const legacy = A.parse({ name: "legacy", duration: -1, fps: 30, blendMode: t.N.AdditiveAnimationBlendMode, uuid: "given", userData: '{"a":1}', tracks: [
    { name: ".position", type: "vector3", times: [0, 15, 30], values: [0, 0, 0, 1, 1, 1, 2, 2, 2] },
    { name: ".scale", type: "Vector", keys: [{ time: 0, value: [1, 1, 1] }, { time: 10 }, { time: 20, value: [2, 2, 2] }] },
    { name: ".opacity", type: "FLOAT", keys: [{ time: 0, value: 1 }, { time: 30, value: 0 }], interpolation: t.N.InterpolateDiscrete },
    { name: ".visible", type: "bool", times: [0, 30], values: [true, false] },
    { name: ".flag", type: "boolean", times: [0], values: [false] },
    { name: ".text", type: "string", times: [0, 30], values: ["a", "b"] },
    { name: ".quaternion", type: "quaternion", keys: [{ time: 0, value: { toArray: (a: number[], o: number) => a.splice(o, 0, 0, 0, 0, 1) } }, { time: 30, value: { toArray: (a: number[], o: number) => a.splice(o, 0, 1, 0, 0, 0) } }] },
    { name: ".color", type: "color", times: [0], values: [1, 0, 0] },
    { name: ".n", type: "number", times: [0], values: [1] }, { name: ".d", type: "double", times: [0], values: [1] }, { name: ".s", type: "scalar", times: [0], values: [1] }, { name: ".i", type: "integer", times: [0], values: [1] },
    { name: ".v2", type: "vector2", times: [0], values: [1, 2] }, { name: ".v4", type: "vector4", times: [0], values: [1, 2, 3, 4] },
  ] });
  t.note("an old-format clip", describeClip(legacy));
  t.attempt("a track without a type", () => A.parse({ name: "x", tracks: [{ name: ".a", times: [0], values: [0] }] }));
  t.attempt("a track of an unknown type", () => A.parse({ name: "x", tracks: [{ name: ".a", type: "matrix", times: [0], values: [0] }] }));
  t.attempt("a track with keys but no values", () => A.parse({ name: "x", tracks: [{ name: ".a", type: "number", keys: [{ time: 0 }, { time: 1 }] }] }));
  t.note("no tracks", describeClip(A.parse({ name: "empty", tracks: [], uuid: "u" })));
  // a track class with a toJSON of its own, and a parse of its own on the class a type name stands for
  const Custom: any = class Custom extends t.N.NumberKeyframeTrack {
    static toJSON(track: any) {
      return { name: track.name, custom: [...track.values] };
    }
  };
  t.note("a static toJSON on a track class", [t.N.KeyframeTrack.toJSON(new Custom(".c", [0, 1], [5, 6])), A.toJSON(clip(t, "custom", [new Custom(".c", [0], [7]), num(t, ".n", [0], [8])])).tracks]);
  t.N.VectorKeyframeTrack.parse = (j: any) => new t.N.VectorKeyframeTrack(j.name + ", parsed by the class", [0, 1], [...j.values, ...j.values]);
  try {
    t.note("a static parse on a track class", describeClip(A.parse({ name: "p", uuid: "p", fps: 2, tracks: [{ name: ".v", type: "vector3", times: [5], values: [1, 2, 3] }, { name: ".n", type: "number", times: [4], values: [1] }] })));
  } finally {
    delete t.N.VectorKeyframeTrack.parse;
  }
  // a subclass comes back from clone, and from its own static parse
  const Mine: any = class Mine extends A {};
  const mine = new Mine("mine", 3, [num(t, ".x", [0, 1], [0, 1])]);
  t.note("a subclass", [mine.clone() instanceof Mine, Mine.parse(mine.toJSON()) instanceof Mine, describeClip(mine.clone())]);
}, { still: true });

differential("AnimationClip: its constructor, resetDuration, trim, optimize and validate", (t) => {
  const N = t.N;
  t.note("defaults", describeClip(new N.AnimationClip()));
  t.note("a given duration is kept", [new N.AnimationClip("d", 5, [num(t, ".x", [0, 1], [0, 1])]).duration, new N.AnimationClip("d", 0, [num(t, ".x", [0, 1], [0, 1])]).duration, new N.AnimationClip("d", -0.5, [num(t, ".x", [0, 1], [0, 1])]).duration, new N.AnimationClip("d", undefined, [num(t, ".x", [0.5, 7.25], [0, 1])]).duration]);
  const c = everything(t);
  c.tracks.push(num(t, ".redundant", [0, 1, 1, 2, 3, 4, 4, 5, 6, 7], [0, 0, 0, 0, 1, 1, 1, 1, 0, 0]));
  c.duration = 1.25;
  t.note("trim to the duration", [c.trim() === c, describeClip(c)]);
  t.note("resetDuration", [c.resetDuration() === c, c.duration]);
  t.note("optimize", [c.optimize() === c, describeClip(c)]);
  t.note("validate", c.validate());
  const bad = clip(t, "bad", [num(t, ".ok", [0, 1], [0, 1]), num(t, ".nan", [0, 1], [0, NaN]), num(t, ".never checked", [1, 0], [0, 1])]);
  t.note("validate stops at the first bad track", bad.validate());
  t.note("an empty clip is valid", [new N.AnimationClip("e", -1, []).validate(), new N.AnimationClip("e", -1, []).trim().optimize().resetDuration().duration]);
}, { still: true });

differential("KeyframeTrack: what it throws at construction, and validate's verdicts and messages", (t) => {
  const N = t.N;
  t.attempt("no name", () => new N.KeyframeTrack(undefined, [0], [0]));
  t.attempt("no times", () => new N.NumberKeyframeTrack(".x", undefined, [0]));
  t.attempt("empty times", () => new N.VectorKeyframeTrack(".x", [], []));
  t.attempt("no values: made", () => new N.NumberKeyframeTrack(".x", [0], undefined).values);
  t.attempt("no values: validated", () => new N.NumberKeyframeTrack(".x", [0], undefined).validate());
  t.attempt("the base class can be made", () => JSON.stringify(describeTrack(new N.KeyframeTrack(".x", [0, 1], [1, 2]))));
  t.attempt("an unknown interpolation falls back", () => new N.NumberKeyframeTrack(".x", [0], [0], 99).getInterpolation());
  t.attempt("smooth on a string track falls back", () => new N.StringKeyframeTrack(".x", [0], ["a"], N.InterpolateSmooth).getInterpolation());
  const cases: Array<[string, any]> = [
    ["fine", num(t, ".x", [0, 1, 2], [0, 1, 2])],
    ["times out of order", num(t, ".x", [0, 2, 1], [0, 1, 2])],
    ["equal times are in order", num(t, ".x", [0, 1, 1], [0, 1, 2])],
    ["a NaN time", num(t, ".x", [0, NaN, 1], [0, 1, 2])],
    ["a NaN value", vec(t, ".x", [0, 1], [0, 1, 2, 3, NaN, 5])],
    ["an infinite value", num(t, ".x", [0, 1], [0, Infinity])],
    ["a value size that is not whole", vec(t, ".x", [0, 1, 2], [0, 1, 2, 3])],
    ["both a bad size and bad times", vec(t, ".x", [2, 1, 0], [0, 1, 2, 3])],
    ["strings are not checked", str(t, ".x", [0, 1], ["a", NaN as any])],
    ["booleans are not checked", bool(t, ".x", [0, 1], [true, undefined as any])],
    ["no values at all", Object.assign(num(t, ".x", [0, 1], [0, 1]), { values: [] })],
  ];
  const emptied = num(t, ".x", [0], [0]);
  emptied.times = new Float32Array(0);
  cases.push(["emptied afterwards", emptied]);
  for (const [name, track] of cases) t.note(name, track.validate());
}, { still: true });

differential("KeyframeTrack: optimize, trim, shift and scale, on every buffer type", (t) => {
  const N = t.N;
  const tracks: Array<[string, any]> = [
    ["a plateau", num(t, ".x", [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], [0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0])],
    ["a plateau, smooth", num(t, ".x", [0, 1, 2, 3, 4, 5, 6], [0, 0, 0, 1, 1, 1, 0], N.InterpolateSmooth)],
    ["a plateau, discrete", num(t, ".x", [0, 1, 2, 3, 4, 5, 6], [0, 0, 0, 1, 1, 1, 0], N.InterpolateDiscrete)],
    ["keys at the same time", num(t, ".x", [0, 0, 1, 1, 1, 2, 3, 3], [5, 6, 7, 8, 9, 10, 11, 12])],
    ["keys at the same time, smooth", num(t, ".x", [0, 0, 1, 1, 1, 2, 3, 3], [5, 6, 7, 8, 9, 10, 11, 12], N.InterpolateSmooth)],
    ["vectors that differ in one component", vec(t, ".x", [0, 1, 2, 3, 4], [1, 1, 1, 1, 1, 1, 1, 1, 2, 1, 1, 1, 1, 1, 1])],
    ["quaternions", quat(t, ".q", [0, 1, 2, 3], [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0, 0])],
    ["booleans", bool(t, ".b", [0, 1, 2, 3, 4, 5], [true, true, true, false, false, true])],
    ["strings", str(t, ".s", [0, 1, 2, 3, 4], ["a", "a", "a", "b", "b"])],
    ["nothing to remove", num(t, ".x", [0, 1, 2], [0, 1, 0])],
    ["two keys", num(t, ".x", [0, 1], [3, 3])],
    ["one key", vec(t, ".x", [0.5], [1, 2, 3])],
    ["NaN is never equal", num(t, ".x", [0, 1, 2, 3], [NaN, NaN, NaN, NaN])],
    ["zeros of either sign are equal", num(t, ".x", [0, 1, 2, 3], [0, -0, 0, -0])],
  ];
  for (const [name, track] of tracks) {
    const times = track.times, values = track.values;
    const result = track.optimize();
    t.note(name, [result === track, describeTrack(track), track.times !== times, track.values !== values, [...times], [...values]]);
  }
  const trims: Array<[number, number]> = [[0, 100], [1, 3], [1.5, 2.5], [2, 2], [3, 1], [-5, -1], [50, 60], [0, 0], [4, 4], [-1, 0.5], [3.5, 9]];
  for (const make of [() => vec(t, ".v", [0, 1, 2, 3, 4], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]), () => str(t, ".s", [0, 1, 2, 3, 4], ["a", "b", "c", "d", "e"]), () => num(t, ".one", [2], [7])]) {
    t.note("trim", trims.map(([from, to]) => {
      const track = make(), times = track.times;
      return [from, to, track.trim(from, to) === track, track.times === times, describeTrack(track)];
    }));
  }
  const moved = [0, 1, -2.5, 0.1].flatMap((offset) => [1, 0.5, -1, 0, 3].map((scale) => {
    const track = num(t, ".x", [0, 0.1, 0.7, 1.9], [1, 2, 3, 4]), times = track.times;
    return [offset, scale, track.shift(offset) === track, track.scale(scale) === track, track.times === times, [...track.times]];
  }));
  t.note("shift then scale", moved);
}, { still: true });

differential("AnimationUtils: the array helpers", (t) => {
  const U = t.N.AnimationUtils;
  const kind = (a: any) => (a === null || a === undefined ? a : [a.constructor.name, ...a]);
  const list = [1, 2, 3], floats = new Float32Array([1.5, 2.5]);
  t.note("convertArray", [
    kind(U.convertArray(list, Float32Array)), kind(U.convertArray(floats, Array)), U.convertArray(list, Array) === list, U.convertArray(floats, Float32Array) === floats, kind(U.convertArray(floats, Float64Array)),
    kind(U.convertArray([1.7, -1.2, 300], Uint8Array)), U.convertArray(null, Float32Array), U.convertArray(undefined, Array), U.convertArray(0, Array), kind(U.convertArray("ab", Array)), kind(U.convertArray(new Uint16Array([1, 2]), Array)), kind(U.convertArray({ length: 2, 0: "x", 1: "y" }, Array)),
  ]);
  t.note("isTypedArray", [new Float32Array(1), new Uint8ClampedArray(1), new BigInt64Array(1), [], new DataView(new ArrayBuffer(8)), new ArrayBuffer(8), null, undefined, "abc", { length: 1 }].map((v) => U.isTypedArray(v)));
  const times = [3, 1, 2, 1, 0, 2.5];
  const order = U.getKeyframeOrder(times);
  t.note("getKeyframeOrder", [order, U.getKeyframeOrder([]), U.getKeyframeOrder(new Float32Array([2, 1, 0])), U.getKeyframeOrder([1, 1, 1, 1])]);
  t.note("sortedArray", [kind(U.sortedArray(times, 1, order)), kind(U.sortedArray(new Float32Array([30, 31, 10, 11, 20, 21, 12, 13, 0, 1, 25, 26]), 2, order)), kind(U.sortedArray(["d", "b", "c", "b2", "a", "c5"], 1, order)), kind(U.sortedArray([], 3, []))]);
  const flat = (keys: any[], name = "value") => {
    const outTimes: any[] = [], outValues: any[] = [];
    const returned = U.flattenJSON(keys, outTimes, outValues, name);
    return [returned, outTimes, outValues];
  };
  const v = (x: number, y: number) => ({ toArray: (a: number[], o: number) => { a[o] = x; a[o + 1] = y; return a; } });
  t.note("flattenJSON", [
    flat([{ time: 0, value: [1, 2] }, { time: 1 }, { time: 2, value: [3, 4] }]), flat([{ time: 0 }, { time: 1, value: 5 }, { time: 2, value: 6 }, { time: 3 }]), flat([{ time: 0, value: v(1, 2) }, { time: 1, value: v(3, 4) }, { time: 2 }]),
    flat([]), flat([{ time: 0 }, { time: 1 }]), flat([{ time: 0, pos: [1] }, { time: 1, value: "x" }], "pos"), flat([{ time: 0, value: "a" }, { time: 1, value: false }, { time: 2, value: null }, { time: 3, value: 0 }]),
  ]);
  t.attempt("flattenJSON of keys whose first value is null", () => flat([{ time: 0, value: null }]));
}, { still: true });

/** A track laid out as GLTFLoader's cubic spline tracks are, with the flag makeClipAdditive looks for on the factory. */
function spline(t: Tracer, name: string, size: number): any {
  const values = Array.from({ length: 2 * 3 * size }, (_, i) => Math.cos(i * 1.3) + (i % size === size - 1 ? 2 : 0));
  const track = size === 4 ? quat(t, name, [0, 1], values) : vec(t, name, [0, 1], values);
  const factory = function (this: any, result: any) {
    return new t.N.LinearInterpolant(this.times, this.values, this.getValueSize(), result);
  };
  (factory as any).isInterpolantFactoryMethodGLTFCubicSpline = true;
  track.createInterpolant = factory;
  return track;
}

/** A quaternion track whose values stay doubles (not of unit length), named `.q<k>`. */
function doubles(t: Tracer, k: number): any {
  const Doubles: any = class Doubles extends t.N.QuaternionKeyframeTrack {};
  Doubles.prototype.ValueBufferType = Float64Array;
  const random = prng(k);
  return new Doubles(".q" + (k % 2), [0, 0.3, 0.7, 1], Array.from({ length: 16 }, () => random() * 2 - 1));
}

differential("AnimationUtils.makeClipAdditive: every reference it can take", (t) => {
  const U = t.N.AnimationUtils;
  const source = () => clip(t, "source", [
    vec(t, ".position", [0, 0.5, 1], [1, 2, 3, 4, 6, 8, -1, 0, 5]),
    quat(t, ".quaternion", [0, 0.5, 1], [0, 0, 0, 1, 0.6, 0, 0.8, 0, 0.1, 0.2, 0.3, 0.4]),
    vec(t, ".scale", [0.25, 1], [1, 1, 1, 2, 3, 4], t.N.InterpolateSmooth),
    num(t, ".opacity", [0, 1], [0.25, 1], t.N.InterpolateDiscrete),
    col(t, ".color", [0, 1], [1, 0.5, 0, 0, 0.5, 1]),
    bool(t, ".visible", [0, 1], [true, false]),
    str(t, ".text", [0, 1], ["a", "b"]),
  ]);
  const cases: Array<[string, (c: any) => any]> = [
    ["defaults", (c) => U.makeClipAdditive(c)],
    ["frame 15 of 30", (c) => U.makeClipAdditive(c, 15)],
    ["frame 7 at 24 a second", (c) => U.makeClipAdditive(c, 7, c, 24)],
    ["a frame past the end", (c) => U.makeClipAdditive(c, 300)],
    ["a frame before the start", (c) => U.makeClipAdditive(c, -3)],
    ["frames a second of zero and below become 30", (c) => [U.makeClipAdditive(c, 10, c, 0), U.makeClipAdditive(source(), 10, undefined, -5)][0]],
    ["a reference clip", (c) => U.makeClipAdditive(c, 20, clip(t, "ref", [quat(t, ".quaternion", [0, 1], [0, 0, 0, 3, 0, 5, 0, 0]), vec(t, ".position", [0, 1], [1, 1, 1, 2, 2, 2]), vec(t, ".opacity", [0], [9, 9, 9]), num(t, ".missing", [0], [1]), vec(t, ".scale", [0, 0.5, 1], [0, 0, 0, 1, 1, 1, 9, 9, 9], t.N.InterpolateSmooth)]))],
    ["a zero quaternion as the reference", (c) => U.makeClipAdditive(c, 0, clip(t, "ref", [quat(t, ".quaternion", [0], [0, 0, 0, 0])]))],
    ["twice", (c) => U.makeClipAdditive(U.makeClipAdditive(c, 15), 3)],
    // quaternions kept in doubles: the reference's normalisation is not hidden by a rounding to single precision
    ["tracks of doubles", (c) => U.makeClipAdditive(Object.assign(c, { tracks: [doubles(t, 1), doubles(t, 2), doubles(t, 3)] }), 11)],
    ["tracks of doubles, against their first and last keys", (c) => [U.makeClipAdditive(Object.assign(c, { tracks: [doubles(t, 4), doubles(t, 5)] }), 0), U.makeClipAdditive(c, 999, clip(t, "ref", [doubles(t, 6), doubles(t, 7)]))][0]],
    // tracks as GLTFLoader makes its cubic splines: an in tangent, the value and an out tangent a key, behind a factory
    // that says so; only the values are made relative
    ["splines of three values a key, against themselves", (c) => U.makeClipAdditive(Object.assign(c, { tracks: [spline(t, ".position", 3), spline(t, ".quaternion", 4)] }), 0)],
    ["splines, against the end of themselves", (c) => U.makeClipAdditive(Object.assign(c, { tracks: [spline(t, ".position", 3), spline(t, ".quaternion", 4)] }), 90)],
    ["splines, against plain tracks", (c) => U.makeClipAdditive(Object.assign(c, { tracks: [spline(t, ".position", 3), spline(t, ".quaternion", 4)] }), 15, source())],
    ["plain tracks, against splines", (c) => U.makeClipAdditive(c, 0, clip(t, "ref", [spline(t, ".position", 3), spline(t, ".quaternion", 4)]))],
  ];
  for (const [name, make] of cases) {
    const c = source();
    const made = make(c);
    t.note(name, [made === c, describeClip(c)]);
  }
}, { still: true });

differential("AnimationClip.CreateFromMorphTargetSequence and CreateClipsFromMorphTargetSequences", (t) => {
  const A = t.N.AnimationClip;
  const names = (list: string[]) => list.map((name) => ({ name }));
  t.note("a sequence", [3, 1, 2, 5].flatMap((n) => [false, true, undefined].map((noLoop) => describeClip(A.CreateFromMorphTargetSequence("seq" + n, names(Array.from({ length: n }, (_, i) => "m" + i)), 24, noLoop)))));
  t.note("no targets", describeClip(A.CreateFromMorphTargetSequence("none", [], 30, false)));
  const targets = names(["walk_001", "walk_002", "walk_003", "run1", "run2", "flamingo_flyA_003", "flamingo_flyA_004", "crdeath0059", "idle", "jump-up_1", "jump-up_2", "007", "a1b2", "a1b3", "x_"]);
  const made = A.CreateClipsFromMorphTargetSequences(targets, 30, false);
  t.note("grouped by name", made.map(describeClip));
  t.note("without the loop key", A.CreateClipsFromMorphTargetSequences(targets, 10, true).map(describeClip));
  const Mine: any = class Mine extends A {};
  t.note("made by a subclass", [Mine.CreateFromMorphTargetSequence("s", names(["a", "b"]), 1) instanceof Mine, Mine.CreateClipsFromMorphTargetSequences(targets, 30)[0] instanceof Mine]);
  // and played: the influences of a morph target holder by name
  const w = t.world();
  const mixer = t.mixer(w.face);
  const a = t.action("morphs", mixer.clipAction(A.CreateFromMorphTargetSequence("face", names(["smile", "frown", "blink"]), 2, false)));
  a.play();
  t.run(mixer, [0.1, 0.3, 0.3, 0.3, 0.3, 0.3, 0.2]);
});

/** Runs `fn` with `performance.now()` answering from a script; returns the times it was asked. */
function scripted<T>(now: number[], fn: () => T): T {
  const real = performance.now;
  let i = 0;
  performance.now = () => {
    assert.ok(i < now.length, "performance.now was asked more often than the script answers");
    return now[i++];
  };
  try {
    return fn();
  } finally {
    performance.now = real;
  }
}

differential("Clock: started by its first reading, stopped, started again; its deprecation warning", (t) => {
  const NOW = [1000, 1016.5, 1016.5, 1049.75, 2000, 2100.125, 2100.125, 5000, 5000.5, 9000, 9001, 9002, 9003, 9004, 9005, 9006];
  scripted(NOW, () => {
    const clock = new t.N.Clock();
    const state = () => [clock.autoStart, clock.startTime, clock.oldTime, clock.elapsedTime, clock.running];
    t.note("made", [state(), Object.keys(clock)]);
    t.note("the first getDelta starts it", [clock.getDelta(), state()]);
    t.note("getDelta", [clock.getDelta(), state()]);
    t.note("getElapsedTime", [clock.getElapsedTime(), state()]);
    t.note("getDelta again", [clock.getDelta(), state()]);
    t.note("stop", [clock.stop(), state()]);
    t.note("stopped: no time passes, and it does not start itself", [clock.getDelta(), clock.getElapsedTime(), state()]);
    t.note("start", [clock.start(), state()]);
    t.note("running again", [clock.getElapsedTime(), clock.getDelta(), state()]);
    const manual = new t.N.Clock(false);
    t.note("autoStart false", [manual.getDelta(), manual.getElapsedTime(), manual.running, manual.startTime]);
    manual.start();
    t.note("started by hand", [manual.getDelta(), manual.getElapsedTime(), manual.running, manual.startTime, manual.oldTime]);
  });
}, { still: true });

differential("Timer: update with and without a timestamp, the time scale, reset, and a document that hides the page", (t) => {
  const NOW = [500, 516, 533.25, 600, 700.5, 900, 950, 1000, 1100, 1250.75, 1300, 1400, 1500, 1600];
  scripted(NOW, () => {
    const timer = new t.N.Timer();
    const state = () => [timer.getDelta(), timer.getElapsed(), timer.getTimescale(), timer._previousTime, timer._currentTime, timer._startTime, timer._delta, timer._elapsed, timer._timescale, timer._document === null, timer._pageVisibilityHandler === null];
    t.note("made", [state(), Object.keys(timer)]);
    t.note("update()", [timer.update() === timer, state()]);
    t.note("update()", [timer.update() === timer, state()]);
    t.note("update(timestamp)", [timer.update(650) === timer, state()]);
    t.note("update(0)", [timer.update(0) === timer, state()]);
    t.note("setTimescale(2.5)", [timer.setTimescale(2.5) === timer, state()]);
    t.note("update()", [timer.update() === timer, state()]);
    t.note("setTimescale(-1)", [timer.setTimescale(-1).update(800) === timer, state()]);
    t.note("reset", [timer.setTimescale(1).reset() === timer, state()]);
    t.note("update()", [timer.update() === timer, state()]);
    // a document with the Page Visibility API: hidden pages pass no time, and showing the page resets
    const listeners: Array<[string, () => void, unknown]> = [];
    const page = { hidden: false, addEventListener: (type: string, f: () => void, capture: unknown) => void listeners.push([type, f, capture]), removeEventListener: (type: string, f: () => void) => void listeners.splice(listeners.findIndex((l) => l[0] === type && l[1] === f), 1) };
    t.note("connect", [timer.connect(page), listeners.map((l) => [l[0], typeof l[1], l[2]]), state()]);
    page.hidden = true;
    t.note("update while hidden", [timer.update() === timer, timer.update(5000) === timer, state()]);
    listeners[0][1]();
    t.note("the event while hidden does nothing", state());
    page.hidden = false;
    listeners[0][1]();
    t.note("the event when shown resets", state());
    t.note("update()", [timer.update() === timer, state()]);
    t.note("disconnect", [timer.disconnect(), listeners.length, state()]);
    t.note("disconnect again, dispose", [timer.disconnect(), timer.dispose(), state()]);
    const other = new t.N.Timer();
    const plain: any[] = [];
    other.connect({ addEventListener: () => plain.push(1), removeEventListener: () => plain.push(-1) });
    t.note("a document without `hidden` is not listened to", [plain.length, other._pageVisibilityHandler, other._document !== null, other.update(2000).getDelta(), other.dispose(), other._document]);
  });
}, { still: true });

differential("EventDispatcher: listeners added once, removed, removed while dispatching; the event's target; a subclass", (t) => {
  const d = new t.N.EventDispatcher();
  const seen: unknown[] = [];
  const say = (who: string) => function (this: unknown, e: any) { seen.push([who, e.type, e.target === d, this === d, e.detail]); };
  const a = say("a"), b = say("b"), c = say("c");
  t.note("nothing yet", [d.hasEventListener("x", a), d.removeEventListener("x", a), d.dispatchEvent({ type: "x" }), Object.keys(d)]);
  t.note("add", [d.addEventListener("x", a), d.addEventListener("x", a), d.addEventListener("x", b), d.addEventListener("y", c), d.hasEventListener("x", a), d.hasEventListener("y", a), d.hasEventListener("z", a), Object.keys(d), Object.keys(d._listeners), d._listeners.x.length]);
  const event: any = { type: "x", detail: 7 };
  t.note("dispatch", [d.dispatchEvent(event), event.target, Object.keys(event), seen.splice(0)]);
  t.note("an event nobody listens to keeps no target", (() => { const e: any = { type: "z" }; d.dispatchEvent(e); return ["target" in e, seen.splice(0)]; })());
  const once = function (this: any, e: any) { seen.push(["once", e.type]); d.removeEventListener("x", once); d.removeEventListener("x", b); d.addEventListener("x", c); };
  d.addEventListener("x", once);
  t.note("listeners removed and added while dispatching", [d.dispatchEvent({ type: "x" }), seen.splice(0), d.dispatchEvent({ type: "x" }), seen.splice(0), d._listeners.x.length]);
  t.note("remove", [d.removeEventListener("x", a), d.removeEventListener("x", a), d.removeEventListener("nope", a), d.hasEventListener("x", a), d.dispatchEvent({ type: "x" }), seen.splice(0), d._listeners.x.length]);
  d.addEventListener("boom", () => { throw new Error("a listener threw"); });
  const after: any = { type: "boom" };
  t.attempt("a listener that throws", () => d.dispatchEvent(after));
  t.note("its event keeps the target", after.target === d);
  // the mixer is one
  const w = t.world();
  const mixer = new t.N.AnimationMixer(w.root);
  t.note("AnimationMixer is an EventDispatcher", [mixer instanceof t.N.EventDispatcher, "_listeners" in mixer, mixer.hasEventListener("loop", a)]);
  const heard: unknown[] = [];
  const listener = (e: any) => heard.push([e.type, Object.keys(e), e.action === action, e.loopDelta, e.direction, e.target === mixer]);
  mixer.addEventListener("loop", listener);
  mixer.addEventListener("finished", listener);
  const action = mixer.clipAction(clip(t, "c", [num(t, "lamp.intensity", [0, 1], [0, 1])])).setLoop(t.N.LoopPingPong, 3).play();
  for (const dt of [0.6, 0.6, 2.4, 0.6, 0.6]) mixer.update(dt);
  action.reset().setLoop(t.N.LoopRepeat, 2);
  action.timeScale = -1;
  for (const dt of [0.6, 0.6, 2.4, 0.6]) mixer.update(dt);
  mixer.removeEventListener("loop", listener);
  action.reset();
  for (const dt of [0.6, 0.6, 2.4, 0.6]) mixer.update(dt);
  t.note("what a listener of the mixer hears", heard);
}, { still: true });

summary();
