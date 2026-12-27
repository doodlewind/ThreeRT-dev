import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { Color, Vector3 } from "three/webgpu";
import { filmed } from "../../../packages/three/src/prepare/still-light.ts";
import { declared, type StillApp } from "../app/declare.ts";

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

/** Runs the script that all consoles compile, on a host of this test's. */
async function walk(words: Float32Array) {
  const sent = new Map<number, Float32Array | Uint8Array>();
  let step: ((...n: number[]) => void) | undefined;
  Object.assign(globalThis, { host: {
    size: () => words.byteLength, load: (_: string, into: Float32Array) => { into.set(words); return words.byteLength; },
    submit: (channel: number, data: Float32Array | Uint8Array) => { sent.set(channel, data.slice() as never); }, frame: (fn: typeof step) => { step = fn; }, receive: () => 0, log() {},
  } });
  const hooks = registerHooks({
    resolve: (name, context, next) => (name === "node:wasi" ? { url: "host:it", format: "module", shortCircuit: true } : next(name, context)),
    load: (url, context, next) => (url === "host:it" ? { format: "module", shortCircuit: true, source: `const h = globalThis.host; export const { ${["size", "load", "submit", "frame", "receive", "log"].join(", ")} } = h` } : next(url, context)),
  });
  await import(`../app/walk.ts?${Math.random()}`);
  hooks.deregister();
  return { sent, frame: (...n: number[]) => step!(...n) };
}
test("the walk follows its route, and a stick takes over", async () => {
  const made = declared(app, plan), wide = 8, deep = 8;
  const at = (p: number[]) => [0, 1, 2].map((k) => made.inside[k]! * p[0]! + made.inside[k + 4]! * p[1]! + made.inside[k + 8]! * p[2]! + made.inside[k + 12]!);
  const now = made.moments, ground = Array.from({ length: wide * deep }, (_, i) => (i % wide > 6 ? -1e6 : 0.5));
  const words = Float32Array.from([
    now.length, made.route.length, made.step, made.speed, made.ahead, made.lift, made.fov, ...made.hours, Math.log2(Math.E) / made.reach, made.band, 2, -3, -3, wide, deep,
    ...[0, 1, 2, 3].flatMap((c) => made.inside.slice(4 * c, 4 * c + 3)), ...now.map((m) => m.at), ...now.flatMap((m) => m.haze), ...now.flatMap((m) => m.zenith), ...now.flatMap((m) => m.horizon), ...made.route.flat(), ...ground,
  ]);
  const { sent, frame } = await walk(words), view = () => sent.get(1) as Float32Array, params = () => sent.get(2) as Float32Array;
  assert.equal(new TextDecoder().decode(sent.get(0)!), "p_moments\0p_haze\0p_zenith\0p_horizon\0p_up\0p_air\0p_band\0\0");
  frame(0, 0, 0, 0, 0, 0);
  at(made.route[0]!).forEach((v, k) => assert.ok(Math.abs(v - view()[9 + k]!) < 1e-3, "it starts on the route"));
  assert.equal(view().length, 40);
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
