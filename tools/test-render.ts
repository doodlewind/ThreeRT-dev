// Atomic rendering tests (layer A of the suite): each tests/render/*.ts module checks one feature
// against a known answer (physics, a converged render or UE) and passes, fails or is unsupported. One warm renderer
// process runs them all; each is sized to ~300 ms; the layer stays under a minute.
//
//   node tools/test-render.ts [filter] [--jobs n] [--shard i/n] [--known FILE] [--assets DIR] [--json out.json] [--out DIR (default out/tests/render)]
//
// --jobs n runs n tests at a time, each in a renderer process of its own (default 1: they share the one GPU). For a
// software device: nearly all of a test's time there is the device's compiler, which works on one core.
// --shard i/n runs every n-th test from the i-th, in file order: the n runs together are the suite, and each has a
// share of every group of tests (CI runs them on n machines).
// --known FILE names the tests known to fail on the device the run is on (tests/render/known/: a test id a line, `#`
// starts a comment). One of them that fails is said so and does not fail the run; one that passes does fail it, so
// that the list is what the device does. `either` after an id: the test fails on some of the device's machines and
// passes on others (a bound on time), and neither fails the run.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { bundleGame } from "./bundle-game.ts";
import { rendererBin, repoRoot, summary, waitGpuLock } from "./lib/bench.ts";
import type { Region, TestMeta } from "../tests/render/lib.ts";

