// What the checks of the hybrid renderer are made of: runs of the built host, and comparisons of the pictures it leaves.
import { strict as assert } from "node:assert";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { format } from "node:util";
import { build, type BuildOptions } from "esbuild";
import { PNG } from "pngjs";
import { bundleHybridEntry, type HybridBuildDefaults } from "../hybrid-entry.ts";

export const root = join(import.meta.dirname, "../..");
export const flag = (name: string) => process.argv.includes(name);
export function option(name: string) {
  const i = process.argv.indexOf(name);
  if (i < 0) return;
  const value = process.argv[i + 1];
  if (!value || value.startsWith("--")) throw new Error(name + " needs a value");
  return value;
}

export const requireDLSS = flag("--require-dlss"), requireOIDN = flag("--require-oidn");
const requireFSR4 = flag("--require-fsr4");
export const requireFSR = flag("--require-fsr") || requireFSR4;
export const vendor = flag("--vendor") || requireDLSS || requireOIDN || requireFSR;
/** The folder of a packaged game, which is inspected in place of the checks. */
export const application = option("--app");
const folder = application ?? option("--out");
export const out = folder ? resolve(folder) : join(root, vendor ? "out/hybrid-vendor" : "out/hybrid");
export const bin = join(out, "threert-hybrid" + (process.platform === "win32" ? ".exe" : ""));
/** How many checks run at a time. */
export const jobs = Number(option("--jobs") ?? 4);
// Checks that share a GPU take longer, each of them.
const patience = jobs > 1 ? 400 : 100;

export interface Check {
  name: string;
  body: () => unknown;
  /** Needs hardware ray queries. */
  rays: boolean;
  /** Opens a window, or measures time, and has the machine for itself. */
  alone: boolean;
}
export const checks: Check[] = [];
export function check(name: string, body: () => unknown, { rays = true, alone = false } = {}) {
  checks.push({ name, body, rays, alone });
}
/** A check that runs `webgpu/sample/<name>-test.ts`, which says at its end that it has `passed`, and compares its pictures. */
export function fixture(name: string, passed: RegExp, compared?: (log: string) => unknown) {
  check(name, async () => {
    const log = await run(["--script", await sample(name + "-test")], true);
    assert.match(log, passed);
    await compared?.(log);
  });
}

interface Report { notes: string[]; wrong: string[]; seconds: number }
const reports = new AsyncLocalStorage<Report>();
export async function perform(check: Check) {
  const report: Report = { notes: [], wrong: [], seconds: 0 }, start = performance.now();
  await reports.run(report, async () => {
    try { await check.body(); } catch (error) { report.wrong.push(error instanceof Error ? error.stack ?? error.message : String(error)); }
  });
  report.seconds = (performance.now() - start) / 1000;
  return report;
}
/** Something worth reading in the report of a check. */
export const say = (...values: unknown[]) => { reports.getStore()!.notes.push(format(...values)); };
/** Pictures are independent of each other: one that is wrong does not keep the others of a check from being compared. */
function expect(right: boolean, message: string) {
  if (!right) reports.getStore()!.wrong.push(message);
}

/** Runs a program to its end without keeping the other checks waiting. */
export async function launch(command: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const child = spawn(command, args, {
    cwd: root, timeout: (patience + 20) * 1000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env },
  });
  const read = async (stream: typeof child.stdout) => {
    let text = "";
    for await (const part of stream.setEncoding("utf8")) text += part;
    return text;
  };
  const [[status], stdout, stderr] = await Promise.all([once(child, "close"), read(child.stdout), read(child.stderr)]);
  return { status: status as number | null, stdout, stderr };
}
/** Runs the host, and gives what it has printed. */
export async function run(extra: string[], hw: boolean, env: NodeJS.ProcessEnv = {}) {
  const { status, stdout, stderr } = await launch(bin,
    ["--test-job", "--size", "641x401", "--timeout", String(patience), ...extra], { ...env, THREERT_HWRT: hw ? "1" : "0" });
  const log = stdout + stderr;
  assert.equal(status, 0, log);
  assert.doesNotMatch(log, /\[error\]|uncaptured|validation error|device lost/i);
  return log;
}

