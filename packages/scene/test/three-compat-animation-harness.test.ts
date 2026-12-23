// The differential harness of the animation port (src/animation.ts): what the three-compat-animation-*.test.ts files
// share. It holds no tests of its own. A scenario is written once, as code against a library `L` (three.js itself, or
// this package), and run on both; every step records the animated properties of every target, each action's state,
// the mixer's own bookkeeping (its action and binding lists, each PropertyMixer's buffer), the events fired, what was
// warned and what was thrown. The two records must be equal value for value: numbers by `Object.is` (so -0 is not 0,
// and NaN is NaN), everything else by `===`.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE_NS from "three";
import * as RT_NS from "../src/index.ts";

/** three.js r188 itself (untyped here: the harness reads both libraries' internals by name). */
export const THREE: any = THREE_NS;
/** This package. */
export const RT: any = RT_NS;

/**
 * three's contract for a vector: `toArray(array, offset)` writes into `array`. PropertyBinding reads a property that
 * has `toArray` / `fromArray` through it (the original state of `.position` and `.scale` is saved so). False while
 * this package's `Vector3.toArray` takes no arguments (src/math.ts, which the port was not to change).
 */
export const vectorToArrayWrites: boolean = (() => {
  const into = [9, 9, 9, 9];
  new RT.Vector3(1, 2, 3).toArray(into, 1);
  return into[0] === 9 && into[1] === 1 && into[2] === 2 && into[3] === 3;
})();

function threeToArray(this: any, array: any = [], offset = 0): any {
  array[offset] = this.x;
  array[offset + 1] = this.y;
  array[offset + 2] = this.z;
  return array;
}

/** What a scenario builds its objects with: one per library. */
export interface Lib {
  readonly id: string;
  /** The library's exports. */
  readonly N: any;
  vec3(x?: number, y?: number, z?: number): any;
  node(name: string): any;
  group(name: string): any;
  mesh(name: string): any;
  light(name: string, intensity: number): any;
  /** Whether the material was marked for update since asked last (three counts `version`; here `needsUpdate`). */
  materialWrote(material: any): boolean;
}

function named(o: any, name: string): any {
  o.name = name;
  return o;
}

const MATERIAL = { opacity: 0.9, emissiveIntensity: 1.5, roughness: 0.4, metalness: 0.1 };
const versions = new WeakMap<object, number>();

export const three: Lib = {
  id: "three.js",
  N: THREE,
  vec3: (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z),
  node: (name) => named(new THREE.Object3D(), name),
  group: (name) => named(new THREE.Group(), name),
  mesh: (name) => named(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshStandardMaterial(MATERIAL)), name),
  light: (name, intensity) => named(new THREE.PointLight(0xffffff, intensity), name),
  materialWrote(material) {
    const before = versions.get(material) ?? 0;
    versions.set(material, material.version);
    return material.version !== before;
  },
};

function packageLib(id: string, vector: (v: any) => any): Lib {
  const object = (o: any, name: string) => {
    vector(o.position);
    vector(o.scale);
    return named(o, name);
  };
  return {
    id,
    N: RT,
    vec3: (x = 0, y = 0, z = 0) => vector(new RT.Vector3(x, y, z)),
    node: (name) => object(new RT.Object3D(), name),
    group: (name) => object(new RT.Group(), name),
    mesh: (name) => object(new RT.Mesh(new RT.BufferGeometry(), new RT.MeshStandardMaterial(MATERIAL)), name),
    light: (name, intensity) => object(new RT.PointLight(0xffffff, intensity), name),
    materialWrote(material) {
      const wrote = material.needsUpdate === true;
      material.needsUpdate = false;
      return wrote;
    },
  };
}

/** This package's objects exactly as they are. */
export const rtAsIs: Lib = packageLib("this package", (v) => v);
/**
 * This package's objects; while `vectorToArrayWrites` is false, their Vector3s are given three's
 * `toArray(array, offset)`, so that what is compared is the port and not that gap (which has tests of its own, on
 * `rtAsIs`, in three-compat-animation-objects.test.ts). With the gap closed this is `rtAsIs`.
 */
