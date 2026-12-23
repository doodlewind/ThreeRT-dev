// The animation system against three.js r188 itself, end to end and without a GPU (docs/RUNTIME.md "Animation"):
// what the engine makes of a mixer's work, node by node, beside what three.js's own mixer makes of the same calls on
// the same file.
//
// The engine here is renderer/web's module loaded in Node: the same Rust that samples, blends and poses natively
// (renderer/src/skin.rs), asked through the same functions scene code calls (`__engine.modelInfo` / `modelClip` /
// `modelPose`). A model file is posed three ways by one script of calls (plays, stops, fades, cross-fades, warps,
// weights, loop modes, time scales, pauses), stepped; after every step every node's translation, rotation and scale
// and every morph target's weight are compared:
//
//  - three:    `GLTFLoader` + `THREE.AnimationMixer` on `gltf.scene`: the reference.
//  - hosted:   `GLTFModel` + this package's `AnimationMixer`; the model hands the mixer's layers to the engine, which
//              samples and blends (what a game's characters do). Compared within single precision's rounding.
//  - scripted: the same, on a model one of whose nodes a clip of scene code's binds: the mixer samples every clip in
//              the script (three.js's own code, animation.ts) and the engine is sent the nodes. The script's numbers
//              are three.js's bit for bit; the engine's pose of them within rounding.
//  - watched:  hosted, with the nodes as objects (`getObjectByName`): the objects are where three.js's are.
//
//   node tools/check-animation.ts [--seeds N] [--json out.json]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as THREE from "three";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import * as RT from "@threert/scene";
import { repoRoot } from "./bundle-game.ts";
import { buildWeb } from "./lib/web.ts";
import { webEngine, type EngineExports } from "../renderer/web/www/engine.ts";

const args = process.argv.slice(2);
const opt = (f: string) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
const SEEDS = Number(opt("--seeds") ?? 12);

// ---- the engine
const build = await buildWeb(join(repoRoot, "games/physics/hello.game.ts"));
const wasm = (await import(pathToFileURL(join(build.dir, "pkg/threert_web.js")).href)) as EngineExports & { initSync(o: { module: BufferSource }): unknown; provide(path: string, bytes: Uint8Array): void };
wasm.initSync({ module: readFileSync(join(build.dir, "pkg/threert_web_bg.wasm")) });
const engine = webEngine(wasm);
(globalThis as { __engine?: unknown }).__engine = engine;

let failed = 0, checked = 0;
const fail = (what: string) => {
  if (++failed <= 12) console.log(`FAIL ${what}`);
};

// ---- the three ways
type Lib = "three" | "hosted" | "scripted" | "watched";
interface Way {
  lib: Lib;
  /** A mixer's action by clip name, made on first use. */
  action(clip: string): THREE.AnimationAction | RT.AnimationAction;
  mixer: THREE.AnimationMixer | RT.AnimationMixer;
  /** A second mixer on the same model, and its actions. */
  second: { mixer: THREE.AnimationMixer | RT.AnimationMixer; action(clip: string): THREE.AnimationAction | RT.AnimationAction };
  /** The pose now: ten numbers a node, then the morph weights (the engine's layout). */
  pose(): Float32Array;
  /** The nodes' objects' own numbers (three's; the scripted and the watched models' node objects), same layout. */
  objects?(): Float64Array;
  /** Clips made of the file's by scene code (additive, a part): by name. */
  derive(name: string, make: (L: typeof THREE | typeof RT, clips: (THREE.AnimationClip | RT.AnimationClip)[]) => THREE.AnimationClip | RT.AnimationClip): void;
}

interface Model {
  uri: string;
  bytes: Uint8Array;
  gltf: GLTF;
  info: RT.ModelInfo;
  weightsAt: number[];
  length: number;
}

