import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { bundle } from "../bundle.ts";
import { respelt, unused } from "../unused.ts";

const WORLD = join(import.meta.dirname, ".."), EXAMPLE = join(WORLD, "example");
const run = async (code: string) => await import("data:text/javascript," + encodeURIComponent(code)) as { out: unknown };

test("no game knows a console, and nothing general a game", () => {
  assert.match(execFileSync(process.execPath, [join(WORLD, "check.mjs")], { encoding: "utf8" }), /none knows the other/);
});

test("methods that nobody names go, and those that a string or a method that stays names do not", async () => {
  const code = `class A { a() { return this.b() + this["c"]() } b() { return 1 } c() { return 2 } gone() { return this.too() } too() { return 9 } get seen() { return 4 } }
    const x = new A(); export const out = x.a() + x.seen`;
  const less = unused(code);
  assert.ok(!/gone|too/.test(less) && /\bb\(\)/.test(less));
  assert.equal((await run(less)).out, 7);
});

test("words that the compiler stumbles over are spelt otherwise, and mean the same", async () => {
  const code = `const stream = 2, o = { stream, sign: 5 }; const { sign } = o, f = ({ stream: s }) => s; let g = (sign, { stream }) => sign * stream;
    export const out = [stream + o.stream, sign, f(o), g(3, o), o.sign]`;
  const other = respelt(code);
  assert.deepEqual((await run(other)).out, [4, 5, 2, 6, 5]);
  assert.ok(!/(const|let|,) (sign|stream) =/.test(other));
});

// The example's script on a console made of a few arrays, with files as ../pack writes them.
async function console_(order: "big" | "little") {
  const dir = mkdtempSync(join(tmpdir(), "world-")), baked = join(dir, "baked"), data = join(dir, "data"), files = join(dir, "files");
  for (const d of [join(baked, "bodies"), join(baked, "around"), data, files]) mkdirSync(d, { recursive: true });
  const at = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), index = new Uint32Array([0, 1, 2]), one = (n: number) => new Float32Array(n).fill(1);
  writeFileSync(join(baked, "meter.json"), "[[0,1,0]]");
  writeFileSync(join(baked, "bodies/ball.bin"), Buffer.concat([at, one(9), one(6), one(9), one(9), index].map((a) => Buffer.from(a.buffer))));
  const still = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  writeFileSync(join(baked, "bodies/ball.json"), JSON.stringify({ nodes: { body: still, core: still }, parts: [{ node: "core", path: "", type: "", at: 9, normal: 9, uv: 6, color: 9, finish: 9, index: 3 }] }));
  const { facts } = await import("../facts.mjs"), { pack } = await import("../pack/world.mjs"), device = { name: "none", order, bodies: 0.001, pixel: 0.001, reach: { ground: [2, 4, 8], things: [1, 2, 6], water: 4, dense: { ground: [2, 4, 8], things: [1, 2, 6], late: 1 } } };
  const world = await facts(join(EXAMPLE, "port"), join(EXAMPLE, "game")), pieces = world.way.length / world.piece;
  pack({ world, device, baked, out: files, data, game: "", pieces, anchor: () => [0, 0] });
  writeFileSync(join(data, "bodies.json"), JSON.stringify({ models: ["world", "ball-core", "shadow"], rest: { ball: { body: still, core: still } } }));
  writeFileSync(join(data, "letters.json"), JSON.stringify({ advance: Array(96).fill(0.5) }));
  writeFileSync(join(data, "sounds.json"), '{"names":[],"shape":[]}');
  // This machine's order: numbers of its own.
  writeFileSync(join(files, "ranges.bin"), Buffer.from(new Uint32Array(3 + world.ranges.rows).fill(0).with(1, world.ranges.rows).buffer));
  writeFileSync(join(files, "around.bin"), Buffer.concat([Buffer.from(one(pieces * 18).buffer), Buffer.alloc(world.way.length / world.sunny, 255)]));
  return { dir, data, files };
}

test("a world without water, mountains, plants or sound runs from its description and its own modules", async () => {
  const { dir, data, files } = await console_("little"), app = join(dir, "app.js");
  await bundle({ script: join(EXAMPLE, "port/play.ts"), game: join(EXAMPLE, "game/src"), baked: data, out: app });
  const code = readFileSync(app, "utf8");
  assert.doesNotMatch(code, /three\/webgpu|WebGPURenderer/);
  let frame: (...n: number[]) => void = () => {};
  const last = new Map<number, { data: Float32Array; count: number }>();
  (globalThis as { HOST?: object }).HOST = {
    frame: (f: typeof frame) => { frame = f }, submit: (ch: number, d: Float32Array, count: number) => last.set(ch, { data: d.slice() as Float32Array, count }), receive: () => 0,
    size: (n: string) => existsSync(join(files, n)) ? statSync(join(files, n)).size : -1, load: (n: string, into: Uint8Array) => { into.set(readFileSync(join(files, n))); return into.length }, log() {},
  };
  const shim = code.replace(/import\s*\{([^}]*)\}\s*from\s*["']node:wasi["'];?/g, (_, l: string) => `const {${l.replace(/ as /g, ":")}} = globalThis.HOST;`), file = join(dir, "run.mjs");
  writeFileSync(file, shim);
  await import(pathToFileURL(file).href);
  const R2 = 512, START = 8, seen = new Set<number>();
  const go = (n: number, buttons = 0, steer = 0) => { for (let i = 0; i < n; i++) { frame(1 / 30, buttons, steer, 0, 0, 0); const { data, count } = last.get(9)!; for (let k = 0; k < count; k++) if (data[8 * k]! < 8192) seen.add(data[8 * k]! % 12) } };
  go(20);
  const turned = () => last.get(4)!.data.slice(0, 16), before = turned();
  go(30, R2, 0.5);
  assert.equal(last.get(4)!.count, 2);                       // the ball and what it keeps from the ground
  assert.notDeepEqual(turned(), before);
  assert.ok(turned()[7]! > 0.5);                             // steered to the right
  // Paused, nothing goes on.
  go(2, START); go(1);
  const held = turned();
  go(10, R2);
  assert.deepEqual(turned(), held);
  go(2, START);
  go(2200, R2);
  assert.equal(seen.size, 12);                               // all round, every piece of ground was asked for
  for (const { data } of last.values()) for (const v of data) assert.ok(!Number.isNaN(v));
});
