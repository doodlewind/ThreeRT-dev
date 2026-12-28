// Profile a continuous animation separately from GPU timestamp readback.
// Report both the native argument ingest and the enclosing JS-side calls.
// The latter include the timer, VM dispatch, validation and native return.
// --sampling holds the reflection path fixed. It also works with --instances
// and with an application that supports temporal lighting accumulation.
import { strict as assert } from "node:assert";
import { summarizeHostPhases } from "./three/cpu-phases.ts";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

function option(name: string) {
  const i = process.argv.indexOf(name);
  if (i < 0) return;
  const value = process.argv[i + 1];
  if (!value || value.startsWith("--")) throw new Error(name + " needs a value");
  return value;
}
const root = join(import.meta.dirname, "..");
const app = option("--app");
const grid = process.argv.includes("--instances");
const skin = process.argv.includes("--skin");
const reflections = process.argv.includes("--reflections");
const sampling = process.argv.includes("--sampling");
if (skin && (grid || app || sampling || reflections)) throw new Error("--skin uses a fixed four-bone animation and one reflection sample");
if (sampling && reflections) throw new Error("Choose either --sampling or --reflections");
if (reflections && (grid || app)) throw new Error("--reflections compares the four built-in scenes");
const batches = Number(option("--batches") ?? 1);
const spread = process.argv.includes("--spread");
const deform = process.argv.includes("--deform");
const compareRaster = process.argv.includes("--compare-raster");
if (!grid && (option("--batches") || spread || deform || compareRaster)) {
  throw new Error("--batches, --spread, --deform and --compare-raster require --instances");
}
if (!Number.isSafeInteger(batches) || batches < 1 || 1024 % batches) throw new Error("--batches must divide 1024");
if (app && grid) throw new Error("--instances is a separate workload. Omit --app");
const out = resolve(app ?? option("--out") ?? join(root, "out/hybrid"));
const exe = join(out, "threert-hybrid" + (process.platform === "win32" ? ".exe" : ""));
if (!existsSync(exe)) throw new Error("Build the hybrid host or pass --app <build directory>");
const size = option("--size") ?? "1920x1080";
const warmup = Number(option("--warmup") ?? 60);
const measured = Number(option("--frames") ?? 120);
assert.ok(Number.isSafeInteger(measured) && measured > 0);
assert.ok(Number.isSafeInteger(warmup) && warmup >= 0);
const frames = warmup + measured + 1;
const scenes = skin ? ["skin"] : app ? ["entry"] : grid ? [] : ["circuit", "gallery", "kaleido", "orrery"];
const modes = skin ? ["pose"] : sampling ? [...(compareRaster ? ["raster"] : []),"sobol","adaptive"] : reflections ? ["hardware", "screen-first", "hit-reuse"] : app ? ["raster", "application"] : !grid ? ["raster", "live", "half-rays"] :
  compareRaster ? ["raster", "half-rays"] : ["half-rays"];
const layout = (batches === 1 ? "" : "-b" + batches) + (spread ? "-spread" : "") + (deform ? "-deform" : "");
const gridUpdates = new Map<string, { moving: number; touched: number }>();
if (skin) {
  const { build } = await import("esbuild");
  await build({
    entryPoints:[join(root,"webgpu/sample/skin-motion-test.ts")], outfile:join(out,"skin.js"),
    bundle:true,format:"iife",target:"es2022",define:{__THREERT_BENCH_FRAMES__:String(frames)},
  });
}
if (grid) {
  const { bundleHybridEntry } = await import("./hybrid-entry.ts");
  const source = await bundleHybridEntry(join(root, "webgpu/tests/entries/instances.ts"), { defaults: { quality: "medium", upscaler: "off" } });
  for (const width of [32, 128]) for (const moving of [0, 64, width * width]) {
    const name = "grid-" + width * width + "-" + moving + layout;
    scenes.push(name);
    const touched = spread ? Math.min(moving, batches) : Math.ceil(moving * batches / (width * width));
    gridUpdates.set(name, { moving, touched });
    writeFileSync(join(out, name + ".js"), "globalThis.instanceGrid=" + JSON.stringify([width, moving, batches, spread, deform]) + ";\n" + source);
  }
}