export const rt: Lib = vectorToArrayWrites
  ? rtAsIs
  : packageLib("this package", (v) => {
      v.toArray = threeToArray;
      return v;
    });

/** Mulberry32: the scripted "random" of a scenario, the same on both libraries. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function plain(value: unknown): unknown {
  if (value === null || typeof value !== "object") return typeof value === "function" ? `[Function ${value.name}]` : value;
  const name = (value as object).constructor?.name ?? "Object";
  return `[${name === "TrackedVector3" ? "Vector3" : name}]`;
}

const xyz = (v: any) => [v.x, v.y, v.z];
const rgb = (c: any) => [c.r, c.g, c.b];

/** One family of real objects: a group with a chain of three nodes, a mesh, a light and a plain node. */
export interface Family {
  root: any;
  hips: any;
  spine: any;
  head: any;
  body: any;
  lamp: any;
  prop: any;
}

/** The standard targets of a scenario. */
export interface World extends Family {
  /** A second family, with the same names and other values: an alternative root for `clipAction(clip, root)`. */
  other: Family;
  /** Duck-typed: morph target influences by name (`.morphTargetInfluences[smile]`); an array, a colour and a vector on
   *  an object that is neither an Object3D nor a material. A child of `root`. */
  face: any;
  /** Duck-typed: a skeleton holder (`.bones[hand].position`, `foreArm.quaternion`). The bones are real objects. */
  rig: any;
  bones: any[];
  /** Duck-typed: legacy `material.materials` (`.materials[1].opacity`, and an array on a material). */
  multi: any;
  /** Duck-typed: a string, a boolean, a number, an array. A child of `root`. */
  sign: any;
  /** Duck-typed: a number behind an accessor that counts its writes (`sets`). A child of `root`. */
  meter: any;
}

/** Records one run of a scenario on one library. */
export class Tracer {
  readonly L: Lib;
  /** The library's exports (`t.N.AnimationMixer`, `t.N.LoopOnce`, ...). */
  readonly N: any;
  readonly trace: unknown[] = [];
  private labels = new Map<object, string>();
  private mixers: Array<[string, any]> = [];
  private actions: Array<[string, any]> = [];
  private watched: Array<[string, () => unknown]> = [];
  private steps = 0;

  constructor(L: Lib) {
    this.L = L;
    this.N = L.N;
  }

  /** Names an object (a root, an action) for the record. */
  label<T extends object>(o: T, label: string): T {
    this.labels.set(o, label);
    return o;
  }
  labelOf(o: unknown): string {
    return (o !== null && typeof o === "object" && this.labels.get(o)) || "?";
  }

  /** Reads `read()` into every snapshot. */
  watch(label: string, read: () => unknown): void {
    this.watched.push([label, read]);
  }
  /** A real object: its transform, its visibility, and whether the binding marked it since the last snapshot. */
  watchNode(label: string, o: any): any {
    this.watch(label, () => {
      const wrote = o.matrixWorldNeedsUpdate === true;
      o.matrixWorldNeedsUpdate = false;
      const r = o.rotation, q = o.quaternion;
      return { position: xyz(o.position), quaternion: [q.x, q.y, q.z, q.w], scale: xyz(o.scale), rotation: [r.x, r.y, r.z, r.order], visible: o.visible, wrote };
    });
    return o;
  }
  watchMaterial(label: string, m: any): any {
    this.watch(label, () => ({ opacity: m.opacity, color: rgb(m.color), emissive: rgb(m.emissive), emissiveIntensity: m.emissiveIntensity, roughness: m.roughness, metalness: m.metalness, wrote: this.L.materialWrote(m) }));
    return m;
  }

