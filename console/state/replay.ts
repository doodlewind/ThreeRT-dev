// One recording, played on every engine that a game runs on, and what each of them made of it:
//
//   node console/state/replay.ts <replay.ts> <out> [--every 30] [--native] [--logs <file> ...] [--within 0.01]
//
// `replay.ts` is a script of the game's own modules: its default export is the state, and `step(frame)` plays one frame of
// the recording, until it returns false. Its frames, its input and its ground come with it, so nothing depends on where it
// runs.
//
//   <out>/node.f32     the rows of every `every`th frame, as this node calculates them: what the others are held against
//   <out>/replay.js    the same as an app for any console (console/ps3/aot/host.ts), which writes its rows to the log. tsn
//                      compiles it like any other app
//   <out>/replay.iife.js  for an engine that evaluates scripts: it finds `host.frame` and `host.log`
//
// `--native` compiles it for this machine and runs it. `--logs` reads what a console wrote. Whatever differs by more than
// `within` anywhere is an error, and the names of the largest differences are printed.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { bundle, layoutOf } from "./bundle.ts";
import { script, type Layout } from "./layout.ts";

export interface Replay { default: object; step(frame: number): boolean }
/** Row by row, with the number of its frame. */
export type Rows = Map<number, Float32Array>;

/** Plays it here. */
export function play({ default: state, step }: Replay, every: number, write: (state: object, row: Float32Array) => void, length: number): Rows {
  const rows: Rows = new Map();
  for (let n = 0, more = true; more; n++) {
    more = step(n);
    if (n % every && more) continue;
    const row = new Float32Array(length);
    write(state, row);
    rows.set(n, row);
  }
  return rows;
}
const PIECE = 16;
/** The app: some frames of the recording in each of the console's, so that it does not take as long as it did to play. */
const app = (path: string, every: number, host: string) => `${host}
import state, { step } from ${JSON.stringify(resolve(path))}
import { length, write } from 'threert:state'
const row = new Float32Array(length), bits = new Uint32Array(row.buffer)
let n = 0, more = true
function say() {
  write(state, row)
  for (let i = 0; i < length; i += ${PIECE}) {
    let line = 'replay ' + n + ' ' + i
    for (let k = i; k < Math.min(length, i + ${PIECE}); k++) line += ' ' + bits[k]!.toString(16)
    host.log(line)
  }
}
host.frame(() => {
  for (let k = 0; k < 30 && more; k++) {
    more = step(n)
    if (n % ${every} === 0 || !more) say()
    n++
    if (!more) host.log('replayed ' + n + ' frames')
  }
})
`;
/** The rows of a log. Other lines may stand between them. */
export function read(log: string, length: number): Rows {
  const rows: Rows = new Map(), found = new Map<number, number>();
  for (const [, frame, at, words] of log.matchAll(/replay (\d+) (\d+)((?: [0-9a-f]{1,8})+)\s*$/gm)) {
    const n = +frame!, values = words!.trim().split(" ").map(w => parseInt(w, 16));
    if (!rows.has(n)) rows.set(n, new Float32Array(length));
    if (+at! + values.length > length) throw new Error(`frame ${n} has more than ${length} numbers: another state`);
    new Uint32Array(rows.get(n)!.buffer).set(values, +at!);
    found.set(n, (found.get(n) ?? 0) + values.length);
  }
  for (const [n, count] of found) if (count < length) throw new Error(`frame ${n} has ${count} of ${length} numbers`);
  return rows;
}
export interface Difference { path: string; frame: number; by: number }
/** The largest difference of each number, the largest first. */
export function compare({ fields, digest }: Layout, right: Rows, other: Rows): Difference[] {
  const worst = new Map<string, Difference>();
  for (const [frame, a] of right) {
    const b = other.get(frame);
    if (!b) throw new Error(`frame ${frame} is missing`);
    if (b[0] !== digest) throw new Error("the rows are of another state");
    fields.forEach(({ path }, i) => { const by = Math.abs(a[i + 1]! - b[i + 1]!), old = worst.get(path); if (!old || !(by <= old.by)) worst.set(path, { path, frame, by }); });
  }
  return [...worst.values()].sort((a, b) => b.by - a.by);
}

if (import.meta.main) {
  const { values, positionals: [path, out] } = parseArgs({ allowPositionals: true, options: { every: { type: "string", default: "30" }, native: { type: "boolean" }, logs: { type: "string", multiple: true, default: [] }, within: { type: "string", default: "0.01" } } });
  if (!path || !out) throw new Error("replay.ts <replay.ts> <out> [--every 30] [--native] [--logs <file> ...] [--within 0.01]");
  const every = +values.every, state = await layoutOf(path), { length } = state;
  const { write } = await import("data:text/javascript," + encodeURIComponent(script(state))) as { write(s: object, row: Float32Array): void };
  mkdirSync(out, { recursive: true });
  const rows = play(await import(pathToFileURL(resolve(path)).href) as Replay, every, write, length), last = Math.max(...rows.keys());
  writeFileSync(join(out, "node.f32"), Buffer.concat([...rows.values()].map(r => Buffer.from(r.buffer))));
  for (const [name, format, host] of [["replay.js", "esm", "import * as host from 'node:wasi'"], ["replay.iife.js", "iife", "const host = globalThis.host"]] as const) {
    const entry = join(resolve(out), `${name}.entry.ts`);
    writeFileSync(entry, app(path, every, host));
    writeFileSync(join(out, name), (await bundle(entry, { state, format })).code);
  }
  console.log(`${last + 1} frames, ${rows.size} rows of ${length} numbers in ${out}/node.f32`);
  const logs = [...values.logs];
  if (values.native) {
    const here = import.meta.dirname, run = (command: string, ...args: string[]) => {
      const { status, stdout, error } = spawnSync(command, args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 1 << 28 });
      if (error || status) throw error ?? new Error(`${command} ${args[0]} failed`);
      return stdout;
    };
    run("python3", join(here, "../still/app/library.py"), "--app", join(out, "replay.js"), "--out", join(out, "native"));
    run("cc", "-O2", "-I", join(here, "../ps3/aot"), join(here, "replay.c"), join(out, "native/libapp.a"), "-lm",
      // tsn's runtime asks for two things that an app need not have. A Mac's linker wants to be told.
      ...(process.platform === "darwin" ? ["tsn2_fnsrc_none", "tsn2_mod_tab"].map(name => `-Wl,-U,_${name}`) : []), "-o", join(out, "replay"));
    writeFileSync(join(out, "native.log"), run(join(resolve(out), "replay")));
    logs.push(join(out, "native.log"));
  }
  for (const log of logs) {
    const all = compare(state, rows, read(readFileSync(log, "utf8"), length)), bad = all.filter(d => !(d.by <= +values.within));
    console.log(`${basename(log)}: ${bad.length ? `${bad.length} numbers are off by more than ${values.within}` : "the same"}. The most: ${all.slice(0, 5).map(d => `${d.path} ${d.by.toExponential(1)} at frame ${d.frame}`).join(", ")}`);
    if (bad.length) process.exitCode = 1;
  }
}