interface Point {
  draws: number;
  frame: number; frameNs: number; callbackNs: number; turnNs: number;
  rayBytes: number; raySectionBytes?: number; rayBatchBytes?: number; rayRetainedUpdates?: number;
  writeBytes: number; commandBytes: number; submitBytes: number; uploadBytes: number;
  bundleBytes?: number; bundleWorkNs?: number;
  rayReadNs: number; writeReadNs: number; commandReadNs: number; submitReadNs: number;
  stageNs: number; submitWorkNs: number; rayWorkNs: number; rayStagingNs: number;
  asyncSubmits?: number; asyncCallbacks?: number; replayNs?: number; replayWaitNs?: number; replayStageNs?: number; replayQueueNs?: number;
  js: { calls: number; bulkCalls: number; textureCalls: number; nativeMs: number; bulkMs: number;
    sceneMs: number; nestedMs: number; rayCallMs: number; views: number;
    nodeBuilds?: Record<string, { count: number; ms: number; peakMs: number; object?: string; material?: string; materialId?: number }>;
    phases?: Record<string, number>; draws?: number; lists?: number };
}

function metrics(s: Point) {
  const frame = s.frameNs / 1e6;
  // The native work intervals start after acquiring the typed arrays.
  // Deferred work on the page is included. Concurrent replay belongs to
  // the worker and must never be subtracted from a JS call or added to turn.
  const bulk = s.js.bulkMs - (s.rayWorkNs + s.submitWorkNs) / 1e6;
  const read = (s.rayReadNs + s.commandReadNs + s.writeReadNs + s.submitReadNs) / 1e6;
  const scene = s.js.sceneMs - s.js.nestedMs;
  const callback = s.callbackNs / 1e6, turn = s.turnNs / 1e6;
  return {
    frame, turn, callback, wait: frame - turn, end: turn - callback,
    scene, native: s.js.nativeMs, otherCallback: callback - s.js.nativeMs - scene,
    read, bulk, readPct: read * 100 / frame, bulkPct: bulk * 100 / frame, bulkPctTurn: bulk * 100 / turn,
    scenePct: scene * 100 / frame, rayRead: s.rayReadNs / 1e6, rayTransfer: s.js.rayCallMs - s.rayWorkNs / 1e6,
    rayWork: (s.rayWorkNs - s.rayStagingNs) / 1e6, stage: s.stageNs / 1e6,
    asyncCallbacks: s.asyncCallbacks ?? 0,
    asyncSubmits: s.asyncSubmits ?? 0, replay: (s.replayNs ?? 0) / 1e6, replayWait: (s.replayWaitNs ?? 0) / 1e6,
    replayStage: (s.replayStageNs ?? 0) / 1e6, replayQueue: (s.replayQueueNs ?? 0) / 1e6,
    submitWork: s.submitWorkNs / 1e6, drawItems: s.js.draws ?? 0, renderLists: s.js.lists ?? 0,
    writeRead: s.writeReadNs / 1e6, commandRead: (s.commandReadNs + s.submitReadNs) / 1e6,
    bytes: s.rayBytes + s.commandBytes + s.writeBytes + s.submitBytes,
    bundleBytes: s.bundleBytes ?? 0, bundleWork: (s.bundleWorkNs ?? 0) / 1e6,
    rayBytes: s.rayBytes, raySectionBytes: s.raySectionBytes ?? 0,
    rayBatchBytes: s.rayBatchBytes ?? 0, rayRetainedUpdates: s.rayRetainedUpdates ?? 0,
    writeBytes: s.writeBytes, commandBytes: s.commandBytes + s.submitBytes,
    uploadBytes: s.uploadBytes, calls: s.js.calls, bulkCalls: s.js.bulkCalls, textureCalls: s.js.textureCalls,
  };
}
function quantiles(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  assert.ok(sorted.length && sorted.every(Number.isFinite));
  const at = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
  return { p50: at(.5), p95: at(.95) };
}

