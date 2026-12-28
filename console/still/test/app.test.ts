import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { Color, Vector3 } from "three/webgpu";
import { filmed } from "../../../packages/three/src/prepare/still-light.ts";
import { declared, type StillApp } from "../app/declare.ts";
import { BUTTONS, NOWHERE, type Pad, type Picture, type Play, type World } from "../../../packages/three/src/prepare/play.ts";

const app: StillApp = {
  moments: [8, 12, 20].map((at, i) => ({ at, exposure: 0.5, sun: new Color(i, i, 0), sky: { all: new Color(0.2, 0.4, 0.8) }, lamps: { street: new Color(at > 18 ? 1 : 0, 0, 0) } })),
  sky: (way, { sky }) => sky.all!.clone().multiplyScalar(1 + Math.exp(-3 * Math.abs(way.y))),
  haze: ({ sky }) => sky.all!.clone(),
  reach: 100,
  glow: (key) => (key === "sign" ? 2 : 1),
  map: (key) => (key === "wall" ? { file: "wall.jpg", scale: 4 } : undefined),
  route: [[0, 1.6, 0], [10, 1.6, 0], [10, 1.6, 10], [0, 1.6, 10]],
  speed: 2, hours: [8, 20],
};
const plan = { surfaces: [{ key: "wall" }, { key: "sign" }] as never, world: [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 100, 0, 5, 1], sky: ["all"], groups: ["street"] };

test("grey stays grey on film, and more light is brighter", () => {
  let before = -1;
  for (const v of [0, 0.01, 0.05, 0.18, 0.5, 1, 4, 16]) {
    const [r, g, b] = filmed([v, v, v]);
    assert.ok(Math.max(r, g, b) - Math.min(r, g, b) < 0.004, `${v}: ${r} ${g} ${b}`);
    assert.ok(g >= before);
    before = g;
  }
});
test("an app is asked once for each moment", () => {
  const made = declared(app, plan);
  assert.deepEqual(made.moments.map((m) => m.glow), [{ wall: 1, sign: 2 }, { wall: 1, sign: 2 }, { wall: 1, sign: 2 }]);
  assert.deepEqual(Object.keys(made.maps), ["wall"]);
  assert.ok(made.band === 2 || made.band === 3, `${made.band}`);
  const [bright, dark] = [2, 1].map((f) => filmed([0.1 * f, 0.2 * f, 0.4 * f]));
  made.moments[0]!.horizon.forEach((v, k) => assert.ok(Math.abs(v - bright![k]!) < 0.03));
  made.moments[0]!.zenith.forEach((v, k) => assert.ok(Math.abs(v - dark![k]!) < 0.03));
  // The route is as long as its line, in even steps.
  assert.ok(Math.abs(Math.hypot(...[0, 1, 2].map((k) => made.route[1]![k]! - made.route[0]![k]!)) - made.step) < 0.02);
  assert.throws(() => declared({ ...app, moments: [...app.moments].reverse() }, plan), /in order/);
  assert.throws(() => declared(app, { ...plan, groups: ["street", "signs"] }), /signs/);
});
test("weather is said for each moment, and what gets wet for each surface", () => {
  // An app that says nothing has none.
  assert.deepEqual(made.moments.map(({ wetness, rain }) => [wetness, rain]), [[0, 0], [0, 0], [0, 0]]);
  assert.deepEqual(made.wets, {});
  const rainy: StillApp = { ...app, moments: app.moments.map((m, i) => ({ ...m, wetness: i / 2, rain: i === 2 ? 0.7 : 0 })), wets: (key) => (key === "sign" ? 0.8 : 0) }, told = declared(rainy, plan);
  assert.deepEqual(told.moments.map(({ wetness, rain }) => [wetness, rain]), [[0, 0], [0.5, 0], [1, 0.7]]);
  assert.deepEqual(told.wets, { sign: 0.8 });
  assert.throws(() => declared({ ...app, moments: app.moments.map((m) => ({ ...m, rain: 3 })) }, plan), /rain of 3 at 8/);
});

