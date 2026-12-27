// Native Vulkan timestamps, collected independently of the frame benchmark.
// Use --paths for paired, reversed-order runs with isolated effects and one or two specular segments.
// Intervals may overlap. Summing them does not yield a frame's critical path.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rayPasses } from "./ray-passes.ts";

if (process.argv.includes("--app")) {
  const { applicationTimings } = await import("./three/app-timings.ts");
  applicationTimings();
  process.exit(0);
}

interface Sample {
  frame: number;
  ns: number | null;
  batches: number;
  passes: { kind: string; ns: number | null; labels: string[] }[];
}
const root = join(import.meta.dirname, "..");
const out = join(root,"out/hybrid");
const exe = join(out, "threert-hybrid" + (process.platform === "win32" ? ".exe" : ""));
if (!existsSync(exe)) throw new Error("Run npm run build:hybrid first");
const warmup = 30, measured = 90, frames = warmup + measured + 1;
const runs: object[] = [];
let adapter: string | undefined;

const paths = process.argv.includes("--paths");
const effects = paths ? ["shadows", "ao", "visibility", "indirect", "reflection", "single", "double"] : ["hybrid"];
const cases = ["circuit", "gallery", "kaleido", "orrery"].flatMap(scene =>
  ["hybrid", "half-rays"].flatMap(mode => effects.map(effect => ({ scene, mode, effect }))));
for (let trial = 0; trial < (paths ? 2 : 1); trial++) {
  for (const { scene, mode, effect } of trial ? [...cases].reverse() : cases) {
    const flags = effect === "single" || effect === "double" ? ["--bounces", effect === "double" ? "2" : "1"]
      : effect === "hybrid" ? [] : ["--mode", effect, "--bounces", "1"];
    const result = spawnSync(exe, ["--gpu-profile", "--scene", scene, "--size", "1920x1080",
      "--frames", String(frames), "--duration", String(frames/60), "--fps", "1000",
      "--at", scene === "kaleido" ? "4.2" : "0", "--timeout", "120",
      ...flags, "--live", "--upscaler", "off", "--ray-scale", mode === "half-rays" ? "0.5" : "1"],
    { cwd: root, windowsHide: true, encoding: "utf8", timeout: 150000, maxBuffer: 32<<20 });
    if (result.error) throw result.error;
    const log = result.stdout + result.stderr;
    assert.equal(result.status, 0, log.slice(-2000));
    assert.doesNotMatch(log, /uncaptured|validation error|device lost|\[error\]/i);
    const gpu = log.match(/\[hybrid\] (.+), hardware ray queries: true/);
    assert.ok(gpu, "requires hardware ray queries");
    adapter ??= gpu[1];
    assert.equal(adapter, gpu[1]);
    if (paths) {
      const views = Array.from(log.matchAll(/\[log\] hybrid (\{[^\n]+\})/g));
      const last = JSON.parse(views.at(-1)![1]);
      assert.ok(last.active && last.denoiser === "temporal");
      assert.equal(last.bounce, !["shadows", "ao", "visibility"].includes(effect));
      assert.equal(last.rayWidth, mode === "half-rays" ? 960 : 1920);
    }
    const samples: Sample[] = log.split("\n").filter(s => s.startsWith("[gpu-profile] "))
      .map(line => JSON.parse(line.slice(14)));
    assert.equal(samples.length, frames, "missing device samples");
    const raw = samples.slice(warmup,-1).map(({ frame, ns, passes }, i) => {
      assert.equal(frame, warmup + i);
      assert.ok(ns && ns > 0);
      const pass = (...names: string[]) => {
        const hits = passes.filter(p => names.some(name => p.kind === name || p.labels.includes(name)));
        assert.ok(hits.length && hits.every(p => p.ns && p.ns > 0), "missing timestamp for " + names.join("/"));
        return hits.reduce((sum, p) => sum + p.ns!, 0) / 1e6;
      };
      assert.ok(!passes.some(p => p.kind === "blas+tlas"), "unexpected geometry rebuild");
      const dynamic = passes.some(p => p.kind === "tlas");
      if (scene === "gallery") assert.ok(!dynamic, "the gallery only animates the view and lights");
      return { queue: ns / 1e6, tlas: dynamic ? pass("tlas") : 0, trace: pass(...rayPasses.map(name => "ThreeRT " + name)),
        resolve: pass("ThreeRT resolve"), temporal: pass("ThreeRT reproject") };
    });
    const keys = Object.keys(raw[0]) as (keyof typeof raw[number])[];
    const quantiles = Object.fromEntries(keys.map(key => {
      const ms = raw.map(f=>f[key]).sort((a,b)=>a-b);
      return [key, { p50: ms[Math.ceil(ms.length/2)-1], p95: ms[Math.ceil(ms.length*0.95)-1] }];
    }));
    console.log(scene, mode, effect, trial + 1, JSON.stringify(quantiles));
    runs.push({ scene, mode, ...(paths ? { effect, trial } : {}), quantiles, raw });
  }
}
writeFileSync(join(out, paths ? "ray-paths.json" : "gpu-profile.json"), JSON.stringify({ adapter, size: "1920x1080", warmup, measured, unit: "ms", runs }, null, 2));
