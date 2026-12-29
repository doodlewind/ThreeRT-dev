import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { Color, Vector3 } from "three/webgpu";
import { filmed } from "../../../packages/three/src/prepare/still-light.ts";
import { type ByHours, declared, type StillApp, type Walk } from "../app/declare.ts";
import type { Look } from "../../../packages/three/src/prepare/file.ts";
import { layouts, materials } from "../app/materials.ts";
import { BUTTONS, type Light, NOWHERE, still, type Pad, type Picture, type Play, type World } from "../../../packages/three/src/prepare/play.ts";

const app: ByHours & Walk & StillApp = {
  moments: [8, 12, 20].map((at, i) => ({ at, exposure: 0.5, sun: new Color(i, i, 0), sky: { all: new Color(0.2, 0.4, 0.8) }, lamps: { street: new Color(at > 18 ? 1 : 0, 0, 0) } })),
  sky: (way, { sky }) => sky.all!.clone().multiplyScalar(1 + Math.exp(-3 * Math.abs(way.y))),
  haze: ({ sky }) => sky.all!.clone(),
  reach: 100,
  glow: (key) => (key === "sign" ? 2 : 1),
  map: (key) => (key === "wall" ? { file: "wall.jpg", scale: 4 } : undefined),
  route: [[0, 1.6, 0], [10, 1.6, 0], [10, 1.6, 10], [0, 1.6, 10]],
  speed: 2, hours: [8, 20],
};
const plan = { surfaces: [{ key: "wall", look: {} }, { key: "sign", look: {} }] as never, world: [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 100, 0, 5, 1], sky: ["all"], groups: ["street"], suns: [8, 20].map((at) => ({ at, towards: [1, 0, 0] as [number, number, number] })) };
/** What an app says that goes by the hour, and that has no script. */
const asked = (app: StillApp, of = plan) => { const made = declared(app, of); if (!("moments" in made && "walk" in made && made.walk && made.moments)) throw new Error("another kind of app"); return { ...made, ...made.walk, moments: made.moments }; };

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
  const made = asked(app);
  assert.deepEqual(made.moments.map((m) => m.glow), [{ wall: 1, sign: 2 }, { wall: 1, sign: 2 }, { wall: 1, sign: 2 }]);
  assert.deepEqual(Object.keys(made.maps), ["wall"]);
  assert.equal(made.maps.wall!.name, "wall");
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
  const rainy: StillApp = { ...app, moments: app.moments.map((m, i) => ({ ...m, wetness: i / 2, rain: i === 2 ? 0.7 : 0 })), wets: (key) => (key === "sign" ? 0.8 : 0) }, told = asked(rainy);
  assert.deepEqual(told.moments.map(({ wetness, rain }) => [wetness, rain]), [[0, 0], [0.5, 0], [1, 0.7]]);
  assert.deepEqual(told.wets, { sign: 0.8 });
  assert.throws(() => declared({ ...app, moments: app.moments.map((m) => ({ ...m, rain: 3 })) }, plan), /rain of 3 at 8/);
});
test("what the buttons do is said in the names of a standard pad", () => {
  assert.equal("words" in made, false);
  const controls = [{ keys: ["LS"], label: "walk" }];
  assert.deepEqual(asked({ ...app, words: { title: "A yard", controls } }).words, { title: "A yard", under: "", controls, more: [] });
});

test("what an app can do with less of goes to its devices as it is", () => {
  assert.equal("quality" in made, false);
  const quality = { rates: [60, 30], axes: [{ name: "puddles", hand: "mirror", relieves: ["gpu"], steps: ["with", "without"], rank: [3] }] };
  assert.deepEqual(asked({ ...app, quality }).quality, { ...quality, rateRank: undefined });
});

