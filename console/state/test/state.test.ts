import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { bundle, layoutOf } from "../bundle.ts";
import { constants, differ, layout, row as rowOf, rust, script } from "../layout.ts";
import { compare, read } from "../replay.ts";
import cards, { step } from "./cards.ts";

const scene = () => ({
  camera: { x: 1.5, y: -2, fov: 49 }, sun: { x: 0, y: 1, z: 0 }, warm: { r: 1, g: 0.5, b: 0.25 },
  cars: [{ x: 3, braking: true, at: { x: 1, y: 2 } }, { x: 4, braking: false, at: { x: 5, y: 6 } }], lamps: [0, 0.5, 1], match: 7, isWet: true,
});
const module = async (source: string) => await import("data:text/javascript," + encodeURIComponent(source)) as { length: number; digest: number; write(s: unknown, out: Float32Array): void };

test("a row holds every number of the state in the order of its names", async () => {
  const l = layout(scene()), row = new Float32Array(l.length), { write, length, digest } = await module(script(l));
  write(scene(), row);
  assert.equal(length, 1 + l.fields.length);
  assert.deepEqual([...row], [digest, 1.5, -2, 49, 0, 1, 0, 1, 0.5, 0.25, 3, 1, 1, 2, 4, 0, 5, 6, 0, 0.5, 1, 7, 1]);
  assert.deepEqual([...rowOf(l, scene())], [...row]);
  assert.equal(l.fields[10]!.path, "cars[0].braking");
  // It is exact in a float, and empty memory does not have it.
  assert.ok(Math.fround(digest) === digest && digest > 0);
});

test("another state has another digest: a name, a kind, an order, a length", () => {
  const of = (change: (s: any) => void) => { const s = scene() as any; change(s); return layout(s).digest; }, same = of(() => {});
  assert.equal(of(s => { s.camera.x = 100; }), same);
  const others = [
    of(s => { s.camera.z = 0; }), of(s => { s.isWet = 1; }), of(s => { s.lamps.push(1); }), of(s => { delete s.match; s.mach = 7; }),
    of(s => { const { x, ...rest } = s.camera; s.camera = { ...rest, x }; }),
  ];
  assert.equal(new Set([same, ...others]).size, 1 + others.length);
});

test("what cannot be a row says where", () => {
  const bad = (value: unknown, say: RegExp) => assert.throws(() => layout(value), say);
  bad({ a: { name: "x" } }, /state\.a\.name is a string/);
  bad({ people: [] }, /state\.people is an empty list/);
  bad({ people: [{ x: 1 }, { y: 1 }] }, /state\.people\[1\] is not made like/);
  bad({ at: new Map() }, /state\.at is a Map/);
  bad({ row: new Float32Array(3) }, /state\.row is a Float32Array/);
  bad({ later: undefined }, /state\.later is a undefined/);
  bad({ "x-y": 1 }, /letters and digits/);
  bad(3, /a state is an object/);
});