async function load(uri: string): Promise<Model> {
  const bytes = new Uint8Array(readFileSync(join(repoRoot, uri)));
  wasm.provide(uri, bytes);
  const gltf = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, "");
  const info = JSON.parse(engine.modelInfo!(uri)) as RT.ModelInfo;
  const weightsAt: number[] = [];
  let at = info.nodes.length * 10;
  for (const n of info.nodes) {
    weightsAt.push(n.weights ? at : -1);
    at += n.weights?.length ?? 0;
  }
  return { uri, bytes, gltf, info, weightsAt, length: at };
}

function three(m: Model): Way {
  // (A scene of its own a run: three.js's loader makes one object a node; a clone is posed.)
  const nodes: (THREE.Object3D | undefined)[] = [];
  for (const [o, a] of m.gltf.parser.associations) if ((a as { nodes?: number }).nodes !== undefined && (o as THREE.Object3D).isObject3D && !nodes[(a as { nodes: number }).nodes]) nodes[(a as { nodes: number }).nodes] = o as THREE.Object3D;
  // Back as the file has it (the last run's mixer is gone with its actions stopped).
  m.info.nodes.forEach((d, i) => {
    const o = nodes[i];
    if (!o) return;
    o.position.fromArray(d.t);
    o.quaternion.fromArray(d.r);
    o.scale.fromArray(d.s);
    for (const mesh of morphMeshes(o)) mesh.morphTargetInfluences!.splice(0, d.weights!.length, ...d.weights!);
  });
  const mixer = new THREE.AnimationMixer(m.gltf.scene), other = new THREE.AnimationMixer(m.gltf.scene);
  const derived = new Map<string, THREE.AnimationClip>();
  const numbers = () => {
    const out = new Float64Array(m.length);
    m.info.nodes.forEach((d, i) => {
      const o = nodes[i];
      if (!o) return out.set([...d.t, ...d.r, ...d.s], i * 10);
      out.set([...o.position.toArray(), ...o.quaternion.toArray(), ...o.scale.toArray()], i * 10);
      const mesh = morphMeshes(o)[0];
      if (m.weightsAt[i]! >= 0 && mesh) out.set(mesh.morphTargetInfluences!, m.weightsAt[i]!);
    });
    return out;
  };
  return {
    lib: "three",
    mixer,
    second: { mixer: other, action: (clip) => other.clipAction(THREE.AnimationClip.findByName(m.gltf.animations, clip)!) },
    action: (clip) => mixer.clipAction(derived.get(clip) ?? THREE.AnimationClip.findByName(m.gltf.animations, clip)!),
    pose: () => Float32Array.from(numbers()),
    objects: numbers,
    derive: (name, make) => void derived.set(name, make(THREE, m.gltf.animations) as THREE.AnimationClip),
  };
}

function morphMeshes(o: THREE.Object3D): THREE.Mesh[] {
  const own = (o as THREE.Mesh).morphTargetInfluences ? [o as THREE.Mesh] : [];
  return own.length ? own : o.children.filter((c) => (c as THREE.Mesh).isMesh && (c as THREE.Mesh).morphTargetInfluences) as THREE.Mesh[];
}