/** An app whose lights change apart from each other, for a scene with a sign of its own switch and a car with lamps. */
const look = (intensity = 0, opacity = 1) => ({ color: [1, 1, 1], emissive: [1, 0.5, 0.25], intensity, roughness: 1, metalness: 0, opacity }) as Look;
const free: StillApp = {
  sky: { low: (way) => Math.exp(-3 * Math.abs(way.y)), high: () => 1 }, lamps: { cars: new Color(4, 4, 4), signs: new Color(2, 1, 1), street: new Color(1, 0.5, 0.2) }, squared: true, rains: true, play: "game.ts", cast: ["car"],
  wets: (key) => +(key === "wall"),
};
const lit = { ...plan, sky: ["high", "low"], surfaces: [{ key: "wall", look: look() }, { key: "sign", look: look(3), lamps: "signs" }, { key: "clock", look: look(1) }, { key: "pane", look: look(1, 0.5) }] as never, bodies: [{ name: "car", parts: [{ key: "lamp", look: look(9), lamps: "cars" }] }] as never };
test("an app whose lights change apart says what a vertex has a share of", () => {
  const made = declared(free, lit);
  if (!("lights" in made)) throw new Error("another kind of app");
  assert.deepEqual(made.light, { shares: 7, skies: 2, suns: [3, 2], squared: true });
  assert.deepEqual(made.values, { sky: ["low", "high"], lamps: ["cars", "signs", "street"] });
  // Parts of the sky and lamps as the scene has them, both places of the sun, then what only shines itself: always, and by a switch.
  assert.deepEqual(made.lights, [{ of: 1 }, { of: 0 }, { of: 4 }, { of: 5, sun: 0 }, { of: 5, sun: 1 }, { of: 6 }, { of: 3 }]);
  assert.deepEqual(made.switches, ["cars"]);
  assert.equal(made.band, 3);
  [[0, 1], [1, 1]].forEach((ends, k) => ends.forEach((v, i) => assert.ok(Math.abs(made.ends[k]![i]! - v) < 1e-6)));
  assert.deepEqual(["play" in made && made.play, made.cast, "walk" in made], ["game.ts", ["car"], false]);
  assert.throws(() => declared({ ...free, lamps: { signs: new Color(), cars: new Color() } } as StillApp, lit), /street/);
  assert.throws(() => declared({ ...free, cast: ["bus"] } as StillApp, lit), /bus/);
  assert.throws(() => layouts({ shares: 11 }), /11 lights/);
  // Two lights fit beside the place, so ten take no more room than eight.
  assert.deepEqual([2, 6, 8, 10].map((n) => layouts({ shares: n }).plain.words), [4, 4, 5, 5]);
});
test("where only some lights are on there are shorter programs, for a renderer that can choose", () => {
  const names = (lit: Parameters<typeof materials>[0], short?: boolean) => materials(lit, { short }).map(({ name }) => name), ending = (all: string[], end: string) => all.filter((name) => name.endsWith(end)).length;
  const sun = { across: 0.01, glare: 100 }, all = names({ shares: 7, skies: 2, suns: [3, 2], sun }), more = names({ shares: 7, skies: 2, suns: [3, 2], sun }, true);
  assert.ok([...all, "plain.d", "mappedwet.n.e", "plain.m.d", "sky.f", "sky.m.f"].every((name) => more.includes(name)));
  assert.deepEqual([ending(more, ".d"), ending(more, ".e"), ending(more, ".f"), more.length], [all.length - 2, all.length - 2, 2, 3 * all.length - 2]);
  assert.equal(new Set(more).size, more.length);
  // Without a sun there is one kind of hour, and looks at an app's moments have all lights in them.
  assert.deepEqual([names({ shares: 3, skies: 1, suns: [3, 0] }, true), names({ moments: 2 }, true)], [names({ shares: 3 }), names({ moments: 2 })]);
});

/** Runs the script that all consoles compile, on a host of this test's: the walk, or a game's own. That may run `apart`: in the
 *  engine beside the player, or for the player what comes from there. */
async function walk(files: Record<string, Float32Array | Uint8Array | Uint16Array>, play?: Play | "far", seen: (channel: number, into: Float32Array | Uint8Array) => number = () => 0, apart = false) {
  const sent = new Map<number, Float32Array | Uint8Array>();
  let step: ((...n: number[]) => void) | undefined;
  Object.assign(globalThis, { host: {
    size: (name: string) => files[name]?.byteLength ?? -1, load: (name: string, into: Float32Array) => { into.set(files[name]!); return into.byteLength; }, file: (name: string) => files[name]!.slice().buffer,
    submit: (channel: number, data: Float32Array | Uint8Array) => { sent.set(channel, data.slice() as never); }, frame: (fn: typeof step) => { step = fn; }, receive: seen, log() {},
  } });
  const it = `host:${Math.random()}`;
  const hooks = registerHooks({
    // Every run has modules of its own: they read their files as they load.
    resolve: (name, context, next) => {
      if (name === "node:wasi") return { url: it, format: "module", shortCircuit: true };
      const found = next(name, context);
      return name.startsWith(".") && context.parentURL?.endsWith(it) ? { ...found, url: `${found.url}?${it}` } : found;
    },
    load: (url, context, next) => (url === it ? { format: "module", shortCircuit: true, source: `const h = globalThis.host; export const { ${["size", "load", "file", "submit", "frame", "receive", "log"].join(", ")} } = h` } : next(url, context)),
  });
  const beside = async () => await import(`../app/apart.ts?${it}`) as typeof import("../app/apart.ts");
  if (apart) (await beside()).serve(play as Play);
  else if (play) (await import(`../app/player.ts?${it}`) as typeof import("../app/player.ts")).run(play === "far" ? (await beside()).far : play);
  else await import(`../app/walk.ts?${it}`);
  hooks.deregister();
  return { sent, frame: (...n: number[]) => step!(...n) };
}
const made = asked(app), wide = 8, deep = 8;
/** A place of the world along the axes of the file. */
const at = (p: number[]) => [0, 1, 2].map((k) => made.inside[k]! * p[0]! + made.inside[k + 4]! * p[1]! + made.inside[k + 8]! * p[2]! + made.inside[k + 12]!);
/** The files of a scene, as dress.py writes them. `weather`: how wet it is at each moment, then how hard it rains. `movers`: a row for
 *  each kind, then their lines. The air has one light, and that is white and worth 1 at every moment. */