  private family(prefix: string, k: number): Family {
    const L = this.L;
    const root = L.group("root"), hips = L.node("hips"), spine = L.node("spine"), head = L.node("head");
    const body = L.mesh("body"), lamp = L.light("lamp", 3 + k), prop = L.node("prop");
    root.position.set(k, 0, -k);
    hips.position.set(0.25 + k, 1, -0.5);
    hips.quaternion.set(0, 0.6, 0, 0.8);
    spine.position.set(0, 0.5 + k, 0);
    spine.quaternion.set(0.5, -0.5, 0.5, 0.5);
    spine.scale.set(1, 2 + k, 1);
    head.scale.set(1.5, 1.5, 1.5 + k);
    head.rotation.set(0.1, -0.2 * (k + 1), 0.3);
    body.position.set(-1, k, 2);
    body.material.color.setRGB(0.2, 0.4 + 0.1 * k, 0.6);
    body.material.emissive.setRGB(0.05, 0.1, 0.15 * (k + 1));
    lamp.color.setRGB(1, 0.9, 0.8 - 0.1 * k);
    lamp.position.set(0, 3, k);
    prop.scale.set(2, 2, 2);
    root.add(hips, body, lamp, prop);
    hips.add(spine);
    spine.add(head);
    this.label(root, prefix + "root");
    for (const [name, o] of Object.entries({ root, hips, spine, head, body, lamp, prop })) this.watchNode(prefix + name, o);
    this.watchMaterial(prefix + "body.material", body.material);
    this.watch(prefix + "lamp.light", () => ({ intensity: lamp.intensity, color: rgb(lamp.color) }));
    return { root, hips, spine, head, body, lamp, prop };
  }

  /** Builds the standard targets and watches all of them. */
  world(): World {
    const L = this.L;
    const main = this.family("", 0), other = this.family("other.", 1);
    // (three's own objects carry a uuid; of the duck-typed ones, the three.js side needs one to tell roots apart, and
    // this package's side gets one for some and none for others: `uuidOf` answers both ways.)
    const duck = (o: any, withUuid: boolean) => {
      if (L === three || withUuid) o.uuid = "duck-" + o.name;
      return this.label(o, o.name);
    };
    const face = duck({ name: "face", children: [], morphTargetInfluences: [0.1, 0.2, 0.3], morphTargetDictionary: { smile: 0, frown: 1, blink: 2 }, geometry: { morphAttributes: { position: [] } }, weights: [0.5, 0.25], tint: new L.N.Color().setRGB(0.1, 0.2, 0.3), anchor: L.vec3(1, 2, 3) }, false);
    const bones = ["upperArm", "foreArm", "hand"].map((name, k) => {
      const bone = L.node(name);
      bone.position.set(k, 0.5 * k, -k);
      bone.quaternion.set(0, 0, Math.sin(0.2 * (k + 1)), Math.cos(0.2 * (k + 1)));
      bone.scale.set(1, 1 + k, 1);
      return this.watchNode("bone." + name, bone);
    });
    const rig = duck({ name: "rig", children: [], skeleton: { bones, getBoneByName: (name: string) => bones.find((b) => b.name === name) } }, true);
    const multi = duck({ name: "multi", children: [], material: { materials: [{ isMaterial: true, opacity: 1, levels: [1, 2], needsUpdate: false }, { isMaterial: true, opacity: 0.5, levels: [3, 4], needsUpdate: false }] } }, false);
    const sign = duck({ name: "sign", children: [], text: "idle", lit: false, count: 2, values: [1, 2, 3], isObject3D: true, matrixWorldNeedsUpdate: false }, true);
    let level = 0.5;
    const meter = duck({ name: "meter", children: [], sets: 0, get level() { return level; }, set level(v: number) { level = v; this.sets++; } }, false);
    main.root.children.push(face, sign, meter);
    this.watch("face", () => ({ influences: [...face.morphTargetInfluences], weights: [...face.weights], tint: rgb(face.tint), anchor: xyz(face.anchor) }));
    this.watch("multi", () => multi.material.materials.map((m: any) => {
      const wrote = m.needsUpdate;
      m.needsUpdate = false;
      return [m.opacity, ...m.levels, wrote];
    }));
    this.watch("sign", () => {
      const wrote = sign.matrixWorldNeedsUpdate;
      sign.matrixWorldNeedsUpdate = false;
      return { text: sign.text, lit: sign.lit, count: sign.count, values: [...sign.values], wrote };
    });
    this.watch("meter", () => [meter.level, meter.sets]);
    return { ...main, other, face, rig, bones, multi, sign, meter };
  }