function ours(m: Model, lib: "hosted" | "scripted" | "watched"): Way {
  const scene = new RT.Scene();
  const model = new RT.GLTFModel(m.uri);
  scene.add(model);
  const camera = new RT.PerspectiveCamera();
  scene.add(camera);
  const recorder = new RT.RecordingEngine();
  const binding = new RT.SceneBinding(recorder, scene, camera);
  const mixer = new RT.AnimationMixer(model), other = new RT.AnimationMixer(model);
  const derived = new Map<string, RT.AnimationClip>();
  if (lib === "scripted") {
    // A clip of scene code's that binds a node of the model (and animates nothing of its pose): from here on the
    // mixer samples every clip on this model itself.
    const joint = m.info.nodes.findIndex((n) => n.joint);
    const name = fileNames(m)[Math.max(joint, 0)]!;
    mixer.clipAction(new RT.AnimationClip("watch", 1, [new RT.BooleanKeyframeTrack(`${name}.visible`, [0], [true])]))!.play();
    if (!model.scripted) throw new Error("a clip of scene code's on a node: the model is the script's to pose");
  }
  if (lib === "watched") model.materializeNodes();
  let desc: RT.AnimationDesc | null = null;
  const pose = () => {
    binding.sync();
    for (const c of recorder.take()) {
      if (c[0] === "object" && (c[2] as { kind: string }).kind === "model") desc = (c[2] as { animation?: RT.AnimationDesc }).animation ?? null;
      if (c[0] === "animation") desc = c[2] as RT.AnimationDesc | null;
    }
    return engine.modelPose!(m.uri, desc);
  };
  const way: Way & { last(): unknown } = {
    last: () => desc,
    lib,
    mixer,
    second: { mixer: other, action: (clip) => other.clipAction(RT.AnimationClip.findByName(model.animations, clip)!)! },
    action: (clip) => mixer.clipAction(derived.get(clip) ?? RT.AnimationClip.findByName(model.animations, clip)!)!,
    pose,
    derive: (name, make) => void derived.set(name, make(RT, model.animations) as RT.AnimationClip),
  };
  if (lib !== "hosted") {
    const names = fileNames(m);
    way.objects = () => {
      const out = new Float64Array(m.length);
      m.info.nodes.forEach((d, i) => {
        const o = model.getObjectByName(names[i]!);
        if (!o) return out.set([...d.t, ...d.r, ...d.s], i * 10);
        out.set([...o.position.toArray(), ...o.quaternion.toArray(), ...o.scale.toArray()], i * 10);
        const w = (o as { morphTargetInfluences?: number[] }).morphTargetInfluences;
        if (m.weightsAt[i]! >= 0 && w) out.set(w, m.weightsAt[i]!);
      });
      return out;
    };
  }
  return way;
}

/** The names of a model's nodes' objects, by node (the tracks' names are made of them). */
function fileNames(m: Model): string[] {
  const used: Record<string, number> = {};
  return m.info.nodes.map((n, i) => {
    if (!n.name) return `#${i}`;
    const name = RT.PropertyBinding.sanitizeNodeName(n.name);
    if (name in used) return `${name}_${++used[name]!}`;
    used[name] = 0;
    return name;
  });
}

// ---- comparing
/** The largest difference between two poses: translations and scales by component, rotations as rotations (a quaternion and its negative are one), weights by component. */
function apart(m: Model, a: ArrayLike<number>, b: ArrayLike<number>): number {
  let worst = 0;
  for (let i = 0; i < m.info.nodes.length; i++) {
    const o = i * 10;
    for (const k of [0, 1, 2, 7, 8, 9]) worst = Math.max(worst, Math.abs(a[o + k]! - b[o + k]!));
    let dot = 0, la = 0, lb = 0;
    for (let k = 3; k < 7; k++) {
      dot += a[o + k]! * b[o + k]!;
      la += a[o + k]! ** 2;
      lb += b[o + k]! ** 2;
    }
    // (The engine keeps a rotation at unit length; three.js's blend is as long as its sums leave it.)
    const na = Math.sqrt(la) || 1, nb = (Math.sqrt(lb) || 1) * (dot < 0 ? -1 : 1);
    for (let k = 3; k < 7; k++) worst = Math.max(worst, Math.abs(a[o + k]! / na - b[o + k]! / nb));
  }
  for (let k = m.info.nodes.length * 10; k < m.length; k++) worst = Math.max(worst, Math.abs(a[k]! - b[k]!));
  return worst;
}