export function statsFrom(log: string) {
  return [...log.matchAll(/\[log\] (?:entry|hybrid) (\{[^\n]+\})/g)].map(m => JSON.parse(m[1]));
}
export function readings(log: string) {
  const values = statsFrom(log);
  assert.ok(values.length, "No render statistics in " + log);
  return values;
}

// Several checks may ask for the same bundle.
const bundles = new Map<string, { settings: string; path: Promise<string> }>();
function bundle(name: string, settings: string, write: (path: string) => Promise<unknown>) {
  const path = join(out, "test", name + ".js"), made = bundles.get(name);
  if (made) assert.equal(made.settings, settings, "two bundles have the name " + name);
  else bundles.set(name, { settings, path: write(path).then(() => path) });
  return bundles.get(name)!.path;
}
/** Bundles `webgpu/sample/<name>.ts`, which makes its own renderer. */
export function sample(name: string, { as = name, define = {}, ...options }: BuildOptions & { as?: string } = {}) {
  return bundle(as, JSON.stringify(define), outfile => build({
    entryPoints: [join(root, "webgpu/sample", name + ".ts")],
    define: { __THREERT_SHOT_DIR__: JSON.stringify(join(out, "test")), ...define },
    format: "iife", target: "es2022", bundle: true, outfile, ...options,
  }));
}
/** Bundles an application in the way of a game that is built with these `defaults`. `before` runs ahead of it. */
export function entry(name: string, defaults: HybridBuildDefaults = {}, { as = name, before = "", from = "webgpu/tests/entries" } = {}) {
  return bundle(as, before + JSON.stringify(defaults), async path => writeFileSync(path,
    before + await bundleHybridEntry(join(root, from, name + ".ts"), { defaults, out: join(out, "test") })));
}
/** The demonstration scenes without the radiance cache: the order in which rays reach it differs from run to run. */
export const uncached = () => sample("hybrid", {
  as: "uncached", mainFields: ["module", "main"], loader: { ".glb": "binary" },
  define: { __THREERT_HYBRID_OPTIONS__: JSON.stringify({ radianceCache: false }) },
});

export const file = (name: string) => join(out, "test", name + ".png");
const begin = Date.now();
/** Whether there is such a picture, and it is not left from an earlier time. */
export function written(name: string) {
  const found = statSync(file(name), { throwIfNoEntry: false });
  return !!found && found.mtimeMs >= begin;
}
export function picture(name: string) {
  assert.ok(written(name), "missing picture " + name);
  return PNG.sync.read(readFileSync(file(name)));
}
/** Two pictures that have the same size. */
function pair(a: string, b: string) {
  const x = picture(a), y = picture(b);
  assert.deepEqual([x.width, x.height], [y.width, y.height]);
  return [x, y] as const;
}
/** Runs a script for some `frames`, and gives their pictures. */
export async function sequence(name: string, frames: number, args: string[], env: NodeJS.ProcessEnv = {}) {
  const dir = join(out, "test", name);
  mkdirSync(dir, { recursive: true });
  const log = await run([...args, "--frames", String(frames), "--sequence", dir], true, env);
  return { log, images: Array.from({ length: frames }, (_, i) => picture(name + "/" + String(i).padStart(5, "0"))) };
}