  /** A mixer whose `loop` and `finished` events go into the record. */
  mixer(root: any, name = "mixer"): any {
    const mixer = new this.N.AnimationMixer(root);
    for (const type of ["loop", "finished"]) {
      mixer.addEventListener(type, (e: any) => {
        this.trace.push({ event: e.type, mixer: name, action: this.labelOf(e.action), loopDelta: e.loopDelta, direction: e.direction, target: e.target === mixer });
      });
    }
    this.mixers.push([name, mixer]);
    return this.label(mixer, name);
  }

  /** Names an action: its state goes into every snapshot from here on. */
  action(name: string, action: any): any {
    this.actions.push([name, action]);
    return this.label(action, name);
  }

  private readInterpolant(i: any): unknown {
    return i === null || i === undefined ? i : [i.__cacheIndex, i._cachedIndex, ...i.parameterPositions, ...i.sampleValues];
  }
  private readBinding(b: any): unknown {
    if (b === undefined) return b;
    const of = (p: any) => [this.labelOf(p.rootNode), p.path, p.node ? p.node.name : p.node, p.getValue.name, p.setValue.name];
    const p = b.binding;
    return { binding: p._bindings ? ["group", this.labelOf(p._targetGroup), p._bindings.map((x: any) => (x === undefined ? x : of(x)))] : of(p), valueSize: b.valueSize, useCount: b.useCount, referenceCount: b.referenceCount, cumulativeWeight: b.cumulativeWeight, cumulativeWeightAdditive: b.cumulativeWeightAdditive, cacheIndex: b._cacheIndex, bufferType: b.buffer.constructor.name, buffer: [...b.buffer] };
  }
  private readAction(a: any): unknown {
    return {
      time: a.time, timeScale: a.timeScale, weight: a.weight, enabled: a.enabled, paused: a.paused, loop: a.loop, repetitions: a.repetitions,
      clampWhenFinished: a.clampWhenFinished, zeroSlopeAtStart: a.zeroSlopeAtStart, zeroSlopeAtEnd: a.zeroSlopeAtEnd, blendMode: a.blendMode,
      effectiveWeight: a.getEffectiveWeight(), effectiveTimeScale: a.getEffectiveTimeScale(), isRunning: a.isRunning(), isScheduled: a.isScheduled(),
      loopCount: a._loopCount, startTime: a._startTime, cacheIndex: a._cacheIndex, byClipCacheIndex: a._byClipCacheIndex, restoreTimeScale: a._restoreTimeScale,
      weightInterpolant: this.readInterpolant(a._weightInterpolant), timeScaleInterpolant: this.readInterpolant(a._timeScaleInterpolant),
      endings: [a._interpolantSettings.endingStart, a._interpolantSettings.endingEnd], cachedIndices: a._interpolants.map((i: any) => i._cachedIndex),
      root: this.labelOf(a.getRoot()), clip: a.getClip().name, mixer: this.labelOf(a.getMixer()),
    };
  }
  private readMixer(m: any): unknown {
    return {
      time: m.time, timeScale: m.timeScale, accuIndex: m._accuIndex, root: this.labelOf(m.getRoot()),
      nActiveActions: m._nActiveActions, actions: m._actions.map((a: any) => this.labelOf(a)),
      actionsByClip: [...m._actionsByClip.values()].map((c: any) => [c.knownActions.map((a: any) => this.labelOf(a)), [...c.actionByRoot.values()].map((a: any) => this.labelOf(a))]),
      nActiveBindings: m._nActiveBindings, bindings: m._bindings.map((b: any) => this.readBinding(b)),
      bindingsByRootAndName: [...m._bindingsByRootAndName.values()].map((byName: any) => [...byName.keys()]),
      nActiveControlInterpolants: m._nActiveControlInterpolants, controlInterpolants: m._controlInterpolants.map((i: any) => this.readInterpolant(i)),
      stats: [m.stats.actions.total, m.stats.actions.inUse, m.stats.bindings.total, m.stats.bindings.inUse, m.stats.controlInterpolants.total, m.stats.controlInterpolants.inUse],
    };
  }