const args = process.argv.slice(2);
const flag = (k: string, d: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const filter = args.find((a) => !a.startsWith("--") && !args[args.indexOf(a) - 1]?.startsWith("--"));
const assets = resolve(flag("--assets", repoRoot));
const dir = join(repoRoot, "tests/render");
const out = resolve(flag("--out", join(repoRoot, "out/tests/render")));
mkdirSync(out, { recursive: true });
// Its renders would skew another run's timings: wait for the GPU lock (tools/lib/bench.ts) and hold it.
await waitGpuLock("test-render");

/** (`known`: a failure the device's list names, or a pass it did not expect; `either`: a result the list takes both ways.) */
type Result = { id: string; features: string[]; status: "pass" | "fail" | "unsupported"; known?: boolean; either?: boolean; measured?: number | number[]; expected?: unknown; ms: number; detail?: string };

const shard = /^(\d+)\/(\d+)$/.exec(flag("--shard", "1/1"))?.slice(1).map(Number);
if (!shard || shard[0] < 1 || shard[0] > shard[1]) throw new Error(`--shard i/n with 1 <= i <= n, not ${flag("--shard", "")}`);
const jobs = Number(flag("--jobs", "1"));
if (!Number.isInteger(jobs) || jobs < 1) throw new Error(`--jobs n with n >= 1, not ${flag("--jobs", "")}`);
const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "lib.ts").sort();
const tests: { file: string; meta: TestMeta }[] = [];
for (const f of files) {
  const meta = ((await import(join(dir, f))) as { test: TestMeta }).test;
  if (!filter || meta.id.includes(filter) || f.includes(filter)) tests.push({ file: f, meta });
}
const mine = tests.filter((_, k) => k % shard[1] === shard[0] - 1);
const knownFile = flag("--known", "");
/** The list's tests; true: `either`. */
const known = new Map<string, boolean>();
for (const line of knownFile ? readFileSync(knownFile, "utf8").split("\n") : []) {
  const [id, word, ...more] = line.replace(/#.*/, "").trim().split(/\s+/);
  if (!id) continue;
  if ((word && word !== "either") || more.length) throw new Error(`${knownFile}: a test id, or a test id and \`either\`, not "${line.trim()}"`);
  known.set(id, word === "either");
}
const strangers = [...known.keys()].filter((k) => !tests.some((t) => t.meta.id === k));
if (strangers.length && !filter) throw new Error(`${knownFile} names no test of the suite: ${strangers.join(", ")}`);

const t0 = performance.now();
let stderr = "";
// (The loop guard, THREERT_LOOP_GUARD: an offline render it stopped is an error; a live test's frames it stopped are
// only said here. Wrong pixels either way: the run fails.)
let guardStops = "";
/** A warm renderer process, ready for jobs; `ended` says how it went once it has. */
async function serve() {
  const proc = spawn(rendererBin, ["serve"], { stdio: ["pipe", "pipe", "pipe"] });
  const ended = new Promise<string>((done) => {
    proc.on("error", (e) => done(e.message));
    proc.on("exit", (code, signal) => done(signal ?? `exit code ${code}`));
  });
  // (A job written to a process that has gone: its reply never comes, which is what says so.)
  proc.stdin!.on("error", () => {});
  proc.stderr!.on("data", (d) => {
    stderr = (stderr + d).slice(-4000);
    guardStops = /live: the loop guard has stopped[^\n]*/.exec(String(d))?.[0] ?? guardStops;
  });
  const lines = createInterface({ input: proc.stdout! })[Symbol.asyncIterator]();
  if ((await lines.next()).done) throw new Error(`${rendererBin} serve did not start: ${await ended}`);
  return { proc, lines, ended };
}
type Ask = (job: object) => Promise<{ ok: boolean; error?: string; stats?: any }>;
/**
 * A renderer that takes jobs, one at a time. `ask`: a job's reply. A job that takes the process down is answered
 * `ok: false` with how the process ended, and the jobs after it go to a new process: one test's crash is that test's
 * failure.
 */
async function warmRenderer(): Promise<{ ask: Ask; end: () => void }> {
  let renderer = await serve();
  let id = 0;
  return {
    async ask(job) {
      renderer.proc.stdin!.write(JSON.stringify({ id: ++id, ...job }) + "\n");
      const line = await renderer.lines.next();
      if (!line.done) return JSON.parse(line.value as string);
      const how = await renderer.ended;
      renderer = await serve();
      return { ok: false, error: `the renderer went down (${how})` };
    },
    end: () => renderer.proc.stdin!.end(),
  };
}

/** Mean radiance (RGB) of a region of a raw f32 RGB image. */
function region(px: Float32Array, w: number, h: number, [u0, v0, u1, v1]: Region): [number, number, number] {
  const [x0, x1, y0, y1] = [Math.floor(u0 * w), Math.max(Math.floor(u0 * w) + 1, Math.ceil(u1 * w)), Math.floor(v0 * h), Math.max(Math.floor(v0 * h) + 1, Math.ceil(v1 * h))];
  const s = [0, 0, 0];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) for (let c = 0; c < 3; c++) s[c] += px[(y * w + x) * 3 + c];
  const n = (x1 - x0) * (y1 - y0);
  return [s[0] / n, s[1] / n, s[2] / n];
}
const lum = (c: number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

const results: Result[] = [];
const pad = (s: string, n: number) => s.padEnd(n);
/** A test's result: kept, and said now (a run that is stopped has said what it had done). */
function done(r: Result) {
  if (known.get(r.id) && r.status !== "unsupported") r.either = true;
  else if (known.has(r.id) && r.status !== "unsupported") {
    r.known = true;
    if (r.status === "pass") r.detail = [r.detail, `passes, and ${knownFile} says it fails here: take it off the list`].filter(Boolean).join("; ");
  }
  results.push(r);
  const mark = r.status === "pass" ? (r.known ? "FAIL" : "PASS") : r.status === "fail" ? (r.known || r.either ? "KNOWN" : "FAIL") : "----";
  console.log(`${mark} ${pad(r.id, 34)} ${pad(JSON.stringify(r.measured ?? ""), 24)} expected ${pad(JSON.stringify(r.expected ?? ""), 22)} ${r.ms.toFixed(0).padStart(5)} ms${r.detail ? `  ${r.detail}` : ""}`);
}
/** Renders a test on a renderer and says its result. */
async function run({ file, meta }: (typeof tests)[number], ask: Ask) {
  const t = performance.now();
  const missing = (meta.requires ?? []).filter((r) => !existsSync(join(assets, r)));
  if (missing.length) {
    done({ id: meta.id, features: meta.features, status: "unsupported", ms: 0, detail: `missing ${missing.join(", ")}` });
    return;
  }
  const name = file.replace(/\.ts$/, "");
  const bundle = (await bundleGame(join(dir, file), join(out, `${name}.js`))).out;
  const hdr = join(out, `${name}.raw`);
  const reply = await ask({ game: bundle, assets, out: join(out, `${name}.png`), hdr, spp: meta.spp ?? 64, denoise: false, live: meta.live, scale: meta.scale, reconstruction: meta.reconstruction, approx: meta.approx, time: meta.time });
  const ms = performance.now() - t;
  if (!reply.ok) {
    const unsupported = /unsupported|not supported/i.test(String(reply.error));
    done({ id: meta.id, features: meta.features, status: unsupported ? "unsupported" : "fail", ms, detail: String(reply.error).split("\n")[0] });
    return;
  }
  const { width: w, height: h } = reply.stats;
  const buf = readFileSync(hdr);
  const px = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const m = meta.metric;
  let ok: boolean, measured: number | number[], expected: unknown;
  if (m.kind === "radiance") {
    const c = region(px, w, h, m.region);
    if (Array.isArray(m.expected)) {
      measured = c.map((v) => +v.toPrecision(4));
      ok = m.expected.every((e, k) => Math.abs(c[k] - e) <= m.tolerance * Math.max(e, 1e-6) + 1e-6);
    } else {
      measured = +lum(c).toPrecision(4);
      ok = Math.abs(measured - m.expected) <= m.tolerance * Math.abs(m.expected);
    }
    expected = Array.isArray(m.expected) ? m.expected.map((e) => +e.toPrecision(4)) : +m.expected.toPrecision(4);
  } else if (m.kind === "exposure") {
    measured = +(+reply.stats.ev100).toFixed(3);
    ok = Math.abs(measured - m.expected) <= m.tolerance;
    expected = +m.expected.toFixed(3);
  } else {
    const a = lum(region(px, w, h, m.a)), b = lum(region(px, w, h, m.b));
    measured = +(a / Math.max(b, 1e-12)).toPrecision(4);
    // A black reference region would make 0 / 0 pass as a ratio of 0.
    ok = b > 1e-6 && Math.abs(measured - m.expected) <= m.tolerance;
    expected = m.expected;
    if (b <= 1e-6) {
      done({ id: meta.id, features: meta.features, status: "fail", measured, expected, ms, detail: "reference region b is black" });
      return;
    }
  }
  let detail: string | undefined;
  const pf = meta.prefiltered;
  if (pf) {
    // The same scene twice more: one ray a pixel, and at k times the resolution (four times the samples a pixel of
    // the converged picture), box-filtered down to it.
    const k = pf.supersample ?? 8;
    const again = async (tag: string, spp: number, scale: number): Promise<Float32Array> => {
      const raw = join(out, `${name}.${tag}.raw`);
      const r = await ask({ game: bundle, assets, out: join(out, `${name}.${tag}.png`), hdr: raw, spp, denoise: false, approx: meta.approx, time: meta.time, width: w * scale, height: h * scale });
      if (!r.ok) throw new Error(String(r.error).split("\n")[0]);
      const b = readFileSync(raw);
      const big = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
      if (scale === 1) return big;
      const small = new Float32Array(w * h * 3);
      for (let y = 0; y < h * scale; y++) for (let x = 0; x < w * scale; x++) for (let c = 0; c < 3; c++) small[(Math.floor(y / scale) * w + Math.floor(x / scale)) * 3 + c] += big[(y * w * scale + x) * 3 + c] / (scale * scale);
      return small;
    };
    /** Mean absolute difference of two pictures' luminance over the region, over the second's mean there. */
    const differs = (a: Float32Array, b: Float32Array) => {
      const [u0, v0, u1, v1] = pf.region;
      let d = 0, s = 0;
      for (let y = Math.floor(v0 * h); y < Math.ceil(v1 * h); y++) for (let x = Math.floor(u0 * w); x < Math.ceil(u1 * w); x++) {
        const at = (p: Float32Array) => lum([p[(y * w + x) * 3], p[(y * w + x) * 3 + 1], p[(y * w + x) * 3 + 2]]);
        d += Math.abs(at(a) - at(b));
        s += at(b);
      }
      return s > 1e-9 ? d / s : Infinity;
    };
    try {
      const one = differs(await again("one", 1, 1), px);
      const fine = differs(px, await again("fine", Math.max(2, Math.ceil((4 * (meta.spp ?? 64)) / (k * k))), k));
      ok = ok && one <= (pf.oneRay ?? Infinity) && fine <= pf.converged;
      detail = `one ray ${one.toPrecision(3)}${pf.oneRay === undefined ? "" : ` (<= ${pf.oneRay})`}, converged ${fine.toPrecision(3)} (<= ${pf.converged})`;
    } catch (e) {
      ok = false;
      detail = String((e as Error).message);
    }
  }
  done({ id: meta.id, features: meta.features, status: ok ? "pass" : "fail", measured, expected, ms: performance.now() - t, detail });
}
// Each renderer takes the next test when it is through with one.
const waiting = [...mine];
await Promise.all(Array.from({ length: Math.min(jobs, Math.max(mine.length, 1)) }, async () => {
  const { ask, end } = await warmRenderer();
  for (let test = waiting.shift(); test; test = waiting.shift()) await run(test, ask);
  end();
}));
// (Said as they were done; kept in file order.)
const order = new Map(mine.map((t, k) => [t.meta.id, k]));
results.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
const total = performance.now() - t0;

// Feature x pass rate.
const features = new Map<string, { pass: number; total: number; unsupported: number }>();
for (const r of results) {
  for (const f of r.features) {
    const e = features.get(f) ?? { pass: 0, total: 0, unsupported: 0 };
    e.total++;
    if (r.status === "pass") e.pass++;
    if (r.status === "unsupported") e.unsupported++;
    features.set(f, e);
  }
}
console.log("\nfeature                 pass / tests (unsupported)");
for (const [f, e] of [...features].sort()) console.log(`${pad(f, 23)} ${e.pass} / ${e.total}${e.unsupported ? ` (${e.unsupported})` : ""}`);
// (A failure the device's list names is not one of the run's; a pass the list did not expect is.)
const unsupported = results.filter((r) => r.status === "unsupported").length;
const knownFails = results.filter((r) => r.status === "fail" && (r.known || r.either)).length;
const failed = results.filter((r) => (r.status === "fail" && !r.known && !r.either) || (r.status === "pass" && r.known)).length;
const passed = results.length - unsupported - knownFails - failed;
writeFileSync(flag("--json", join(out, "results.json")), JSON.stringify({ at: new Date().toISOString(), total_ms: total, results }, null, 1));
console.log(`\n${passed} pass, ${failed} fail, ${unsupported} unsupported${knownFails ? `, ${knownFails} known to fail` : ""} of ${results.length} in ${(total / 1000).toFixed(1)} s`);
summary("test-render A: pass rate", passed / Math.max(results.length, 1), { lowerIsBetter: false, digits: 3 });
summary("test-render A: wall time", total / 1000, { unit: " s", digits: 1 });
if (stderr && failed) console.error(stderr.split("\n").filter((l) => /error|panic/i.test(l)).slice(-5).join("\n"));
if (guardStops) console.log(`test-render: ${guardStops}`);
process.exitCode = failed || guardStops ? 1 : 0;