// ---- scripts of calls
type Op = (w: Way) => void;
/** `fn` on the same action of each way (the libraries' actions have the same methods). */
const on = (clip: string, fn: (a: THREE.AnimationAction) => void): Op => (w) => fn(w.action(clip) as THREE.AnimationAction);
const pair = (a: string, b: string, fn: (a: THREE.AnimationAction, b: THREE.AnimationAction) => void): Op => (w) => fn(w.action(a) as THREE.AnimationAction, w.action(b) as THREE.AnimationAction);
const mixer = (fn: (m: THREE.AnimationMixer) => void): Op => (w) => fn(w.mixer as THREE.AnimationMixer);
const step = (dt: number, n = 1): Op[] => Array.from({ length: n }, () => (w: Way) => void w.mixer.update(dt));
/** The same of the model's second mixer; a step of both (the second after the first: the last to write has a property). */
const on2 = (clip: string, fn: (a: THREE.AnimationAction) => void): Op => (w) => fn(w.second.action(clip) as THREE.AnimationAction);
const step2 = (dt: number, n = 1): Op[] => Array.from({ length: n }, () => (w: Way) => void w.second.mixer.update(dt));
const both = (dt: number, n = 1): Op[] => Array.from({ length: n }, () => (w: Way) => { w.mixer.update(dt); w.second.mixer.update(dt); });

const results: { model: string; script: string; steps: number; hosted: number; scripted: number; watched: number; exact: boolean; moved: number }[] = [];

function run(m: Model, name: string, ops: Op[], prepare?: (w: Way) => void, ways: Lib[] = ["hosted", "scripted", "watched"]): void {
  const ref = three(m);
  const others = ways.map((l) => ours(m, l as "hosted"));
  for (const w of [ref, ...others]) prepare?.(w);
  const worst: Record<string, number> = { hosted: 0, scripted: 0, watched: 0 };
  let exact = true, steps = 0, moved = 0;
  const rest = ref.pose();
  for (const op of ops) {
    op(ref);
    for (const w of others) op(w);
    const want = ref.pose(), objects = ref.objects!();
    steps++;
    moved = Math.max(moved, apart(m, want, rest));
    for (const w of others) {
      const got = w.pose();
      const d = apart(m, got, want);
      if (process.env.CHECK_DEBUG && name.includes(process.env.CHECK_DEBUG) && w.lib === "hosted" && d > 1e-4 && worst.hosted! <= 1e-4) {
        const k = [...got].findIndex((v, i) => Math.abs(v - want[i]!) > 1e-4);
        console.log(`DEBUG ${m.uri} / ${name}: step ${steps}, number ${k} (node ${Math.floor(k / 10)}, component ${k % 10}): engine ${got[k]}, three ${want[k]}`);
        console.log(`DEBUG pose sent: ${JSON.stringify((w as unknown as { last(): unknown }).last())}`);
        console.log(`DEBUG three's actions: ${JSON.stringify((ref.mixer as unknown as { _actions: THREE.AnimationAction[]; _nActiveActions: number })._actions.slice(0, (ref.mixer as unknown as { _nActiveActions: number })._nActiveActions).map((a) => ({ clip: a.getClip().name, time: a.time, weight: a.getEffectiveWeight(), enabled: a.enabled, paused: a.paused, loop: a.loop })))}`);
      }
      worst[w.lib] = Math.max(worst[w.lib]!, d);
      if (w.lib === "scripted") {
        // The script's own numbers: three.js's, bit for bit.
        const got = w.objects!();
        for (let k = 0; k < got.length && exact; k++) exact = Object.is(got[k], objects[k]) || (got[k] === 0 && objects[k] === 0);
      }
      if (w.lib === "watched") worst.watched = Math.max(worst.watched!, apart(m, w.objects!(), want));
    }
  }
  // (three.js's mixer is done with: its actions stopped, so the next run starts from the file's pose.)
  for (const x of [ref.second.mixer, ref.mixer] as THREE.AnimationMixer[]) {
    x.stopAllAction();
    x.uncacheRoot(m.gltf.scene);
  }
  const row = { model: m.uri.split("/").pop()!, script: name, steps, hosted: worst.hosted!, scripted: worst.scripted!, watched: worst.watched!, exact, moved };
  results.push(row);
  checked += steps * others.length;
  const TOL = 2e-5;
  if (ways.includes("hosted") && row.hosted > TOL) fail(`${row.model} / ${name}: the engine's blend is ${row.hosted.toExponential(2)} from three.js's`);
  if (ways.includes("scripted") && (row.scripted > TOL || !exact)) fail(`${row.model} / ${name}: the script's sampling is ${exact ? "" : "not three.js's bit for bit, and "}${row.scripted.toExponential(2)} from it as the engine poses it`);
  if (ways.includes("watched") && row.watched > TOL) fail(`${row.model} / ${name}: the nodes' objects are ${row.watched.toExponential(2)} from three.js's`);
  if (moved < 1e-3) fail(`${row.model} / ${name}: the script of calls moves nothing (${moved})`);
}