  /** Records everything watched, every named action and every mixer. */
  snap(at = ""): void {
    this.trace.push({
      at: `${this.steps++}${at && " " + at}`,
      targets: Object.fromEntries(this.watched.map(([label, read]) => [label, read()])),
      actions: Object.fromEntries(this.actions.map(([name, a]) => [name, this.readAction(a)])),
      mixers: Object.fromEntries(this.mixers.map(([name, m]) => [name, this.readMixer(m)])),
    });
  }

  /** `mixer.update(dt)`, then a snapshot. (An update that throws is recorded: three.js's bookkeeping can be broken.) */
  step(mixer: any, dt: number): void {
    try {
      mixer.update(dt);
    } catch (e) {
      this.trace.push({ did: `update(${dt})`, threw: `${(e as Error).constructor.name}: ${(e as Error).message}` });
    }
    this.snap(`update(${dt})`);
  }
  /** One `step` per `dt`. */
  run(mixer: any, dts: number[]): void {
    for (const dt of dts) this.step(mixer, dt);
  }
  /** `n` steps of `dt`. */
  play(mixer: any, n: number, dt: number): void {
    for (let i = 0; i < n; i++) this.step(mixer, dt);
  }

  /** Runs `fn`; what it returns (a primitive), or what it throws, goes into the record. */
  attempt(what: string, fn: () => unknown): void {
    try {
      this.trace.push({ did: what, returned: plain(fn()) });
    } catch (e) {
      this.trace.push({ did: what, threw: `${(e as Error).constructor.name}: ${(e as Error).message}` });
    }
  }
  /** Puts a value (primitives, arrays and plain objects of them) into the record. */
  note(what: string, value: unknown): void {
    this.trace.push({ note: what, value });
  }
}

/** Runs the scenario on one library; the record includes what was written to `console.warn` / `console.error`. */
export function record(L: Lib, scenario: (t: Tracer) => void): unknown[] {
  const t = new Tracer(L);
  const { warn, error } = console;
  console.warn = (...args: unknown[]) => void t.trace.push({ console: "warn", args: args.map(plain) });
  console.error = (...args: unknown[]) => void t.trace.push({ console: "error", args: args.map(plain) });
  try {
    scenario(t);
  } catch (e) {
    (e as Error).message = `the scenario threw on ${L.id}: ${(e as Error).message}`;
    throw e;
  } finally {
    console.warn = warn;
    console.error = error;
  }
  return t.trace;
}

const show = (v: unknown) => (typeof v === "number" ? (Object.is(v, -0) ? "-0" : String(v)) : typeof v === "string" ? JSON.stringify(v) : String(v));
const isTyped = (v: unknown): v is ArrayLike<unknown> => ArrayBuffer.isView(v) && !(v instanceof DataView);

/**
 * Asserts `ours` is `theirs` exactly: the same shape, every number the same by `Object.is`, every other primitive by
 * `===`, a typed array the same type. Returns the number of primitive values compared.
 */
export function same(ours: unknown, theirs: unknown, path = "value"): number {
  if (Array.isArray(theirs) || isTyped(theirs)) {
    if (isTyped(theirs)) assert.equal((ours as object)?.constructor?.name, theirs.constructor.name, `${path}: the array's type`);
    else assert.ok(Array.isArray(ours), `${path}: this package has ${show(ours)}, three.js an array`);
    const a = ours as ArrayLike<unknown>;
    assert.equal(a.length, theirs.length, `${path}: length`);
    let n = 0;
    for (let i = 0; i < theirs.length; i++) n += same(a[i], theirs[i], `${path}[${i}]`);
    return n;
  }
  if (theirs !== null && typeof theirs === "object") {
    assert.ok(ours !== null && typeof ours === "object" && !Array.isArray(ours), `${path}: this package has ${show(ours)}, three.js an object`);
    const keys = Object.keys(theirs);
    assert.deepEqual(Object.keys(ours as object), keys, `${path}: keys`);
    let n = 0;
    for (const k of keys) n += same((ours as any)[k], (theirs as any)[k], `${path}.${k}`);
    return n;
  }
  if (!Object.is(ours, theirs)) assert.fail(`${path}: this package has ${show(ours)}, three.js ${show(theirs)}`);
  return 1;
}