test("the structs read what the script writes, with the game's names, and refuse what is not theirs", async (t) => {
  const l = layout(scene()), row = new Float32Array(l.length), dir = mkdtempSync(join(tmpdir(), "state-"));
  const text = rust(l, "a test");
  assert.match(text, /pub cars: \[Car; 2\]/);
  assert.match(text, /pub r#match: f32/);
  assert.match(text, /pub is_wet: bool/);
  assert.match(text, /pub warm: \[f32; 3\]/);
  if (spawnSync("rustc", ["--version"]).status !== 0) return t.skip("no rustc here");
  (await module(script(l))).write(scene(), row);
  writeFileSync(join(dir, "state.rs"), text);
  writeFileSync(join(dir, "main.rs"), `mod state;
use state::State;
fn main() {
    let row = [${[...row].map(v => `${v}f32`).join(", ")}];
    let s = State::read(&row).unwrap();
    assert_eq!((s.camera.fov, s.warm, s.lamps, s.is_wet, s.r#match), (49., [1., 0.5, 0.25], [0., 0.5, 1.], true, 7.));
    assert_eq!((s.cars[1].x, s.cars[0].braking, s.cars[1].braking, s.cars[1].at), (4., true, false, [5., 6.]));
    let mut other = row;
    other[0] += 1.;
    assert!(State::read(&other).unwrap_err().contains("not of one build"));
    assert!(State::read(&row[1..]).is_err());
    other = row;
    other[10] = f32::NAN;
    assert_eq!(State::read(&other).unwrap_err(), "cars[0].x is NaN");
}
`);
  execFileSync("rustc", ["--edition", "2021", "-D", "warnings", "-o", join(dir, "main"), join(dir, "main.rs")], { stdio: "pipe" });
  execFileSync(join(dir, "main"));
});

test("a second game goes through the same tool, and its script does what its modules do", async () => {
  const file = join(import.meta.dirname, "cards.ts"), l = await layoutOf(file), dir = mkdtempSync(join(tmpdir(), "cards-"));
  writeFileSync(join(dir, "entry.ts"), `import { state, step } from ${JSON.stringify(file)}\nimport { length, write } from "threert:state"\nexport const row = new Float32Array(length)\nexport function frame(n) { const more = step(n); write(state, row); return more }\n`);
  const { code, modules } = await bundle(join(dir, "entry.ts"), { state: l });
  assert.ok(modules.some(m => m.endsWith("examples/cards/battle.ts")));
  writeFileSync(join(dir, "app.mjs"), code);
  const app = await import(pathToFileURL(join(dir, "app.mjs")).href) as { row: Float32Array; frame(n: number): boolean };
  const row = new Float32Array(l.length), { write } = await module(script(l));
  let frames = 0;
  for (let more = true; more; frames++) {
    more = step(frames);
    assert.equal(app.frame(frames), more);
    write(cards, row);
    assert.deepEqual(differ(l, app.row, row), { path: "digest", by: 0 });
  }
  assert.ok(frames > 60);
});

test("a script that reaches a renderer or a page's package is refused by name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reach-"));
  writeFileSync(join(dir, "look.ts"), `import { Color } from "three/webgpu"\nexport const red = new Color(1, 0, 0)\n`);
  writeFileSync(join(dir, "entry.ts"), `import * as host from "node:wasi"\nimport { red } from "./look.ts"\nhost.frame(() => red)\n`);
  await assert.rejects(bundle(join(dir, "entry.ts")), /look\.ts imports three\/webgpu.*keep what draws apart/s);
  writeFileSync(join(dir, "entry.ts"), `import { write } from "threert:state"\nwrite({}, new Float32Array(1))\n`);
  await assert.rejects(bundle(join(dir, "entry.ts")), /nobody said which: --state/);
});

test("a replay's log gives its rows back, and a difference has a name and a frame", async () => {
  const file = join(import.meta.dirname, "cards.ts"), dir = mkdtempSync(join(tmpdir(), "replay-")), l = await layoutOf(file);
  // In a process of its own: the battle is one object, and the test above played it to its end.
  execFileSync(process.execPath, [join(import.meta.dirname, "../replay.ts"), file, dir, "--every", "7"], { stdio: "pipe" });
  const words = new Float32Array(new Uint8Array(readFileSync(join(dir, "node.f32"))).buffer), log = execFileSync(process.execPath, ["-e", `
    globalThis.host = { frame(f) { globalThis.frame = f }, log(s) { console.log('[12:00] ' + s); if (s.startsWith('replayed')) globalThis.over = true } };
    (0, eval)(require('node:fs').readFileSync(${JSON.stringify(join(dir, "replay.iife.js"))}, 'utf8')); while (!globalThis.over) frame()`], { encoding: "utf8" });
  const rows = read(log, l.length);
  assert.equal(rows.size, words.length / l.length);
  assert.deepEqual([...rows.values()].flatMap(r => [...r]), [...words]);
  const other = new Map([...rows].map(([n, r]) => [n, r.slice()]));
  assert.equal(compare(l, rows, other)[0]!.by, 0);
  other.get(14)![1] = 50;
  const [first] = compare(l, rows, other);
  assert.deepEqual([first!.path, first!.frame], ["boss.hp", 14]);
  assert.throws(() => read(log.replace(/replay 14 0 \w+ /, "replay 14 1 "), l.length), /frame 14 has/);
});

test("what a game knows from the start is there as constants", (t) => {
  const text = constants({ stops: [{ name: "The \"close\"", x: 1, at: [2, 3.5] }, { name: "St Giles’", x: -1e-7, at: [0, 1] }], hours: [9.5, 17] });
  assert.match(text, /pub const STOPS: \[Stop; 2\]/);
  assert.match(text, /pub name: &'static str/);
  assert.match(text, /pub const HOURS: \[f32; 2\] = \[9\.5, 17\.0\]/);
  assert.throws(() => constants({ a: [1, "x"] }), /a is a list of f32 and &str/);
  assert.throws(() => constants({ a: undefined }), /a is a undefined/);
  if (spawnSync("rustc", ["--version"]).status !== 0) return t.skip("no rustc here");
  const dir = mkdtempSync(join(tmpdir(), "facts-"));
  writeFileSync(join(dir, "main.rs"), text + "fn main() { assert!(facts::STOPS[0].name == \"The \\\"close\\\"\" && facts::STOPS[1].at[1] == 1.0) }");
  execFileSync("rustc", ["--edition", "2021", "-A", "dead_code", "-o", join(dir, "main"), join(dir, "main.rs")]);
  execFileSync(join(dir, "main"));
});