function scripts(clips: string[]): [string, Op[]][] {
  const [a, b, c, d] = clips as [string, string, string, string];
  const irregular = [0.016, 0.033, 0, 0.1, 0.007, 0.25, 0.016, 0.016, 0.4, 0.016];
  return [
    ["one clip, looping", [on(a, (x) => x.play()), ...step(1 / 30, 45), ...irregular.flatMap((dt) => step(dt))]],
    ["cross-fade, then with a warp", [
      on(a, (x) => x.play()), ...step(1 / 30, 10),
      pair(a, b, (x, y) => { y.play(); x.crossFadeTo(y, 0.5, false); }), ...step(1 / 30, 22),
      pair(b, c, (x, y) => { y.play(); x.crossFadeTo(y, 0.4, true); }), ...step(1 / 30, 20),
    ]],
    ["weights that sum to less than 1, then more", [
      on(a, (x) => x.setEffectiveWeight(0.3).play()), on(b, (x) => x.setEffectiveWeight(0.2).play()), ...step(1 / 24, 8),
      on(c, (x) => x.setEffectiveWeight(0.9).play()), ...step(1 / 24, 8),
      on(a, (x) => x.setEffectiveWeight(0)), ...step(1 / 24, 4),
    ]],
    ["once and held, ping-pong, backwards, paused, stopped", [
      on(a, (x) => { x.setLoop(THREE.LoopOnce, 1); x.clampWhenFinished = true; x.play(); }), ...step(0.21, 12),
      on(b, (x) => x.setLoop(THREE.LoopPingPong, 3).play()), ...step(0.17, 30),
      on(c, (x) => { x.timeScale = -1.5; x.play(); }), ...step(0.05, 12),
      on(c, (x) => { x.paused = true; }), ...step(0.05, 3),
      on(c, (x) => { x.paused = false; }), on(a, (x) => x.stop()), ...step(0.05, 4),
      mixer((x) => x.stopAllAction()), ...step(0.05, 2),
    ]],
    ["fades in and out, a scheduled start, the mixer's own time scale", [
      on(a, (x) => x.play().fadeIn(0.3)), ...step(1 / 30, 6),
      on(b, (x) => x.play().fadeIn(0.5)), on(a, (x) => x.fadeOut(0.4)), ...step(1 / 30, 9),
      on(c, (x) => x.startAt(1.2).play()), mixer((x) => { x.timeScale = 0.5; }), ...step(1 / 30, 30),
      on(d, (x) => x.play().warp(0.2, 2, 0.5)), mixer((x) => { x.timeScale = 1; }), ...step(1 / 30, 20),
      on(b, (x) => x.halt(0.3)), ...step(1 / 30, 14),
      mixer((x) => x.setTime(2.345)), ...step(1 / 30, 3),
    ]],
  ];
}