/** Two pictures differ, or are the `same`. */
export function compare(a: string, b: string, same = false) {
  const [x, y] = pair(a, b);
  let changed = 0;
  for (let i = 0; i < x.data.length; i += 4) {
    const delta = Math.max(...[0, 1, 2].map(c => Math.abs(x.data[i + c] - y.data[i + c])));
    if (delta > 2) changed++;
  }
  if (same) expect(x.data.equals(y.data), a + " differs from " + b);
  else expect(changed > 500, a + " has no meaningful difference from " + b);
  say(`${a} / ${b}: ${changed} pixels differ by >2 levels`);
}
// The ray queue rounds the direction of a ray to 40 bits. Where two shaders work it out with another last bit, it can
// end a step apart, and at the edge of something such a ray sees what is beside it. This is room for four pixels.
export const edges = 12;
/** A few single values, `strays`, may differ by any amount: rays that pass an edge on its other side. */
export function equivalent(a: string, b: string, mean = 0.01, limit = 2, strays = 0) {
  const [x, y] = pair(a, b);
  let peak = 0, total = 0, over = 0;
  for (let i=0;i<x.data.length;i++) {
    const d = Math.abs(x.data[i]-y.data[i]);
    peak = Math.max(peak,d);
    total += d;
    if (d > limit) over++;
  }
  expect(over <= strays && total/x.data.length < mean,a+" vs "+b+" peak "+peak+" over "+over+" sum "+total);
}
// Compare noisy captures by the mean of 40 pixel blocks in each half.
export function halves(a: string, b: string, left: boolean, right: boolean) {
  const [x, y] = pair(a, b);
  const size = 40, middle = x.width >> 1, peaks = [0, 0];
  for (const side of [0, 1]) for (let v = 0; v + size <= x.height; v += size) {
    for (let u = side * middle; u + size <= (side + 1) * middle; u += size) {
      const sum = [0, 0, 0];
      for (let j = v; j < v + size; j++) for (let i = u; i < u + size; i++) {
        for (let c = 0; c < 3; c++) sum[c] += x.data[4 * (j * x.width + i) + c] - y.data[4 * (j * x.width + i) + c];
      }
      peaks[side] = Math.max(peaks[side], ...sum.map(s => Math.abs(s) / (size * size)));
    }
  }
  for (const [side, changed] of [left, right].entries()) {
    expect(changed ? peaks[side] > 40 : peaks[side] < 16, a + " / " + b + " block means " + peaks);
  }
}
/** A picture may show another thing in its left and in its right half. Only the named halves differ. */
export function split(a:string,b:string,left:boolean,right:boolean) {
  const [x, y] = pair(a, b);
  const edits=[0,0];
  for(let i=0;i<x.data.length;i+=4) {
    const side=(i/4)%x.width < Math.floor(x.width/2) ? 0 : 1;
    if([0,1,2].some(k=>Math.abs(x.data[i+k]-y.data[i+k])>2)) edits[side]++;
  }
  for(const [side,changed] of [left,right].entries()) {
    expect(changed ? edits[side]>500 : edits[side]===0,a+" / "+b+" left,right "+edits);
  }
}
/** A color on the middle line of a picture. */
export function sampleRGB(name: string, x = 0.5) {
  const p = picture(name);
  const pos = 4 * (Math.floor(p.height / 2) * p.width + Math.floor(p.width * x));
  return [...p.data.subarray(pos, pos + 3)];
}
export const linear = (v: number) => v <= 10 ? v / (255 * 12.92) : ((v / 255 + 0.055) / 1.055) ** 2.4;

/** Runs one of the demonstration scenes and gives the statistics of its last frame. */
export async function captureFrame(scene: string, name: string, ...args: string[]) {
  const stats = readings(await run(["--scene", scene, "--shot", file(name), ...args], true)).at(-1);
  assert.partialDeepStrictEqual(stats, {
    active: true, bounce: true, skippedMeshes: 0, rasterReason: null,
  });
  assert.ok(picture(name).data.some((v, i) => i % 4 !== 3 && v > 175), name + " looks blank");
  return stats;
}
export async function capture(scene: string, name: string, ...args: string[]) {
  const stats = await captureFrame(scene, name, ...args);
  assert.equal(stats.normalUploadBytes, 0, name + " re-uploaded normals after warmup");
  return stats;
}

export function checkFsr(stats: { upscaler: string; upscalerVersion: string | null; reconstructionFallback: string | null } | undefined) {
  assert.ok(stats, "No active view to validate FSR");
  if (stats.upscaler === "fsr") {
    assert.equal(stats.reconstructionFallback, null);
    assert.match(stats.upscalerVersion ?? "", requireFSR4 ? /^4\./ : /^(3\.1\.|4\.)/);
  } else {
    assert.ok(!requireFSR, "FSR runtime unavailable: " + stats.reconstructionFallback);
    assert.equal(stats.upscaler, "temporal");
    assert.ok(stats.reconstructionFallback);
    assert.equal(stats.upscalerVersion, null);
  }
}

if (!existsSync(bin)) throw new Error("Run node tools/build.ts --renderer hybrid first");
mkdirSync(join(out, "test"), { recursive: true });