function sameTrace(ours: unknown[], theirs: unknown[]): number {
  let n = 0;
  for (let i = 0; i < Math.min(ours.length, theirs.length); i++) {
    const at = (theirs[i] as any)?.at;
    n += same(ours[i], theirs[i], at === undefined ? `record[${i}]` : `record[${i}] (step ${at})`);
  }
  assert.equal(ours.length, theirs.length, "the two records have the same number of entries");
  return n;
}

let totalValues = 0, totalSnapshots = 0, totalScenarios = 0;

export interface DifferentialOptions {
  /** The package side (default `rt`). */
  on?: Lib;
  /** A reason: the test is run and reported, and may fail (a known gap outside the port). */
  todo?: string | false;
  /** The scenario is not expected to move anything (by default one that shows no change at all fails as vacuous). */
  still?: boolean;
  /** Console lines (by their first argument) left out of both records: what another module than the port says. */
  unheard?: RegExp;
}

/** A test: the scenario's record on this package is, value for value, its record on three.js. */
export function differential(name: string, scenario: (t: Tracer) => void, options: DifferentialOptions = {}): void {
  test(name, options.todo ? { todo: options.todo } : {}, () => {
    const heard = (e: any) => !(options.unheard && e.console && options.unheard.test(String(e.args[0])));
    const theirs = record(three, scenario).filter(heard);
    const ours = record(options.on ?? rt, scenario).filter(heard);
    const snapshots = theirs.filter((e: any) => e.at !== undefined);
    if (!options.still) {
      const distinct = new Set(snapshots.map((e: any) => JSON.stringify({ ...e, at: 0 })));
      assert.ok(distinct.size > 1 || snapshots.length === 0, "the scenario changes something on three.js (else it proves nothing)");
    }
    assert.ok(theirs.length > 0, "the scenario records something");
    totalValues += sameTrace(ours, theirs);
    totalSnapshots += snapshots.length;
    totalScenarios++;
  });
}

/** Call last in a test file: reports how much the file's differential tests compared. */
export function summary(): void {
  test("differential totals of this file", (t) => {
    assert.ok(totalScenarios > 0 && totalValues > 0);
    t.diagnostic(`${totalScenarios} differential scenarios, ${totalSnapshots} snapshots, ${totalValues} values compared exactly with three.js`);
  });
}

// Clip-building shorthands (the classes of the scenario's own library).
export const vec = (t: Tracer, name: string, times: number[], values: number[], interpolation?: number) => new t.N.VectorKeyframeTrack(name, times, values, interpolation);
export const quat = (t: Tracer, name: string, times: number[], values: number[], interpolation?: number) => new t.N.QuaternionKeyframeTrack(name, times, values, interpolation);
export const num = (t: Tracer, name: string, times: number[], values: number[], interpolation?: number) => new t.N.NumberKeyframeTrack(name, times, values, interpolation);
export const col = (t: Tracer, name: string, times: number[], values: number[], interpolation?: number) => new t.N.ColorKeyframeTrack(name, times, values, interpolation);
export const bool = (t: Tracer, name: string, times: number[], values: boolean[]) => new t.N.BooleanKeyframeTrack(name, times, values);
export const str = (t: Tracer, name: string, times: number[], values: string[]) => new t.N.StringKeyframeTrack(name, times, values);
export const clip = (t: Tracer, name: string, tracks: any[], duration = -1, blendMode?: number) => new t.N.AnimationClip(name, duration, tracks, blendMode);

/** Unit quaternions about an axis at the given angles, flat (as a quaternion track's values). */
export function turns(axis: [number, number, number], angles: number[]): number[] {
  const l = Math.hypot(...axis);
  return angles.flatMap((a) => [(axis[0] / l) * Math.sin(a / 2), (axis[1] / l) * Math.sin(a / 2), (axis[2] / l) * Math.sin(a / 2), Math.cos(a / 2)]);
}