/** A script of random calls on four clips (seeded: mulberry32). */
function random(seed: number, clips: string[]): Op[] {
  let s = seed >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const clip = () => clips[Math.floor(rnd() * clips.length)]!;
  const ops: Op[] = [on(clips[0]!, (x) => x.play())];
  for (let k = 0; k < 160; k++) {
    const r = rnd(), a = clip(), b = clip(), u = rnd(), v = rnd();
    if (r < 0.1) ops.push(on(a, (x) => x.play()));
    else if (r < 0.16) ops.push(on(a, (x) => x.stop()));
    else if (r < 0.26 && a !== b) ops.push(pair(a, b, (x, y) => { y.play(); x.crossFadeTo(y, 0.1 + u * 0.6, v < 0.5); }));
    else if (r < 0.32) ops.push(on(a, (x) => x.setEffectiveWeight(u * 1.4)));
    else if (r < 0.37) ops.push(on(a, (x) => x.fadeIn(0.1 + u * 0.5)));
    else if (r < 0.42) ops.push(on(a, (x) => x.fadeOut(0.1 + u * 0.5)));
    else if (r < 0.46) ops.push(on(a, (x) => { x.timeScale = (u - 0.3) * 3; }));
    else if (r < 0.5) ops.push(on(a, (x) => x.setLoop([THREE.LoopOnce, THREE.LoopRepeat, THREE.LoopPingPong][Math.floor(u * 3)] as THREE.AnimationActionLoopStyles, 1 + Math.floor(v * 3))));
    else if (r < 0.53) ops.push(on(a, (x) => { x.paused = u < 0.5; }));
    else if (r < 0.56) ops.push(on(a, (x) => { x.clampWhenFinished = u < 0.5; }));
    else if (r < 0.58) ops.push(on(a, (x) => x.reset()));
    else if (r < 0.6) ops.push(mixer((x) => { x.timeScale = 0.25 + u * 2; }));
    ops.push(...step(u < 0.1 ? 0 : 0.005 + v * 0.12));
  }
  return ops;
}

// ---- the models
const models = ["tests/render/data/morph-blend.glb", "assets/quaternius/ual/UAL1_Standard.glb"].filter((u) => existsSync(join(repoRoot, u)));
for (const uri of models) {
  const m = await load(uri);
  const names = m.gltf.animations.map((c) => c.name);
  // (A character's: clips that move the whole body differently. The fixture's: its four, morph targets and steps among them.)
  const clips = names.includes("Walk_Loop") ? ["Walk_Loop", "Jog_Fwd_Loop", "Idle_Loop", "Punch_Jab"] : names.slice(0, 4);
  for (const [name, ops] of scripts(clips)) run(m, name, ops);
  for (let seed = 1; seed <= SEEDS; seed++) run(m, `random calls, seed ${seed}`, random(seed, clips));
  // Two mixers on one model: each a blend of its own, the one that updated last over the other on what its clips
  // animate (a later clip that animates part of what the first does, or all, or none of it); a mixer left behind,
  // and one made anew in its place.
  for (const [a, b] of [[clips[1]!, clips[0]!], [clips[0]!, clips[2]!], [clips[0]!, clips[1]!]]) {
    run(m, `two mixers: ${a}, then ${b} over it`, [
      on(a, (x) => x.play()), ...step(1 / 30, 8),
      on2(b, (x) => x.play()), ...both(1 / 30, 14),
      on(a, (x) => { x.timeScale = 0.5; }), ...both(1 / 30, 6),
      ...step2(1 / 30, 8),
    ]);
  }
  run(m, "a mixer left behind, another made anew on the same clip", [on(clips[1]!, (x) => x.play()), ...step(1 / 30, 9), on2(clips[1]!, (x) => x.play()), ...step2(1 / 30, 12)]);
  // Clips scene code makes of the file's: additive ones over a plain one, and a part of one. The mixer samples these
  // itself (hosted is not a way to play them: the model becomes the script's to pose).
  const derive = (w: Way) => {
    w.derive("additive", (L, all) => L.AnimationUtils.makeClipAdditive((all as THREE.AnimationClip[]).find((c) => c.name === clips[1])!.clone() as never) as never);
    w.derive("part", (L, all) => L.AnimationUtils.subclip((all as THREE.AnimationClip[]).find((c) => c.name === clips[0]) as never, "part", 3, 14, 30) as never);
  };
  run(m, "an additive clip over a plain one, and a part of a clip", [
    on(clips[2]!, (x) => x.play()), ...step(1 / 30, 5),
    on("additive", (x) => { x.blendMode = THREE.AdditiveAnimationBlendMode; x.setEffectiveWeight(0.6).play(); }), ...step(1 / 30, 15),
    on("part", (x) => x.play().fadeIn(0.2)), ...step(1 / 30, 20),
    on("additive", (x) => x.fadeOut(0.2)), ...step(1 / 30, 10),
  ], derive, ["scripted"]);
}