function scene(weather = [0, 0, 0, 0, 0, 0], high = (_x: number, _z: number) => 0.5, movers: number[] = [], lines: number[] = []): Record<string, Float32Array | Uint8Array | Uint16Array> {
  const now = made.moments, n = now.length, ground = Array.from({ length: wide * deep }, (_, i) => (i % wide > 6 ? NOWHERE : high(-3 + 2 * ((i % wide) + 0.5), -3 + 2 * (Math.floor(i / wide) + 0.5))));
  return {
    "place.bin": Float32Array.from([2, -2, -2, wide, deep, -100, 0.01, ...[0, 1, 2, 3].flatMap((c) => made.inside.slice(4 * c, 4 * c + 3))]),
    "ground.bin": Uint16Array.from(ground, (h) => (h === NOWHERE ? 0 : 3 + 2 * Math.round((h + 100) / 0.01))),
    "light.bin": Float32Array.from([
      n, 1, 1, plan.suns.length, 0, 1, 0, made.band, 0, Math.log2(Math.E) / made.reach, 1, ...plan.suns.flatMap(({ at, towards }) => [at, ...towards]), 0, -1, 1, 1, 1, 0, 0, 0,
      ...now.map((m) => m.at), ...now.flatMap((m, i) => [1, 1, 1, ...m.lamps.street!, 3, 2, 1, ...m.haze, ...m.zenith, ...m.horizon, weather[i]!, weather[n + i]!]),
    ]),
    "route.bin": Float32Array.from([made.route.length, made.step, made.speed, made.ahead, made.lift, made.fov, ...made.hours, now[0]!.at, now.at(-1)!.at, movers.length / 7, ...made.route.flat(), ...movers, ...lines]),
    "cast.bin": Float32Array.from([0, 1, 0, 0, 0, 0, -1, 1, 1, 0, 1]),
  };
}
/** Close to all of these. */
const near = (got: ArrayLike<number>, want: number[], what: string, by = 1e-3) => want.forEach((v, k) => assert.ok(Math.abs(got[k]! - v) < by, `${what}: ${Array.from(got)}, not ${want}`));
const root = (v: number) => Math.round(255 * Math.sqrt(v));
/** A square of the air: what faces +x, -x, +y, -y, +z and -z gets of its light, how much of the sun is seen, and of the sky. */
const square = (faces: number[], sun: number, sky: number) => [...faces, ...plan.suns.map(() => sun), sky].map(root);
test("surfaces with one picture share it, and names of files may be alike", () => {
  const files: Record<string, string> = { a: "one/brick.jpg", "b/0.4": "one/brick.jpg", c: "two/brick.jpg", d: "one/tile floor.png" };
  const surfaces = [...Object.keys(files), "e"].map((key) => ({ key, look: key === "a" ? { flipY: false } : {} }));
  const { maps } = declared({ ...app, map: (key) => (files[key] ? { file: files[key], scale: 2 } : undefined) }, { ...plan, surfaces: surfaces as never });
  assert.deepEqual(Object.entries(maps).map(([key, { name, flipY, scale }]) => [key, name, flipY, scale]), [["a", "brick", false, 2], ["b/0.4", "brick-2", true, 2], ["c", "brick-3", true, 2], ["d", "tile_floor", true, 2]]);
  const { maps: same } = declared({ ...app, map: () => ({ file: "one/brick.jpg" }) }, { ...plan, surfaces: surfaces.slice(1) as never });
  assert.deepEqual(new Set(Object.values(same).map(({ name }) => name)), new Set(["brick"]));
});
test("the walk follows its route, and a stick takes over", async () => {
  const { sent, frame } = await walk(scene()), view = () => sent.get(1) as Float32Array, params = () => sent.get(2) as Float32Array;
  assert.equal(new TextDecoder().decode(sent.get(0)!), "p_moments\0p_haze\0p_zenith\0p_horizon\0p_up\0p_air\0p_band\0p_sun\0p_water\0p_east\0p_south\0p_over0\0p_over1\0p_over2\0\0");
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
  // Two bodies: a car, and a walker of three poses.
  const cast = Float32Array.from([2, 20, 0, 0, 2, 1, -1, 5, 8, 9, most, 0, 1, 1, 0, 1, 3, 1, 0, 0, 1, 0, 0, 3, 0]);
  const air = Uint8Array.from([[2, 0], [1, 1]].flatMap(([up, sun]) => square([0, 0, up! / most, 0, 0, 0], sun!, 1)));
  const { sent, frame } = await walk({ ...files, "cast.bin": cast, "air.bin": air, "models.bin": new TextEncoder().encode("0\x001\0\0") });
  assert.equal(new TextDecoder().decode(sent.get(6)!), "0\x001\0\0");
  const node = (n: number) => (sent.get(4) as Float32Array).subarray(32 * n, 32 * n + 32);
  const place = (n: number) => [node(n)[7]!, node(n)[11]!, node(n)[15]!];
  frame(0, 0, 0, 0, 0, 0);
  assert.equal((sent.get(4) as Float32Array).length, 3 * 32);
  assert.deepEqual([0, 1, 2].map((n) => [node(n)[0], node(n)[1]]), [[0, -1], [0, -1], [1, 0]]);
  near(place(0), at([0, 0, 4]), "the first car, where its line begins");
  near(place(1), at([20, 0, 4]), "the second, halfway along");
  // Its own z leads: a metre before the first car is a metre on along x. Its y is up.
  const before = [0, 1, 2].map((k) => place(0)[k]! + node(0)[4 + 4 * k + 2]!), over = [0, 1, 2].map((k) => place(0)[k]! + node(0)[4 + 4 * k + 1]!);
  near(before, at([1, 0, 4]), "ahead");
  near(over, at([0, 1, 4]), "above");
  // Two metres a second, five seconds: 20 m at 4 m/s.
  for (let i = 0; i < 100; i++) frame(0.05, 0, 0, 0, 0, 0);
  near(place(0), at([20, 0, 4]), "after five seconds", 0.02);
  // Light: all of it comes from above, and nothing from elsewhere. In the middle of the two squares it is half of each. It is
  // less than a metre behind, since each has its turn at that.
  near(node(0).subarray(16, 20), [0, 1.5, 0, 0], "light", 1 / 20);
  // Where the sun is, along its own axes: before it. How much of it is seen, and how open the sky is, come with it.
  near(node(0).subarray(28, 31).map((v) => Math.sign(v) * +(Math.abs(v) > 0.05)), [0, 0, 1], "the sun");
  // One who walks on the spot goes through three poses in a second and a half.
  const seen = new Set<number>();
  for (let i = 0; i < 40; i++) {
    frame(0.05, 0, 0, 0, 0, 0);
    const pose = sent.get(7) as Float32Array;
    assert.deepEqual([pose[6], pose[7]], [0, 0]);
    // From one to the next, and from the last to the first.
    assert.equal(pose[1], (pose[0]! + 1) % 3);
    near([pose[4]! + pose[5]!], [1], "all of it");
    seen.add(pose[0]!);
  }
  assert.deepEqual([...seen].sort(), [0, 1, 2]);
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
  const files = { "cast.bin": Float32Array.from([0, 20, -20, -20, 4, 2, 0, 5, 8, 9, 1]), "models.bin": new TextEncoder().encode("rain\0\0") };
  const over = (sky: number[]) => Uint8Array.from([0, 1].flatMap(() => sky.flatMap((s) => square(Array(6).fill(0.5), 0, s))));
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
    { ...still(1), x: 1, y: 2, z: 3, phase: 2.7 }, { ...still(0), hidden: true }, { ...still(0), x: 1, y: 2, z: 3, yaw: Math.PI / 2, pitch: 0.3, roll: 0.4 },
  ] };
  let world!: World;
  const pads: Pad[] = [], cast = Float32Array.from([2, 1, 0, 0, 0, 0, -1, 1, 1, 0, 1, 0, 1, 1, 0, 1, 3, 1, 0, 0, 1, 0, 0, 3, 0]);
  const files = scene(undefined, (x, z) => x + 10 * z), road = files["ground.bin"] as Uint16Array;
  // Its first row: known, and not walked on.
  for (let i = 0; i < road.length; i += wide) road[i]! &= ~1;
  const { sent, frame } = await walk({ ...files, "cast.bin": cast, "models.bin": new TextEncoder().encode("0\x001\0\0") }, (its) => {
    world = its;
    return { picture, advance: (_seconds, pad) => { pads.push(structuredClone(pad)); } };
  });
  frame(1 / 30, 0x4000 | 0x20, 0.1, -0.2, 0.3, -0.4);
  frame(1 / 30, 0x4000, 0, 0, 0, 0);
  assert.deepEqual(pads[0], { move: { x: 0.1, y: -0.2 }, look: { x: 0.3, y: -0.4 }, held: (1 << BUTTONS.south) | (1 << BUTTONS.right), pressed: (1 << BUTTONS.south) | (1 << BUTTONS.right) });
  assert.deepEqual([pads[1]!.held, pads[1]!.pressed], [1 << BUTTONS.south, 0]);
  const view = sent.get(1) as Float32Array, params = sent.get(2) as Float32Array, away = at([0, 0, 0]), along = (p: number[]) => at(p).map((v, k) => v - away[k]!);
  near(view.subarray(9, 12), at([2, 3, 4]), "the eye");
  near(view.subarray(6, 9), along([0, 0, 1]), "it looks along z");
  assert.equal(view[12], 60);
  near(params.subarray(0, 4), [0.5, 0.5, 0, 0], "ten is between eight and twelve");
  const node = (n: number) => (sent.get(4) as Float32Array).subarray(32 * n, 32 * n + 32), column = (n: number, k: number) => [4, 8, 12].map((r) => node(n)[r + k]!);
  // Its third pose, for two thirds of a round, and a tenth of the way on to its first. It looks along x, and stands upright.
  assert.deepEqual([0, 1, 2].map((n) => [node(n)[0], node(n)[1], node(n)[2]]), [[1, 0, 0], [0, -1, 7], [0, -1, 0]]);
  near(sent.get(7) as Float32Array, [2, 0, 2, 0, 0.9, 0.1, 0, 0], "between two poses");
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
  assert.ok(Math.abs(world.floor(-2, 5) - 48) < 1e-3, "a road has a height");
  assert.deepEqual([world.inside(-2, 5, 0), world.inside(-1.5, 5, 0), world.inside(0, 5, 0)], [false, false, true]);
});
test("words come and go over the picture, and the button that turns their page is not the game's", async () => {
  // One word at first, a page of two quads, and letters as wide as their code: `cook` of words.py.
  const quad = (x: number, much: number) => [x, 0, 10, 10, 0, 0, 0.5, 0.5, 1, 1, 1, much], letters = Array.from({ length: 95 }, (_, k) => [1, -8, 6, 9, k / 95, 0, (k + 1) / 95, 0.1, 32 + k]).flat();
  const head = [1, 2, 600, 500, 4, 5, 100, 200, 90, 90, 300, 300], words = Float32Array.from([...head, 0, 0, 0.1, 0.1, 1, 1, 1, 1, 0.5, 0, 0, 0, 0, ...letters, ...quad(7, 0.5), ...quad(8, 1), ...quad(9, 1)]);
  const picture: Picture = { eye: { x: 10, y: 3, z: 20 }, yaw: 0, pitch: 0, fov: 60, at: 10, shown: [], says: "A 1" }, held: number[] = [];
  const { sent, frame } = await walk({ ...scene(), "words.bin": words }, () => ({ picture, advance: (_seconds, pad) => { held.push(pad.held); } })), quads = () => sent.get(5) as Float32Array;
  frame(0.4, 0, 0, 0, 0, 0);
  assert.deepEqual([quads().length, quads()[11]], [12, 0], "it comes");
  frame(0.4, 0, 0, 0, 0, 0);
  near(quads(), quad(7, 0.25), "half of it");
  frame(0.4, 1 | 0x4000, 0, 0, 0, 0);
  frame(0.4, 1, 0, 0, 0, 0);
  assert.deepEqual(held.slice(2), [1 << BUTTONS.south, 0], "a game does not hear of it");
  // The page, where the eye is on its plan with what it looks towards, and two letters: the one after a space is further on.
  const all = Array.from({ length: quads().length / 12 }, (_, n) => [...quads().subarray(12 * n, 12 * n + 12)]);
  assert.equal(all.length, 2 + 8 + 2);
  near(all[9]!.slice(0, 4), [140 - 6, 300 - 6, 12, 12], "the eye");
  near(all.slice(10).map((q) => q[0]!), [601, 601 + 65 + 32], "what the game says");
  assert.ok(all[2]![0]! + all[2]![2]! / 2 > 144, "ahead");
  frame(0.4, 0, 0, 0, 0, 0);
  frame(0.4, 1, 0, 0, 0, 0);
  assert.equal(quads().length, 0, "who has seen the page needs no line");
  const none = await walk({ ...scene(), "words.bin": new Float32Array(1) }, () => ({ picture, advance: (_seconds, pad) => { held.push(pad.held); } }));
  none.frame(0.4, 1, 0, 0, 0, 0);
  assert.deepEqual([none.sent.has(5), held.at(-1)], [false, 1 << BUTTONS.select], "an app without words");
});
test("a body goes from one way to move into another, and carries something in its hand", async () => {
  // A walker of six poses: four of a walk, and an arm that rises once. Its hand is a metre up, and in each pose 10 cm further
  // before it. What it carries is stiff.
  const hand = [0, 1, 2, 3, 4, 5].flatMap((pose) => [0.2, 1, 0.1 * pose]), cast = Float32Array.from([2, 1, 0, 0, 0, 0, -1, 1, 1, 0, 1, 0, 6, 2, 1, 1, 1, 1, 0, 0, 4, 0, 4, 2, 1, 0, 1, 0, ...hand]);
  const walker = { ...still(0), x: 5, y: 1, z: 2, clip: 0, phase: 1.125, into: 1, then: 0.75, share: 0.4 }, flag = { ...still(1), y: 0.5, yaw: Math.PI / 2, pitch: Math.PI / 2, on: 0, joint: 0 }, badge = { ...still(1), z: 1, yaw: Math.PI / 2, on: 0 };
  const picture: Picture = { eye: { x: 2, y: 3, z: 4 }, yaw: 0, pitch: 0, fov: 60, at: 10, shown: [walker, flag, badge] };
  const { sent, frame } = await walk({ ...scene(), "cast.bin": cast, "models.bin": new TextEncoder().encode("0\x001\0\0") }, () => ({ picture, advance() {} }));
  const node = (n: number) => (sent.get(4) as Float32Array).subarray(32 * n, 32 * n + 32), column = (n: number, k: number) => [4, 8, 12].map((r) => node(n)[r + k]!), away = at([0, 0, 0]), along = (p: number[]) => at(p).map((v, k) => v - away[k]!);
  frame(1 / 30, 0, 0, 0, 0, 0);
  assert.deepEqual([0, 1, 2].map((n) => node(n)[1]), [0, -1, -1]);
  // Half a pose into its walk, and three quarters of the way up with the arm.
  near(sent.get(7) as Float32Array, [0, 1, 4, 5, 0.3, 0.3, 0.1, 0.3], "its poses");
  // It walks along x: its left is -z.
  const before = 0.3 * 0.1 + 0.1 * 0.4 + 0.3 * 0.5;
  near(column(1, 3), at([5 + before, 1 + 1 + 0.5, 2 - 0.2]), "in its hand");
  near(column(1, 2), along([0, 1, 0]), "straight up");
  near(column(2, 3), at([6, 1, 2]), "a metre before it");
  near(column(2, 2), along([1, 0, 0]), "and it looks the same way");
  // The end of one that goes once is its last pose, and all of what it has become is in the first two.
  Object.assign(walker, { share: 1, then: 7 });
  frame(1 / 30, 0, 0, 0, 0, 0);
  near(sent.get(7) as Float32Array, [5, 5, 5, 5, 1, 0, 0, 0], "its last pose");
  walker.hidden = true;
  frame(1 / 30, 0, 0, 0, 0, 0);
  assert.deepEqual([0, 1, 2].map((n) => node(n)[2]), [7, 7, 7]);
});
test("the eye gets used to how bright a picture is, however late the glance at it comes", async () => {
  // A wall of one light fills the picture. The mean is to be 0.1, with a gain from 0.75 to 3.
  const files = { ...scene(), "light.bin": Float32Array.from([0, 1, 0, 1, 1, 1, 0, 3, 1, 0, 1, 8, 0, 1, 0, 0, -1, 1, 1, 1, 0.02, 0.4, 0.5, 0, -1, 1, 1, 1, 1, 0.5, 6, ...[0.1, 0.75, 3].map(Math.log2), 0.4, 0.16]), "cast.bin": Float32Array.from([0, 1, 0, 0, 0, 0, -1, 1, 1, 0, 1]) };
  const white = { r: 1, g: 1, b: 1 }, light: Light = { exposure: 2, towards: { x: 0, y: 1, z: 0 }, sun: white, sky: [white], lamps: [], haze: white, reach: 50, wetness: 0, rain: 0 };
  for (const late of [1, 2, 4]) {
    const picture: Picture = { eye: { x: 2, y: 3, z: 4 }, yaw: 0, pitch: 0, fov: 60, at: 11, light, shown: [] }, shown: { number: number; grey: number }[] = [];
    const { sent, frame } = await walk(files, () => ({ picture, advance() {} }), (channel, into) => {
      const it = shown.at(-late);
      if (it) into.fill(channel ? it.number : it.grey);
      return it && channel < 2 ? into.byteLength : 0;
    });
    const sun = 4 * new TextDecoder().decode(sent.get(0)!).split("\0").indexOf("p_sun");
    /** Draws the wall: its light and what that is multiplied with are to be `want` after `n` pictures. */
    const look = (wall: number, n: number, dt = 1 / 30) => {
      let gain = 0;
      for (let i = 0; i < n; i++) {
        frame(dt, 0, 0, 0, 0, 0);
        // What the script itself says of the exposure is a part of the wall's light.
        gain = (sent.get(2) as Float32Array)[sun]! / light.exposure;
        shown.push({ number: (sent.get(1) as Float32Array)[31]!, grey: Math.round(255 * filmed([wall * gain, 0, 0].fill(wall * gain))[1]) });
      }
      return gain;
    };
    const about = (got: number, want: number, what: string) => assert.ok(Math.abs(Math.log2(got / want)) < 0.06, `${what}, ${late} late: ${got}, not ${want}`);
    about(look(0.05, late + 3), 2, "the first pictures find their light at once");
    about(look(0.05, 100), 2, "and stay");
    // Half of the way in the time that it has for that, and all of it at last.
    about(look(0.1, 5 + late), Math.SQRT2, "darker");
    about(look(0.1, 100), 1, "dark");
    about(look(0.05, 12 + late), Math.SQRT2, "brighter");
    about(look(0.001, 200), 3, "no more than that"); about(look(5, 200), 0.75, "no less than that");
    picture.eye = { x: 9, y: 3, z: 4 };
    about(look(0.05, late + 1), 2, "at another place at once");
    about(look(0.1, late + 1, 0), 1, "and in a picture that stands");
    // Light that is half of what white is counts as bright, times what the eye makes of it. A renderer has it on the display.
    const [strong, , from, steep] = (sent.get(1) as Float32Array).slice(32), white = filmed([0, 0, 0].fill(0.5 * light.exposure) as [number, number, number])[1];
    assert.ok(Math.abs(strong! - 0.048) < 1e-6 && Math.abs(from! - white) < 0.05 && Math.abs(steep! * (1 - from!) - 1) < 1e-4, `${[strong, from, steep, white]}`);
    // Their numbers begin again.
    about(look(0.05, 4200), 2, "for hours");
  }
});
test("a game says what its lights are worth", async () => {
  // A part of the sky, two groups of lamps, and a sun that goes from +x to +z between 8 and 20. A vertex has shares of the sky,
  // the second lamps, the sun at both places, and what always shines: five lights. The air has the sky and the first lamps.
  const sun = [[8, 1, 0, 0], [20, 0, 0, 1]], lights = [[0, -1, 2], [2, -1, 3], [3, 0, 1], [3, 1, 1], [4, -1, 5]], airs = [[0, -1, 1, 1, 1], [1, -1, 1, 0.5, 0]];
  const files = {
    ...scene(), "light.bin": Float32Array.from([0, 1, 2, 2, lights.length, airs.length, 1, 3, 1, 0, 2, ...sun.flat(), ...airs.flat(), 1, 1 / 4, 0, 0, 0, ...lights.flatMap(([of, at, full]) => [of!, at!, full!, full!, full!]), 8, 0.5, 6]),
    // In the air half of the sky from above, and a tenth of what the lamps can send there, which is 10, from +x.
    "cast.bin": Float32Array.from([1, 20, 0, 0, 1, 1, -1, 1, 1, 0, 1, 10, 0, 1, 1, 0, 0, 1, 0]), "models.bin": new TextEncoder().encode("0\0\0"),
    "air.bin": Uint8Array.from([0, 0.1, 0, 0, 0.5, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0.5].map(root)),
  };
  const light: Light = { exposure: 0.5, towards: { x: 0, y: 1, z: 0 }, sun: { r: 8, g: 6, b: 4 }, sky: [{ r: 0.2, g: 0.4, b: 0.6 }], lamps: [{ r: 2, g: 2, b: 2 }, { r: 1, g: 0.5, b: 0 }], haze: { r: 1, g: 1, b: 1 }, reach: 50, wetness: 0.4, rain: 0 };
  const picture: Picture = { eye: { x: 2, y: 3, z: 4 }, yaw: 0, pitch: 0, fov: 60, at: 11, light, shown: [{ ...still(0), x: 1, y: 2, z: 3 }] };
  const { sent, frame } = await walk(files, () => ({ picture, advance() {} }));
  frame(1 / 30, 0, 0, 0, 0, 0);
  const names = new TextDecoder().decode(sent.get(0)!).split("\0"), row = (name: string) => (sent.get(2) as Float32Array).subarray(4 * names.indexOf(`p_${name}`), 4 * names.indexOf(`p_${name}`) + 4);
  // By rows of red, green and blue: a quarter of the way the sun counts three quarters for its first place.
  near(row("worth0"), [0.2, 1.5, 3, 1], "red"); near(row("worth1"), [0.4, 0.75, 2.25, 0.75], "green"); near(row("worth2"), [0.6, 0, 1.5, 0.5], "blue");
  near(row("worth3"), [2.5, 0, 0, 0], "what always shines");
  near(row("moments"), [0.25, 0, 0, 0], "the car's lamps have half of their power");
  near(row("part0"), [0.8, 0, 0, 0], "the sky itself"); near(row("part2"), [2.4, 0, 0, 0], "the sky itself");
  near(row("haze"), [0.5, 0.5, 0.5], "haze"); near(row("zenith"), [0.05, 0.1, 0.15], "zenith"); near(row("horizon"), [0.6, 1.2, 1.8], "horizon");
  near(row("air"), [Math.LOG2E / 2500], "air", 1e-7); near(row("wetness"), [0.4], "wetness"); near(row("sun"), [4, 3, 2], "the sun's own light");
  // What a dark stone sends back of the sun where one sees all of it, with one straight above. What a vertex has of the sun counts for that.
  near(row("sunny0"), [0, 0, 0.75 / 0.12, 0.25 / 0.12], "how much of the sun is seen", 1e-3); near(row("sunlight"), [0.48, 0.36, 0.24], "what all of it is worth");
  assert.equal(row("lit")[0], 0, "the sun and lamps are on");
  assert.ok((sent.get(1) as Float32Array)[29]! > 0, "wet ground mirrors");
  const node = sent.get(4) as Float32Array;
  // It looks along x: the lamps are before it. Red has all of them, and blue none.
  near(node.subarray(16, 20), [0, 0.05, 1, 0], "red light", 0.01); near(node.subarray(24, 28), [0, 0.15, 0, 0], "blue light", 0.01);
  near(node.subarray(28, 32), [0, 0.75, 0, 0.5], "three quarters of the sun from above, half of the sky", 0.01);
  // With a glare one sees it as far as there is any of it, and at night there is no sun.
  Object.assign(light, { glare: { r: 0.6, g: 0.2, b: 0.2 } });
  frame(1 / 30, 0, 0, 0, 0, 0);
  near(row("towards"), [0, 0, -1, Math.sqrt(0.0003 / 0.3)], "towards the sun", 1e-5);
  Object.assign(light, { glare: undefined, sun: { r: 0, g: 0, b: 0 } });
  frame(1 / 30, 0, 0, 0, 0, 0);
  assert.deepEqual([row("lit")[0], row("towards")[3]], [2, 2]);
});
test("a game in an engine of its own shows what it shows in the player", async () => {
  // Everything that a picture has, and all of it changes.
  const colour = (v: number) => ({ r: v, g: v / 2, b: v / 3 });
  const game: Play = ({ floor, inside, leave }) => {
    const light: Light = { exposure: 0.5, towards: { x: 0, y: 1, z: 0 }, sun: colour(8), glare: colour(1), disc: colour(9), sky: [colour(0.2)], lamps: [colour(2), colour(1)], haze: colour(1), reach: 50, wetness: 0.4, rain: 0.1 };
    const shown = [still(0), { ...still(0), on: 0, x: 0.5, yaw: 1 }], picture: Picture = { eye: { x: 2, y: 3, z: 4 }, yaw: 0, pitch: 0, fov: 60, at: 11, light, shown };
    return { picture, advance(dt, { move, look, held, pressed }) {
      picture.eye.x += move.x * dt; picture.eye.y = floor(1, 1) + 2; picture.yaw += look.x * dt; picture.at += dt;
      if (pressed & (1 << BUTTONS.south)) { light.wetness = 0.9; shown[1]!.hidden = inside(1, 1, 0); }
      light.lamps[1]!.g = held & (1 << BUTTONS.r2) ? 3 : 0.1; light.sun.r *= 0.9; light.towards = { x: 0.6, y: 0.8, z: 0 };
      shown[0]!.x += dt; shown[0]!.roll = 0.2;
      if (pressed & (1 << BUTTONS.start)) leave?.();
    }, hands: { crowd: (level) => { shown[1]!.hidden = level > 1; }, far: () => assert.fail("nobody changed it") } };
  };
  const sun = [[8, 1, 0, 0], [20, 0, 0, 1]], lights = [[0, -1, 2], [2, -1, 3], [3, 0, 1], [3, 1, 1], [4, -1, 5]], airs = [[0, -1, 1, 1, 1], [1, -1, 1, 0.5, 0]];
  const files = {
    ...scene(), "light.bin": Float32Array.from([0, 1, 2, 2, lights.length, airs.length, 1, 3, 1, 0, 2, ...sun.flat(), ...airs.flat(), 1, 1 / 4, 0, 0, 0, ...lights.flatMap(([of, at, full]) => [of!, at!, full!, full!, full!]), 8, 0.5, 6]),
    "cast.bin": Float32Array.from([1, 20, 0, 0, 1, 1, -1, 1, 1, 0, 1, 10, 0, 1, 1, 0, 0, 1, 0]), "models.bin": new TextEncoder().encode("0\0\0"), "air.bin": Uint8Array.from([0, 0.1, 0, 0, 0.5, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0.5].map(root)),
  };
  const whole = await walk(files, game), levels = [0, 0], engine = await walk(files, game, (channel, into) => { if (channel !== 9) return 0; into.set(levels); return into.byteLength; }, true), row = () => engine.sent.get(8)!;
  const player = await walk(files, "far", (channel, into) => { if (channel !== 2) return 0; into.set(row().subarray(0, into.length)); return into.byteLength; });
  for (let i = 0; i < 40; i++) {
    const pad = [1 / 30, (i % 9 === 4 ? 0x4000 : 0) | (i > 20 ? 0x200 : 0), 0.5, 0, i / 40, 0] as const;
    whole.frame(...pad);
    engine.frame(...pad);
    player.frame(...pad);
    for (const channel of [1, 2, 4]) assert.deepEqual(player.sent.get(channel), whole.sent.get(channel), `channel ${channel} of picture ${i}`);
  }
  assert.equal(whole.sent.get(4)![32 + 2], 7, "the second one is hidden");
  // What the game itself can do with less of.
  assert.equal(new TextDecoder().decode(engine.sent.get(9)!), "crowd\0far");
  const hidden = () => (engine.sent.get(8) as unknown as Float64Array).at(-14);
  levels[0] = 1; engine.frame(1 / 30, 0, 0, 0, 0, 0); assert.equal(hidden(), 0);
  levels[0] = 2; engine.frame(1 / 30, 0, 0, 0, 0, 0); assert.equal(hidden(), 1);
  assert.equal(engine.sent.has(255), false);
  engine.frame(1 / 30, 0x8, 0, 0, 0, 0);
  assert.equal(engine.sent.has(255), true, "it may end the program");
});