/** Runs the script that all consoles compile, on a host of this test's: the walk, or a game's own. */
async function walk(files: Record<string, Float32Array | Uint8Array>, play?: Play) {
  const sent = new Map<number, Float32Array | Uint8Array>();
  let step: ((...n: number[]) => void) | undefined;
  Object.assign(globalThis, { host: {
    size: (name: string) => files[name]?.byteLength ?? -1, load: (name: string, into: Float32Array) => { into.set(files[name]!); return into.byteLength; },
    submit: (channel: number, data: Float32Array | Uint8Array) => { sent.set(channel, data.slice() as never); }, frame: (fn: typeof step) => { step = fn; }, receive: () => 0, log() {},
  } });
  const it = `host:${Math.random()}`;
  const hooks = registerHooks({
    // Every run has modules of its own: they read their files as they load.
    resolve: (name, context, next) => {
      if (name === "node:wasi") return { url: it, format: "module", shortCircuit: true };
      const found = next(name, context);
      return name.startsWith(".") && context.parentURL?.endsWith(it) ? { ...found, url: `${found.url}?${it}` } : found;
    },
    load: (url, context, next) => (url === it ? { format: "module", shortCircuit: true, source: `const h = globalThis.host; export const { ${["size", "load", "submit", "frame", "receive", "log"].join(", ")} } = h` } : next(url, context)),
  });
  if (play) (await import(`../app/player.ts?${it}`) as typeof import("../app/player.ts")).run(play);
  else await import(`../app/walk.ts?${it}`);
  hooks.deregister();
  return { sent, frame: (...n: number[]) => step!(...n) };
}
const made = declared(app, plan), wide = 8, deep = 8;
/** A place of the world along the axes of the file. */
const at = (p: number[]) => [0, 1, 2].map((k) => made.inside[k]! * p[0]! + made.inside[k + 4]! * p[1]! + made.inside[k + 8]! * p[2]! + made.inside[k + 12]!);
/** The files of a scene, as dress.py writes them. `weather`: how wet it is at each moment, then how hard it rains. `movers`: a row for
 *  each kind, then their lines. */
