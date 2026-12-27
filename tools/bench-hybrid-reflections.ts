// Identical cameras and samples for all paths. Counts, device timestamps and
// serialized frame times use separate processes so the probes cannot overlap.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReflectionCounters, ReflectionMode } from "@threert/three/hybrid";
import { rayPasses } from "./ray-passes.ts";

const root = join(import.meta.dirname, "..");
const dir = join(root, "out/hybrid");
const exe = join(dir, "threert-hybrid" + (process.platform === "win32" ? ".exe" : ""));
const modes: ReflectionMode[] = ["hardware","screen-first","hit-reuse"];
const scenes = ["circuit","gallery","kaleido","orrery"];
const size = "1920x1080", warmup = 30, measured = 90, frames = warmup + measured + 1;
const orders = [[0,1,2],[2,1,0],[1,2,0],[0,2,1],[2,0,1],[1,0,2]];
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const builds = () => [exe,join(dir,"runtime.js"),join(dir,"sample.js")].map(hash);
const sha256 = builds();
let adapter = "";

type Query = "counts" | "frame" | "gpu";
interface Profile { frame: number; ns: number; passes: { labels: string[]; ns: number }[] }
interface Timing {
  scene: string; mode: ReflectionMode; trial: number; probe: "frame" | "gpu";
  samples: number[]; trace?: number[]; reduce?: number[]; denoise?: number[];
}

function run(scene: string, mode: ReflectionMode, probe: Query) {
  const flag = { counts: "--reflection-counters", frame: "--bench", gpu: "--gpu-profile" }[probe];
  const args = ["--scene", scene, "--reflection-mode", mode, "--size", size, "--live", "--ray-scale", "0.5", "--upscaler", "off", "--bounces", "1",
    "--frames", String(frames), "--at", scene === "kaleido" ? "4.2" : "0", "--duration", String(frames/60),
    "--fps", "1000", "--timeout", "120", flag];
  const r = spawnSync(exe, args, { cwd: root, encoding: "utf8", timeout: 150_000, maxBuffer: 32 << 20, windowsHide: true });
  if (r.error) throw r.error;
  const log = r.stdout + r.stderr;
  assert.equal(r.status, 0, log.slice(-2400));
  assert.doesNotMatch(log, /uncaptured|device lost|validation error|\[error\]/i);
  const gpu = log.match(/\[hybrid\] (.+), hardware ray queries: true/);
  assert.ok(gpu, "Native ray queries required");
  if (!adapter) adapter = gpu[1];
  assert.equal(gpu[1], adapter);
  const stats = [...log.matchAll(/\[log\] hybrid (\{.*\})/g)].map(m => JSON.parse(m[1]));
  assert.equal(stats[0].reflectionHistory, false);
  const last = stats.at(-1);
  assert.ok(last.active && last.bounce && last.denoiser === "temporal" && last.upscaler === "off");
  assert.deepEqual([last.renderWidth,last.renderHeight,last.rayWidth,last.rayHeight], [1920,1080,960,540]);
  assert.equal(last.reflectionMode, mode);
  assert.equal(last.reflectionHistory, mode !== "hardware");
  assert.equal(log.includes("[log] reflection-counters "), probe === "counts");
  assert.equal(log.includes("[gpu-profile] "), probe === "gpu");
  return log;
}

const counters: { scene: string; mode: ReflectionMode; samples: ReflectionCounters[] }[] = [];
const timings: Timing[] = [];
const measuredOnly = <T>(data: T[]) => {
  assert.equal(data.length, frames);
  return data.slice(warmup,-1);
};
function distribution(values: number[]) {
  const s = values.slice().sort((a,b) => a-b);
  assert.ok(s.length && s.every(x => Number.isFinite(x) && x >= 0));
  const q = (p: number) => s[Math.ceil(s.length*p)-1];
  return { p50: q(0.5), p95: q(0.95), mean: s.reduce((sum,x) => sum+x,0) / s.length };
}

for (const scene of scenes) {
  let reference: ReflectionCounters[] | undefined;
  for (const mode of modes) {
    const log = run(scene,mode,"counts");
    const all: ReflectionCounters[] = [...log.matchAll(/\[log\] reflection-counters (\{.*\})/g)].map(m => JSON.parse(m[1]));
    assert.equal(all[0].screenHits + all[0].reusedHits, 0);
    const samples = measuredOnly(all);
    reference ??= samples;
    for (const [i, c] of samples.entries()) {
      const original = reference[i];
      assert.ok(c.rays > 0 && c.hardwareHits <= c.hardwareQueries && c.shadedHits >= 0);
      assert.equal(c.rays, original.rays, "primary ray budgets differ");
      assert.equal(c.hardwareQueries, c.rays - c.screenHits);
      assert.equal(c.shadedHits, c.hardwareHits - c.reusedHits);
      if (mode !== "screen-first") {
        assert.equal(c.screenHits, 0);
        assert.equal(c.hardwareHits, original.hardwareHits, "hardware intersection count changed");
      }
      if (mode !== "hit-reuse") assert.equal(c.reusedHits, 0);
    }
    counters.push({ scene, mode, samples });
    console.log("counts", scene, mode, JSON.stringify(samples.at(-1)));
  }
}