// ---- a model's nodes as objects: what scene code changes holds as three.js's mixer leaves it
{
  const m = await load("tests/render/data/morph-blend.glb");
  const w = ours(m, "watched");
  const model = (w.mixer as RT.AnimationMixer).getRoot() as RT.GLTFModel;
  const tip = model.getObjectByName("tip")!, root = model.getObjectByName("root")!, blob = model.getObjectByName("blob") as RT.Object3D & { morphTargetInfluences: number[]; morphTargetDictionary: Record<string, number> };
  const expect = (what: string, ok: boolean) => {
    checked++;
    if (!ok) fail(`nodes as objects: ${what}`);
  };
  expect("a joint is a Bone, a mesh node has its targets by name", (tip as RT.Bone).isBone === true && blob.morphTargetDictionary.lift === 0 && blob.morphTargetInfluences[0] === 0.5);
  (w.action("bend") as RT.AnimationAction).play();
  w.mixer.update(0.5);
  expect("the tip's object is where the clip puts it", Math.abs(tip.quaternion.z - Math.sin(Math.PI / 8)) < 1e-6);
  // A node no clip animates keeps what scene code gave it; one a clip animates is the clip's again at the next update.
  root.position.set(0, 0.25, 0);
  tip.quaternion.set(0, 0, 0, 1);
  blob.morphTargetInfluences[0] = 1;
  let pose = w.pose();
  expect("the engine has what scene code set (a node, an animated node for this frame, a weight)", pose[11] === 0.25 && pose[26] === 1 && pose[42] === 1);
  w.mixer.update(0.25);
  pose = w.pose();
  expect("after the next update: the animated node is the clip's, the others scene code's", Math.abs(pose[25]! - Math.sin((67.5 * Math.PI) / 360)) < 1e-6 && pose[11] === 0.25 && pose[42] === 1);
  (w.action("bend") as RT.AnimationAction).stop();
  pose = w.pose();
  expect("stopped: the node is back as the file has it", pose[25] === 0 && pose[26] === 1 && tip.quaternion.w === 1);
}

console.log("| model | script of calls | steps | engine's blend | script's sampling | nodes as objects | moved |");
console.log("| --- | --- | --- | --- | --- | --- | --- |");
const cell = (v: number, on: boolean) => (on ? v.toExponential(1) : "-");
for (const r of results) console.log(`| ${r.model} | ${r.script} | ${r.steps} | ${cell(r.hosted, !r.script.startsWith("an additive"))} | ${cell(r.scripted, true)}${r.exact ? ", exact" : ", NOT exact"} | ${cell(r.watched, !r.script.startsWith("an additive"))} | ${r.moved.toFixed(2)} |`);
console.log(`${failed ? "FAIL" : "PASS"}: ${checked} poses compared with three.js r${THREE.REVISION}'s, ${failed} apart`);
if (opt("--json")) writeFileSync(opt("--json")!, JSON.stringify({ three: THREE.REVISION, checked, failed, results }, null, 2));
process.exit(failed ? 1 : 0);