function scene(weather = [0, 0, 0, 0, 0, 0], high = (_x: number, _z: number) => 0.5, movers: number[] = [], lines: number[] = []) {
  const now = made.moments, ground = Array.from({ length: wide * deep }, (_, i) => (i % wide > 6 ? NOWHERE : high(-3 + 2 * ((i % wide) + 0.5), -3 + 2 * (Math.floor(i / wide) + 0.5))));
  return {
    "place.bin": Float32Array.from([
      now.length, Math.log2(Math.E) / made.reach, made.band, 2, -3, -3, wide, deep,
      ...[0, 1, 2, 3].flatMap((c) => made.inside.slice(4 * c, 4 * c + 3)), ...now.map((m) => m.at), ...now.flatMap((m) => m.haze), ...now.flatMap((m) => m.zenith), ...now.flatMap((m) => m.horizon), ...weather, ...ground,
    ]),
    "route.bin": Float32Array.from([made.route.length, made.step, made.speed, made.ahead, made.lift, made.fov, ...made.hours, now[0]!.at, now.at(-1)!.at, movers.length / 7, ...made.route.flat(), ...movers, ...lines]),
    "cast.bin": Float32Array.from([0, 1, 0, 0, 0, 0, 0, -1, 1, 1, 0]),
  };
}
test("the walk follows its route, and a stick takes over", async () => {
  const { sent, frame } = await walk(scene()), view = () => sent.get(1) as Float32Array, params = () => sent.get(2) as Float32Array;
  assert.equal(new TextDecoder().decode(sent.get(0)!), "p_moments\0p_haze\0p_zenith\0p_horizon\0p_up\0p_air\0p_band\0p_sun\0p_water\0p_east\0p_south\0\0");
  frame(0, 0, 0, 0, 0, 0);
  at(made.route[0]!).forEach((v, k) => assert.ok(Math.abs(v - view()[9 + k]!) < 1e-3, "it starts on the route"));
  assert.equal(view().length, 40);
  assert.equal(view()[29], 0, "dry ground mirrors nothing");
  assert.deepEqual([...params().subarray(0, 4)], [1, 0, 0, 0]);
  // The scene's own axes: the world's y is its z.
  assert.deepEqual([...params().subarray(16, 19)].map((v) => Math.abs(Math.round(v))), [0, 0, 1]);
  for (const [a, b] of [[0, 3], [3, 6], [0, 6]]) assert.ok(Math.abs(new Vector3().fromArray(view(), a).dot(new Vector3().fromArray(view(), b))) < 1e-5);
  // Halfway round it is halfway between the hours: 14, a quarter of the way from 12 to 20.
  const round = (made.route.length * made.step) / made.speed;
  for (let i = 0; i < 100; i++) frame(round / 200, 0, 0, 0, 0, 0);
  [0, 0.75, 0.25, 0].forEach((v, k) => assert.ok(Math.abs(params()[k]! - v) < 0.01));
  // A stick: the eye goes over the ground and no further than that.
  const before = view().slice(9, 12);
  for (let i = 0; i < 600; i++) frame(1 / 30, 0, 0, 0, 0.5, 0);
  assert.ok(Math.hypot(...[0, 1, 2].map((k) => view()[9 + k]! - before[k]!)) < 1, `looking around moves nothing but up or down: ${before} ${view().slice(9, 12)}`);
  for (let i = 0; i < 900; i++) frame(1 / 30, 0, 0, -1, 0, 0);
  const inWorld = (() => { const [x, y, z] = [...view().subarray(9, 12)]; return at([0, 0, 0]).map((o, k) => o - [x!, y!, z!][k]!); })();
  assert.ok(Math.abs(Math.abs(inWorld[2]!) - 2.15) < 0.01, `${inWorld}`);
  frame(1 / 30, 0x4000, 0, 0, 0, 0);
  assert.ok(Math.abs(view()[9 + 2]! - at([0, 1.6, 0])[2]!) < 1e-3, "back on the route");
});
test("what moves goes along its line, in the light of where it is", async () => {
  // Two cars on a line of 40 m along x, 2 m a step, and one walker of three poses who stands. White light of 2 from above in
  // the west and of 1 in the east, and the sun only there: it comes from +x.
  const line = Array.from({ length: 21 }, (_, i) => [2 * i, 0, 4]), most = 2;
  const files = scene(undefined, undefined, [0, 0, 2, 4, 2, line.length, 1, 1, 1.5, 1, 0, 1, 2, 1], [...line.flat(), 10, 0, 0, 10, 0, 1]);
  // Two bodies: the car is model 0, the walker 1 to 3.
  const cast = Float32Array.from([2, 20, 0, 0, 2, 1, most, -1, 5, 8, 9, ...app.moments.flatMap(() => [3, 2, 1, 1, 0, 0]), 0, 1, 1, 3]);
  const root = (v: number) => Math.round(255 * Math.sqrt(v)), square = (up: number, sun: number) => [...Array(6).fill(0), ...Array(3).fill(root(up / most)), ...Array(9).fill(0), root(sun), root(1)];
  const air = Uint8Array.from([square(2, 0), square(1, 1)].flatMap((s) => app.moments.flatMap(() => s)));
  const { sent, frame } = await walk({ ...files, "cast.bin": cast, "air.bin": air, "models.bin": new TextEncoder().encode("0.0\x001.0\x001.1\x001.2\0\0") });
  assert.equal(new TextDecoder().decode(sent.get(6)!), "0.0\x001.0\x001.1\x001.2\0\0");
  const node = (n: number) => (sent.get(4) as Float32Array).subarray(32 * n, 32 * n + 32);
  const near = (got: ArrayLike<number>, want: number[], what: string, by = 1e-3) => want.forEach((v, k) => assert.ok(Math.abs(got[k]! - v) < by, `${what}: ${Array.from(got)}, not ${want}`));
  const place = (n: number) => [node(n)[7]!, node(n)[11]!, node(n)[15]!];
  frame(0, 0, 0, 0, 0, 0);
  assert.equal((sent.get(4) as Float32Array).length, 3 * 32);
  assert.deepEqual([0, 1, 2].map((n) => [node(n)[0], node(n)[1]]), [[0, -1], [0, -1], [1, -1]]);
  near(place(0), at([0, 0, 4]), "the first car, where its line begins");
  near(place(1), at([20, 0, 4]), "the second, halfway along");
  // Its own z leads: a metre before the first car is a metre on along x. Its y is up.
  const before = [0, 1, 2].map((k) => place(0)[k]! + node(0)[4 + 4 * k + 2]!), over = [0, 1, 2].map((k) => place(0)[k]! + node(0)[4 + 4 * k + 1]!);
  near(before, at([1, 0, 4]), "ahead");
  near(over, at([0, 1, 4]), "above");
  // Two metres a second, five seconds: 20 m at 4 m/s.
  for (let i = 0; i < 100; i++) frame(0.05, 0, 0, 0, 0, 0);
  near(place(0), at([20, 0, 4]), "after five seconds", 0.02);
  // Light: a sixth of all six sides, and what a surface that faces up gets more than one that faces down. In the middle of
  // the two squares both are half of each.
  const [mean, more] = [1.5 / 6, 1.5 / 2];
  near(node(0).subarray(16, 20), [0, more, 0, mean], "light", 0.02);
  // Where the sun is, along its own axes: before it. How much of it is seen, and how open the sky is, come with it.
  near(node(0).subarray(28, 31).map((v) => Math.sign(v) * +(Math.abs(v) > 0.05)), [0, 0, 1], "the sun");
  // One who walks on the spot goes through three poses in a second and a half.
  const seen = new Set<number>();
  for (let i = 0; i < 40; i++) { frame(0.05, 0, 0, 0, 0, 0); seen.add(node(2)[0]!); }
  assert.deepEqual([...seen].sort(), [1, 2, 3]);
  near((sent.get(2) as Float32Array).subarray(28, 31), [3, 2, 1], "the sun's own light");
});
/** What `rows` of a node, or a plane, make of a place of the file. */
const over = (n: ArrayLike<number>, p: number[]) => n[0]! * p[0]! + n[1]! * p[1]! + n[2]! * p[2]! + n[3]!;
test("wet ground mirrors in the plane that it has before the eye", async () => {
  // It rises by 5 cm a metre along x, and is wet at the second moment alone.
  const { sent, frame } = await walk(scene([0, 1, 0, 0, 0, 0], (x) => 0.05 * x)), view = () => sent.get(1) as Float32Array, params = () => sent.get(2) as Float32Array;
  frame(0, 0, 0, 0, 0, 0);
  assert.equal(view()[29], 0, "the first moment is dry");
  const round = (made.route.length * made.step) / made.speed;
  for (let i = 0; i < 40; i++) frame(round / 200, 0, 0, 0, 0, 0);
  assert.ok(view()[29]! > 0);
  const plane = view().subarray(24, 28), eye = [...view().subarray(9, 12)];
  assert.ok(Math.abs(Math.hypot(plane[0]!, plane[1]!, plane[2]!) - 1) < 1e-5);
  // The ground is on it, and what is a metre higher is a metre above.
  for (const [x, z] of [[1, 1], [6, 3], [8, 7]]) {
    assert.ok(Math.abs(over(plane, at([x!, 0.05 * x!, z!]))) < 0.02, `${x} ${z}: ${over(plane, at([x!, 0.05 * x!, z!]))}`);
    assert.ok(Math.abs(over(plane, at([x!, 0.05 * x! + 1, z!])) - 1) < 0.02);
  }
  // The materials count from the eye.
  const water = params().subarray(32, 36);
  assert.ok(Math.abs(water[3]! - over(plane, eye)) < 1e-4);
  // A repeat of the pools is 12 m, and they stay where they are in the world.
  const [east, south] = [params().slice(36, 40), params().slice(40, 44)], uv = (p: number[]) => [east, south].map((n) => over(n, p.map((v, k) => v - view()[9 + k]!)));
  const here = uv(at([3, 0, 4])), there = uv(at([15, 0, 4]));
  assert.ok(Math.abs(there[0]! - here[0]! - 1) < 1e-4 && Math.abs(there[1]! - here[1]!) < 1e-4);
  frame(round / 200, 0, 0, 0, 0, 0);
  const east2 = params().slice(36, 40), later = over(east2, at([3, 0, 4]).map((v, k) => v - view()[9 + k]!));
  assert.ok(Math.abs(later - here[0]! - Math.round(later - here[0]!)) < 1e-4);
});
test("rain falls around the eye, and not under a roof", async () => {
  // Sky over the west of x = 0 alone, in squares of 20 m: between their middles, a fifth of it is there up to x = 6; model 0 is the rain, in blocks of 5 m that repeat every 8.
  const root = (v: number) => Math.round(255 * Math.sqrt(v)), square = (sky: number) => [...Array(18).fill(root(0.5)), 0, root(sky)];
  const files = { "cast.bin": Float32Array.from([0, 20, -20, -20, 4, 2, 1, 0, 5, 8, 9, ...app.moments.flatMap(() => [0, 0, 0, 0, 1, 0])]), "models.bin": new TextEncoder().encode("rain\0\0") };
  const over = (sky: number[]) => Uint8Array.from([0, 1].flatMap(() => sky.flatMap((s) => app.moments.flatMap(() => square(s)))));
  const { sent, frame } = await walk({ ...scene([0, 0, 0, 0.5, 0.5, 0.5]), ...files, "air.bin": over([1, 0, 0, 0]) });
  const nodes = () => Array.from({ length: 16 }, (_, n) => (sent.get(4) as Float32Array).slice(32 * n, 32 * n + 32));
  /** Where a node is in the world: the file has the world's z as its y, turned round (`plan.world`). */
  const place = (n: Float32Array) => { const p = [n[7]!, n[11]!, n[15]!], o = at([0, 0, 0]); return [0, 1, 2].map((a) => { const e = at([0, 1, 2].map((k) => +(k === a))); return [0, 1, 2].reduce((s, k) => s + (p[k]! - o[k]!) * (e[k]! - o[k]!), 0); }); };
  frame(0, 0, 0, 0, 0, 0);
  const first = nodes().map(place), eye = made.route[0]!;
  // Sixteen blocks on even places of the world around the eye, from below it to above.
  assert.equal(new Set(first.map(([x, , z]) => `${Math.round(x!)},${Math.round(z!)}`)).size, 16);
  for (const [x, y, z] of first) {
    assert.ok(Math.abs(x! / 5 - Math.round(x! / 5)) < 1e-4 && Math.abs(z! / 5 - Math.round(z! / 5)) < 1e-4);
    assert.ok(y! <= eye[1]! - 4 + 1e-3 && y! + 16 >= eye[1]! + 4 - 1e-3, `${y}`);
  }
  // Those with no sky above are hidden, and none is in the mirror.
  nodes().forEach((n, k) => assert.equal(n[2], first[k]![0]! + 2.5 < 6 ? 6 : 7, `${first[k]}`));
  assert.deepEqual([6, 7].map((h) => nodes().filter((n) => n[2] === h).length), [12, 4]);
  assert.ok(nodes()[0]![19]! > 0.2);
  // It falls: nine metres a second, and begins again after eight.
  frame(0.1, 0, 0, 0, 0, 0);
  const fell = (first[0]![1]! - place(nodes()[0]!)[1]! + 8) % 8;
  assert.ok(Math.abs(fell - 0.9) < 0.05, `${fell}`);
  // Wherever the eye goes: sixteen blocks around it, and those that are new know their own sky.
  for (let i = 0; i < 40; i++) {
    frame(made.route.length * made.step / made.speed / 40, 0, 0, 0, 0, 0);
    const now = nodes().map(place), [x, , z] = [0, 1, 2].map((k) => (sent.get(1) as Float32Array)[9 + k]!);
    assert.equal(new Set(now.map(([x, , z]) => `${Math.round(x!)},${Math.round(z!)}`)).size, 16);
    const eye = place(Float32Array.from({ length: 32 }, (_, k) => (k === 7 ? x! : k === 15 ? z! : k === 11 ? (sent.get(1) as Float32Array)[10]! : 0)));
    nodes().forEach((n, k) => {
      assert.equal(n[2], now[k]![0]! + 2.5 < 6 ? 6 : 7, `${now[k]}`);
      for (const a of [0, 2]) assert.ok(now[k]![a]! - eye[a]! > -12.6 && now[k]![a]! - eye[a]! < 7.6, `${now[k]} around ${eye}`);
    });
  }
});
test("a game brings its own script: where the eye is, what stands where, and what the buttons do", async () => {
  const picture: Picture = { eye: { x: 2, y: 3, z: 4 }, yaw: Math.PI / 2, pitch: 0, fov: 60, at: 10, shown: [
    { body: 1, hidden: false, x: 1, y: 2, z: 3, yaw: 0, pitch: 0, roll: 0, phase: 2.7 }, { body: 0, hidden: true, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, phase: 0 },
    { body: 0, hidden: false, x: 1, y: 2, z: 3, yaw: Math.PI / 2, pitch: 0.3, roll: 0.4, phase: 0 },
  ] };
  let world!: World;
  const pads: Pad[] = [], cast = Float32Array.from([2, 1, 0, 0, 0, 0, 1, -1, 1, 1, 0, ...app.moments.flatMap(() => [0, 0, 0, 0, 1, 0]), 0, 1, 1, 3]);
  const { sent, frame } = await walk({ ...scene(undefined, (x, z) => x + 10 * z), "cast.bin": cast, "models.bin": new TextEncoder().encode("0.0\x001.0\x001.1\x001.2\0\0") }, (its) => {
    world = its;
    return { picture, advance: (_seconds, pad) => { pads.push(structuredClone(pad)); } };
  });
  frame(1 / 30, 0x4000 | 0x20, 0.1, -0.2, 0.3, -0.4);
  frame(1 / 30, 0x4000, 0, 0, 0, 0);
  assert.deepEqual(pads[0], { move: { x: 0.1, y: -0.2 }, look: { x: 0.3, y: -0.4 }, held: (1 << BUTTONS.south) | (1 << BUTTONS.right), pressed: (1 << BUTTONS.south) | (1 << BUTTONS.right) });
  assert.deepEqual([pads[1]!.held, pads[1]!.pressed], [1 << BUTTONS.south, 0]);
  const near = (got: ArrayLike<number>, want: number[], what: string) => want.forEach((v, k) => assert.ok(Math.abs(got[k]! - v) < 1e-5, `${what}: ${Array.from(got)}, not ${want}`));
  const view = sent.get(1) as Float32Array, params = sent.get(2) as Float32Array, away = at([0, 0, 0]), along = (p: number[]) => at(p).map((v, k) => v - away[k]!);
  near(view.subarray(9, 12), at([2, 3, 4]), "the eye");
  near(view.subarray(6, 9), along([0, 0, 1]), "it looks along z");
  assert.equal(view[12], 60);
  near(params.subarray(0, 4), [0.5, 0.5, 0, 0], "ten is between eight and twelve");
  const node = (n: number) => (sent.get(4) as Float32Array).subarray(32 * n, 32 * n + 32), column = (n: number, k: number) => [4, 8, 12].map((r) => node(n)[r + k]!);
  // Its third pose, for two thirds of a round and a little more. It looks along x, and stands upright.
  assert.deepEqual([0, 1, 2].map((n) => [node(n)[0], node(n)[2]]), [[3, 0], [0, 7], [0, 0]]);
  near(column(0, 2), along([1, 0, 0]), "forwards");
  near(column(0, 1), along([0, 1, 0]), "up");
  near(column(0, 3), at([1, 2, 3]), "its place");
  // Along z, uphill, and over to its right: that is where -x is from there.
  near(column(2, 2), along([0, Math.sin(0.3), Math.cos(0.3)]), "uphill");
  assert.ok(column(2, 1).reduce((s, v, k) => s + v * along([-1, 0, 0])[k]!, 0) > 0.3, "it leans to its right");
  for (const n of [0, 2]) { const [x, y, z] = [0, 1, 2].map((k) => new Vector3(...column(n, k) as [number, number, number])); assert.ok(x!.clone().cross(y!).distanceTo(z!) < 1e-5); }
  // The ground, and room beside a wall: there is none from x = 11 on.
  assert.ok(Math.abs(world.floor(4, 5) - 54) < 1e-3);
  assert.equal(world.floor(11.5, 5), NOWHERE);
  assert.deepEqual([world.inside(9, 5, 1), world.inside(10.5, 5, 1), world.inside(10.5, 5, 0.2)], [true, false, true]);
});