// Every method appears twice in each position and both directions of each
// ordering are represented. Keep three runs of the same scene adjacent.
for (const [trial, order] of orders.entries()) {
  for (const scene of trial % 2 ? [...scenes].reverse() : scenes) {
    for (const probe of ["frame","gpu"] as const) for (const k of order) {
      const mode = modes[k];
      const log = run(scene,mode,probe);
      let record: Timing;
      if (probe === "frame") {
        const us: number[] = JSON.parse(log.match(/\[frame-us\] (\[.*\])/ )![1]);
        record = { scene, mode, trial, probe, samples: measuredOnly(us).map(n=>n/1000) };
      } else {
        const profiles: Profile[] = log.split("\n").filter(line=>line.startsWith("[gpu-profile] "))
          .map(line => JSON.parse(line.slice(14)));
        const gpu = measuredOnly(profiles);
        const pass = (...labels: string[]) => gpu.map(f => {
          // A driver may merge adjacent passes, so count a region once.
          const slices = f.passes.filter(p=>labels.some(label=>p.labels.includes(label)));
          assert.ok(slices.length && slices.every(p=>p.ns > 0), "Missing GPU timestamp for " + labels.join("/"));
          return slices.reduce((sum,p)=>sum+p.ns,0) / 1e6;
        });
        const samples = gpu.map((f, i) => {
          assert.equal(f.frame,warmup + i);
          assert.ok(f.ns > 0);
          return f.ns / 1e6;
        });
        record = { scene, mode, trial, probe, samples, trace: pass(...rayPasses.map(name => "ThreeRT " + name)),
          denoise: gpu.some(f => f.passes.some(p => p.labels.includes("ThreeRT reflection denoise")))
            ? pass("ThreeRT reflection denoise") : undefined,
          reduce: mode === "screen-first" ? pass("ThreeRT reflection depth") : undefined };
      }
      timings.push(record);
      console.log(trial+1, probe, scene, mode, distribution(record.samples).p50.toFixed(3));
    }
  }
}

const results = counters.map(({ scene, mode, samples }) => {
  const matching = timings.filter(r => r.scene === scene && r.mode === mode);
  const frame = matching.filter(r => r.probe === "frame"), gpu = matching.filter(r => r.probe === "gpu");
  assert.equal(frame.length, orders.length);
  assert.equal(gpu.length, orders.length);
  const total = (field: keyof ReflectionCounters) => samples.reduce((sum, s) => sum + s[field], 0);
  const counts = Object.fromEntries(Object.keys(samples[0]).map(k => [k,total(k as keyof ReflectionCounters)])) as unknown as ReflectionCounters;
  const deltas = (records: Timing[]) => records.map(r => {
    const control = timings.find(t => t.mode === "hardware" && t.probe === r.probe && t.trial === r.trial && t.scene === scene)!;
    return distribution(r.samples).p50 - distribution(control.samples).p50;
  });
  return { scene, mode, counts, frame: distribution(frame.flatMap(r=>r.samples)), gpu: distribution(gpu.flatMap(r=>r.samples)),
    reflectionDenoise: gpu.every(r => r.denoise) ? distribution(gpu.flatMap(r=>r.denoise!)) : null,
    trace: distribution(gpu.flatMap(r=>r.trace!)), reduce: mode === "screen-first" ? distribution(gpu.flatMap(r=>r.reduce!)) : null,
    pairedGpuDeltas: deltas(gpu), pairedFrameDeltas: deltas(frame) };
});
assert.deepEqual(builds(), sha256, "Renderer changed during the benchmark");
const metadata = { adapter, sha256, size, warmup, measured, trials: orders.length, unit: "ms", modes, scenes,
  raySize: "960x540", reflectionSamples: 4, bounces: 1, fps: 60, orders };
writeFileSync(join(dir,"reflection-timings.json"), JSON.stringify({ ...metadata, results },null,2));
writeFileSync(join(dir,"reflection-raw.json"), JSON.stringify({ ...metadata, counters, timings }));
console.table(results.map(r=>({ scene:r.scene, mode:r.mode, gpu:r.gpu.p50, frame:r.frame.p50,
  frame95:r.frame.p95, trace:r.trace.p50, screen:r.counts.screenHits/r.counts.rays, reuse:r.counts.reusedHits/r.counts.hardwareHits })));