const cases = scenes.flatMap(scene => modes.flatMap(mode => [false, true].map(profile => ({scene, mode, profile}))));
const runs: { scene: string; mode: string; trial: number; profile: boolean; firstUs: number; firstBuilds?: Point["js"]["nodeBuilds"]; controlUs: number[]; points: Point[] }[] = [];
let adapter = "";
for (const trial of [0, 1]) {
  for (const {scene, mode, profile} of trial ? [...cases].reverse() : cases) {
    const args = [profile ? "--cpu-profile" : "--bench", "--size", size, "--timeout", "180",
      "--fps", "1000", "--frames", String(frames), "--duration", String(frames / 60),
      "--mode", mode === "raster" ? "raster" : "hybrid"];
    if (!app) args.push("--live", "--upscaler", "off", "--ray-scale", mode === "half-rays" || sampling || reflections ? "0.5" : "1");
    if (grid || skin) args.push("--script", join(out, scene + ".js"));
    else if (!app) args.push("--scene", scene, "--at", scene === "kaleido" ? "4.2" : "0");
    if (sampling && mode !== "raster") {
      if (!app) args.push("--bounces", "1");
      args.push("--ray-sampling", mode);
    } else if (reflections) args.push("--bounces", "1", "--reflection-mode", mode);
    const result = spawnSync(exe, args, {cwd: root, windowsHide: true, encoding: "utf8",
      timeout: 195000, maxBuffer: 64 << 20});
    if (result.error) throw result.error;
    const log = result.stdout + result.stderr;
    assert.equal(result.status, 0, log.slice(-1800));
    assert.doesNotMatch(log, /uncaptured|validation error|device lost|\[error\]/i);
    const device = log.match(/\[hybrid\] (.+), hardware ray queries: (true|false)/);
    assert.ok(device);
    adapter ||= device[1];
    assert.equal(adapter, device[1]);
    if (!app || process.argv.includes("--require-rt")) assert.equal(device[2], "true");
    if (reflections || (sampling && mode !== "raster")) {
      const views = [...log.matchAll(/\[log\] (?:entry|hybrid) (\{.*\})/g)].map(m=>JSON.parse(m[1]));
      const last = views.at(-1);
      if (sampling) {
        const active = views.filter(x=>x.active);
        assert.ok(active.length && active.every(x=>x.raySampling === mode), "Requested sampling mode is inactive");
        if (!app) assert.equal(last.reflectionMode, "hardware");
      } else assert.ok(last.active && last.reflectionMode === mode && last.reflectionHistory === (mode !== "hardware"));
      assert.doesNotMatch(log, /reflection-counters|sampling-counters/);
    }
    const ticks: number[] = JSON.parse(log.match(/\[frame-us\] (\[[^\n]+\])/)![1]);
    const samples: Point[] = Array.from(log.matchAll(/\[cpu-profile\] (\{[^\n]+\})/g), m => JSON.parse(m[1]));
    // The explicit skin script awaits initialization and async compilation
    // before the first pose. Script mode also counts those empty RAF ticks.
    const first = skin ? ticks.length - frames : 0;
    if (skin) {
      assert.ok(first >= 0 && samples.slice(0,first).every(s => !s.js.views && !s.draws));
      assert.ok(log.includes("[log] pose "+(frames-1)+" {") && log.includes('"active":true'));
    }
    const times = ticks.slice(first), points = samples.slice(first);
    assert.equal(times.length, frames, "Expected a continuously animated application");
    assert.equal(points.length, profile ? frames : 0, "Rebuild with --cpu-profile support");
    for (const [i, s] of points.entries()) {
      assert.equal(s.frame, i + first);
      assert.equal(Math.floor(s.frameNs / 1000), times[i]);
      assert.ok(s.frameNs >= s.turnNs && s.turnNs >= s.callbackNs);
      assert.ok(s.js.calls >= s.js.bulkCalls && s.js.bulkCalls > 0);
      // A transaction can mix 21-word rows, variable-length material
      // sections and one 32-bit handle per moving retained batch.
      const batchBytes = s.rayBatchBytes ?? 0;
      const retained = s.rayRetainedUpdates ?? 0;
      assert.ok(batchBytes % 4 === 0 && batchBytes / 4 <= retained);
      assert.equal(batchBytes === 0, retained === 0);
      if (s.raySectionBytes !== undefined) {
        const detail = s.raySectionBytes + batchBytes;
        assert.ok(detail <= s.rayBytes && s.raySectionBytes % 4 === 0);
        assert.equal((s.rayBytes - detail) % 84, 0);
      } else assert.equal(s.rayBytes % 4, 0);
      if (!app) assert.equal(s.js.views, mode === "raster" ? 0 : 1);
      if (grid && i > 0) {
        // A placed, deforming batch still writes one slot and one
        // candidate range (two header words and one triple).
        const { moving, touched } = gridUpdates.get(scene)!;
        const records = mode === "raster" ? 0 : deform ? touched : moving;
        const direct = !deform && mode !== "raster" && s.rayBatchBytes !== undefined;
        const sectionBytes = deform ? records * 20 : 0;
        assert.equal(batchBytes, direct ? touched * 4 : 0);
        assert.equal(retained, direct ? moving : 0);
        assert.equal(s.rayBytes, (records - retained) * 84 + sectionBytes + batchBytes);
        if (s.raySectionBytes !== undefined) assert.equal(s.raySectionBytes, sectionBytes);
      }
    }
    if (profile && mode !== "raster" && process.argv.includes("--require-rt")) {
      assert.match(log, /"active":true/);
      assert.ok(points.some(s => s.js.views > 0));
    }
    const sampled = times.slice(warmup, -1);
    // The first frame makes the shaders of the whole scene. Keep it apart.
    runs.push({scene, mode, trial, profile, firstUs:times[0], firstBuilds:points[0]?.js.nodeBuilds,
      controlUs: profile ? [] : sampled, points: points.slice(warmup, -1)});
    console.log("[cpu]", trial + 1, scene, mode, profile ? "profile" : "normal", quantiles(sampled).p50 / 1000,
      "ms, first frame", times[0]/1000, "ms");
  }
}
const results = scenes.flatMap(scene => modes.map(mode => {
  const all = runs.filter(r => r.scene === scene && r.mode === mode);
  const control = quantiles(all.flatMap(x => x.controlUs).map(us => us / 1000));
  const points = all.flatMap(r => r.points).map(metrics);
  const keys = Object.keys(points[0]) as (keyof typeof points[number])[];
  const summary = Object.fromEntries(keys.map(k => [k, quantiles(points.map(p => p[k]))]));
  if (points.some(p => p.textureCalls)) console.warn("Texture transfers are separate from the bulk buffer metric",scene,mode);
  console.log(scene, mode, "read / inclusive / scene / frame (P50 ms)", ...["read","bulk","scene","frame"].map(k => summary[k].p50.toFixed(4)));
  if (points.some(p => p.asyncSubmits)) {
    console.log("[cpu] page submit / worker replay / page wait (P50 ms)",
      ...["submitWork","replay","replayWait"].map(k => summary[k].p50.toFixed(4)));
  }
  const phases = summarizeHostPhases(all.flatMap(r => r.points));
  if (phases) {
    console.log("[cpu] Exclusive host frame (mean ms)", phases.mean.toFixed(3));
    console.table(phases.data.map(({ key, mean, pct, p50, p95 }) => ({
      phase: key, mean: +mean.toFixed(3), pct: +pct.toFixed(1), p50: +p50.toFixed(3), p95: +p95.toFixed(3),
    })));
  }
  // Build stalls are often too rare for a percentile. Retain the full
  // per-frame series in runs and print the largest view/phase totals.
  const nodeBuilds = all.flatMap(run => run.points.flatMap(s =>
    Object.entries(s.js.nodeBuilds ?? {}).map(([phase,b]) =>
      ({trial:run.trial + 1, frame:s.frame + 1, phase, ...b}))));
  const slowest = nodeBuilds.sort((a,b)=>b.ms-a.ms).slice(0,8);
  if (slowest.length) {
    console.log("[cpu] Synchronous node builds within phases (ms, 1-based trial and frame, slowest material per phase)");
    console.table(slowest.map(row => ({ ...row, ms:+row.ms.toFixed(3), peakMs:+row.peakMs.toFixed(3) })));
  }
  return { scene, mode, control, summary, phases, slowestNodeBuilds:slowest };
}));
// Only the scripted scenes and grids guarantee matched simulation inputs.
if (!app && (reflections || sampling)) {
  const control = sampling ? "sobol" : "hardware";
  for (const run of runs.filter(r=>r.profile && r.mode !== "raster" && r.mode !== control)) {
    const ref = runs.find(r=>r.profile && r.mode === control && r.scene === run.scene && r.trial === run.trial)!;
    assert.deepEqual(run.points.map(p=>p.rayBytes),ref.points.map(p=>p.rayBytes),"Changed scene record traffic");
  }
}
const name = grid ? "cpu-instances" + layout + (compareRaster ? "-vs-raster" : "") + (sampling ? "-sampling" : "") :
  skin ? "cpu-skin" : sampling ? "cpu-sampling" : reflections ? "cpu-reflections" : "cpu-profile";
writeFileSync(join(out, name + ".json"), JSON.stringify({adapter, size, warmup, measured, trials: 2,
  unit: "summary times in ms. Pct fields are percentages of individual frames. Raw ns and ms as named.",
  results, runs}));
