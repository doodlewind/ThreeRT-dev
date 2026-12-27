// Keep GPU timestamps, counter readbacks and serialized wall time in
// separate processes. Exclude initialization and the final logging frame.
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReflectionCounters, SamplingCounters } from "@threert/three/hybrid";
import { builds, dir, frames, modes, run, scenes, settings } from "./hybrid-sampling.ts";
import { rayPasses } from "./ray-passes.ts";

const sha256 = builds();
const measured = <T>(data: T[]) => {
  assert.equal(data.length,frames);
  return data.slice(settings.warmup,-1);
};
function distribution(values: number[]) {
  const sorted = values.slice().sort((a,b) => a-b);
  assert.ok(sorted.length && sorted.every(x => x > 0 && Number.isFinite(x)));
  const q = (p: number) => sorted[Math.ceil(sorted.length*p)-1];
  return { p50:q(0.5), p95:q(0.95), mean:sorted.reduce((a,b)=>a+b,0)/sorted.length };
}
let adapter = "";
function collect(scene: string, mode: string, probe: "counts" | "gpu" | "frame") {
  const result = run(scene,mode,probe);
  if (!adapter) adapter = result.adapter;
  assert.equal(result.adapter,adapter);
  return result;
}

interface Profile { frame: number; ns: number; passes: { labels:string[]; ns:number }[] }
type Counts = SamplingCounters & ReflectionCounters;
const counters: { scene:string; mode:string; samples:Counts[] }[] = [];
const timings: { scene:string; mode:string; trial:number; probe:"frame"|"gpu"; samples:number[];
  trace?:number[]; resolve?:number[]; temporal?:number[] }[] = [];

for (const scene of scenes) {
  let control: Counts[] | undefined;
  for (const mode of modes) {
    const {log} = collect(scene,mode,"counts");
    const rays: ReflectionCounters[] = [...log.matchAll(/\[log\] reflection-counters (\{.*\})/g)].map(m=>JSON.parse(m[1]));
    const budget: SamplingCounters[] = [...log.matchAll(/\[log\] sampling-counters (\{.*\})/g)].map(m=>JSON.parse(m[1]));
    assert.equal(rays.length, frames);
    const samples = measured(budget.map((b,i) => ({...b,...rays[i]})));
    control ??= samples;
    for (const [i,b] of samples.entries()) {
      const base = control[i];
      assert.equal(b.receivers,base.receivers);
      assert.equal(b.shadowLimit,base.shadowLimit);
      assert.equal(b.aoLimit,b.receivers * 8);
      assert.equal(b.diffuseLimit,b.receivers * 3);
      assert.equal(b.reflectionLimit,b.receivers * Number(mode.split("-")[1]));
      assert.ok(b.receivers > 0 && b.hardwareQueries === b.rays && b.rays <= b.reflectionSamples);
      for (const [actual,limit] of [[b.shadowRays,b.shadowLimit], [b.aoRays,b.aoLimit],
            [b.diffuseRays,b.diffuseLimit], [b.reflectionSamples,b.reflectionLimit]]) {
        assert.ok(actual <= limit);
        if (mode !== "adaptive-4") assert.equal(actual,limit);
      }
    }
    counters.push({scene,mode,samples});
    console.log("counts",scene,mode);
  }
}

// Cycle through each position once. Reverse scene order between rounds.
const orders = modes.map((_,i)=>modes.map((_,k)=>modes[(i+k)%modes.length]));
for (const [trial,order] of orders.entries()) {
  for (const scene of trial % 2 ? [...scenes].reverse() : scenes) {
    for (const probe of ["gpu","frame"] as const) for (const mode of probe === "gpu" ? order : [...order].reverse()) {
      const {log} = collect(scene,mode,probe);
      if (probe === "frame") {
        const us: number[] = JSON.parse(log.match(/\[frame-us\] (\[.*\])/ )![1]);
        timings.push({scene,mode,trial,probe,samples:measured(us).map(v=>v/1000)});
      } else {
        const data: Profile[] = log.split("\n").filter(l=>l.startsWith("[gpu-profile] ")).map(l=>JSON.parse(l.slice(14)));
        const gpu = measured(data);
        const pass = (...labels:string[]) => gpu.map(f => {
          // Some drivers merge adjacent compute passes. Count their region
          // once even if it contains both reprojection and accumulation.
          const regions = f.passes.filter(p=>labels.some(label=>p.labels.includes("ThreeRT " + label)));
          assert.ok(regions.length && regions.every(p=>p.ns>0), "Missing timestamp for " + labels.join("/"));
          return regions.reduce((sum,p)=>sum+p.ns,0)/1e6;
        });
        const samples = gpu.map((f,i) => {
          assert.equal(f.frame,settings.warmup+i);
          return f.ns/1e6;
        });
        timings.push({scene,mode,trial,probe,samples,trace:pass(...rayPasses),resolve:pass("resolve"),
          temporal:pass("reproject","shadow history","diffuse history","reflection history","reflection denoise")});
      }
      console.log(trial+1,scene,mode,probe,distribution(timings.at(-1)!.samples).p50.toFixed(3));
    }
  }
}

const results = counters.map(({scene, mode, samples}) => {
  const counts = {} as Counts;
  for (const key of Object.keys(samples[0]) as (keyof Counts)[]) counts[key] = samples.reduce((a,s)=>a+s[key],0);
  const matching = timings.filter(t=>t.scene === scene && t.mode === mode);
  const gpu = matching.filter(t=>t.probe === "gpu"), frame = matching.filter(t=>t.probe === "frame");
  assert.equal(gpu.length,orders.length);
  assert.equal(frame.length,orders.length);
  const delta = (runs: typeof timings) => runs.map(r => {
    const control = timings.find(t=>t.scene===scene && t.probe===r.probe && t.trial===r.trial && t.mode==="sobol-4")!;
    return distribution(r.samples).p50 - distribution(control.samples).p50;
  });
  return { scene, mode, counts, gpu:distribution(gpu.flatMap(t=>t.samples)), frame:distribution(frame.flatMap(t=>t.samples)),
    trace:distribution(gpu.flatMap(t=>t.trace!)), resolve:distribution(gpu.flatMap(t=>t.resolve!)),
    temporal:distribution(gpu.flatMap(t=>t.temporal!)), deltaGpu:delta(gpu), deltaFrame:delta(frame) };
});
assert.deepEqual(builds(), sha256, "Build changed during measurement");
const out = join(dir,"sampling-timings.json");
writeFileSync(out,JSON.stringify({ ...settings, sha256, adapter, modes, scenes, orders, results, counters, timings }));
console.table(results.map(r=>({scene:r.scene, mode:r.mode, gpu:r.gpu.p50, trace:r.trace.p50, frame:r.frame.p50})));
console.log(out);
