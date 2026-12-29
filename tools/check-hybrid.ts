// After node tools/build.ts --renderer hybrid. No golden images: compare
// draws on the same device, including one with camera-invisible casters.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { PNG } from "pngjs";
import { bundleHybridEntry } from "./hybrid-entry.ts";
import { verifyRefit, type Frame as RefitFrame } from "./refit-checks.ts";

const root = join(import.meta.dirname, "..");
const requireDLSS = process.argv.includes("--require-dlss");
const requireOIDN = process.argv.includes("--require-oidn");
const requireFSR4 = process.argv.includes("--require-fsr4");
const requireFSR = process.argv.includes("--require-fsr") || requireFSR4;
const vendor = process.argv.includes("--vendor") || requireDLSS || requireOIDN || requireFSR;

function checkFsr(stats: { upscaler: string; upscalerVersion: string | null; reconstructionFallback: string | null } | undefined) {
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
function option(name: string) {
  const i = process.argv.indexOf(name);
  if (i < 0) return;
  const value = process.argv[i + 1];
  if (!value || value.startsWith("--")) throw new Error(name + " needs a value");
  return value;
}
const application = option("--app");
const folder = application ?? option("--out");
const out = folder ? resolve(folder) : join(root, vendor ? "out/hybrid-vendor" : "out/hybrid");
const bin = join(out, "threert-hybrid" + (process.platform === "win32" ? ".exe" : ""));
if (!existsSync(bin)) throw new Error("Run node tools/build.ts --renderer hybrid first");
// Inspect an arbitrary packaged game without loading a demo, modifying
// its source or assuming a particular scene, material, or simulation clock.
if (application) {
  const frames = Number(option("--frames") ?? 1);
  assert.ok(Number.isSafeInteger(frames) && frames > 0, "Expected --frames N with N > 0");
  const size = option("--size") ?? "1280x720";
  assert.match(size, /^[1-9]\d*x[1-9]\d*(?:@[\d.]+)?$/);
  const dest = resolve(option("--out") ?? join(out, "validation"));
  mkdirSync(dest, { recursive: true });
  const inspect = (name: string, hw: boolean, ...mode: string[]) => {
    const shot = join(dest, name + ".png");
    const log = run(["--frames", String(frames), "--shot", shot, ...mode], hw);
    const image = PNG.sync.read(readFileSync(shot));
    const calls = statsFrom(log);
    const traced = calls.filter(s => s.active).length > 0;
    if (!hw || mode.includes("raster")) assert.ok(!traced, "Unexpected tracing in " + name);
    return { width: image.width, height: image.height, traced, calls };
  };
  const automatic = inspect("automatic", true);
  const raster = inspect("raster", true, "--mode", "raster");
  const fallback = inspect("fallback", false);
  const window = process.argv.includes("--window");
  if (window) {
    const log = run(["--window-bench", "--frames", String(frames)], true);
    assert.equal(JSON.parse(log.match(/\[present-us\] (\[[^\n]+\])/)![1]).length, frames);
  }
  const report = join(dest, "report.json");
  writeFileSync(report, JSON.stringify({ size, frames, window, automatic, raster, fallback }, null, 2));
  console.log("[hybrid] Application report " + report);
  if (!automatic.traced) console.warn("[hybrid] No traced view observed. Check rasterReason and the chosen main view.");
  if (process.argv.includes("--require-rt")) assert.ok(automatic.traced, "Expected an active traced view");
  if (requireFSR) checkFsr(automatic.calls.findLast(s => s.active));
  if (requireDLSS) assert.ok(automatic.calls.some(s => ["dlss", "dlss-rr"].includes(s.upscaler)));
  if (requireOIDN) assert.ok(automatic.calls.some(s => s.denoiser === "oidn"));
  process.exit(0);
}
for (const [flag, ...value] of [["--ray-sampling"],["--ray-sampling","random"],
                                    ["--quality","balanced"],["--quality","invalid"],["--ray-scale","0.75"],
                                    ["--shadow-ray-scale","0"],["--diffuse-ray-scale","0.75"],["--reflection-ray-scale"],["--reflection-samples"],
                                    ["--transparent-layers","0"],["--transparent-layers","17"],["--transmission-crossings","2.5"],["--bounces","5"],
                                    ["--reflection-samples","-1"],["--reflection-samples","1.5"],["--reflection-samples","65"]]) {
  const invalid = spawnSync(bin,["--frames","1",flag,...value],{cwd:root,encoding:"utf8",timeout:10_000,windowsHide:true});
  assert.equal(invalid.status,1);
  assert.ok(invalid.stderr.includes("expected " + flag), invalid.stderr);
}
const script = join(out, "test.js");
const file = (name: string) => join(out, "test", name + ".png");
const names = ["first", "converged", "reference", "panned", "displaced", "reset", "resizedHistory", "raster", "hybrid", "unchanged", "disabled", "scissor", "shadows", "ao", "rotated",
  "edited", "ground", "skinned", "stillSkin", "bent", "morphed", "outside", "moved", "transparent", "resized", "disposed", "fallbackReference", "fallback"];
const bounceNames = ["mapped", "offset", "nodeMirror", "dimmed", "transmitted", "diffuse", "bare", "invisible",
  "mirror", "reordered", "environment", "envReflection", "restored", "retinted", "reused", "balanced", "balancedMoved", "balancedEdited"];
mkdirSync(join(out, "test"), { recursive: true });
for (const name of [...names, ...bounceNames, "circuit", "repeat", "single", "double", "gallery", "auto", "original", "autoOff", "autoFallback"]) if (existsSync(file(name))) unlinkSync(file(name));
await build({
  entryPoints: [join(root, "webgpu/sample/hybrid-test.ts")],
  define: { __THREERT_SHOT_DIR__: JSON.stringify(join(out, "test")) },
  format: "iife", target: "es2022", bundle: true, outfile: script,
});

function run(extra: string[], hw: boolean, env: NodeJS.ProcessEnv = {}) {
  const res = spawnSync(bin, ["--test-job", "--size", application ? option("--size") ?? "1280x720" : "641x401", "--timeout", "100", ...extra], {
    cwd: root, encoding: "utf8", timeout: 120_000, windowsHide: true, env: { ...process.env, ...env, THREERT_HWRT: hw ? "1" : "0" },
  });
  const log = res.stdout + res.stderr;
  if (res.error) throw res.error;
  assert.equal(res.status, 0, log);
  assert.doesNotMatch(log, /\[error\]|uncaptured|validation error|device lost/i);
  console.log(log.split("\n")[0]);
  return log;
}

function statsFrom(log: string) {
  return [...log.matchAll(/\[log\] (?:entry|hybrid) (\{[^\n]+\})/g)].map(m => JSON.parse(m[1]));
}

function readings(log: string) {
  const values = statsFrom(log);
  assert.ok(values.length, "No render statistics in " + log);
  return values;
}

function compare(a: string, b: string, same = false) {
  const x = PNG.sync.read(readFileSync(file(a)));
  const y = PNG.sync.read(readFileSync(file(b)));
  assert.equal(x.width, y.width);
  assert.equal(x.height, y.height);
  let changed = 0;
  for (let i = 0; i < x.data.length; i += 4) {
    const delta = Math.max(...[0, 1, 2].map(c => Math.abs(x.data[i + c] - y.data[i + c])));
    if (delta > 2) changed++;
  }
  if (same) assert.ok(x.data.equals(y.data), a + " differs from " + b);
  else assert.ok(changed > 500, a + " has no meaningful difference from " + b);
  console.log(`[hybrid] ${a} / ${b}: ${changed} pixels differ by >2 levels`);
}

// The normal WebGPURenderer entry can be packaged without editing the loop.
// Disabled and unavailable must both match the independently bundled entry.
const entry = join(root, "webgpu/sample/scene.ts");
const original = join(out, "test/original.js");
const adapted = join(out, "test/auto.js");
await build({ entryPoints: [entry], format: "iife", target: "es2022", bundle: true, outfile: original });
writeFileSync(adapted, await bundleHybridEntry(entry));
run(["--script", original, "--shot", file("original")], false);
run(["--script", adapted, "--frames", "4", "--shot", file("autoFallback")], false);
run(["--script", adapted, "--frames", "4", "--mode", "raster", "--shot", file("autoOff")], true);
compare("original", "autoFallback", true);
compare("original", "autoOff", true);
// Exercise an explicit HybridRenderer and a standard WebGPURenderer entry
// without the demonstration scenes. Check frame boundaries and fallback.
const [still, canvas] = await Promise.all(["still", "canvas"].map(async name => {
  const output = join(out, "test", name + ".js");
  const source = join(root, "webgpu/tests/entries", name + ".ts");
  writeFileSync(output, await bundleHybridEntry(source));
  return output;
}));
const one = run(["--script", still, "--shot", file("still")], true);
assert.match(one, /frames=1 elapsed=/);
assert.match(one, one.includes("hardware ray queries: true") ? /hybrid entry true/ : /hybrid entry false/);
const image = PNG.sync.read(readFileSync(file("still")));
assert.equal(image.width, 641);
assert.equal(image.height, 401);
assert.ok(image.data[4 * (200 * image.width + 320)] > image.data[0] + 40, "blank on-demand image");
const multi = ["--script", canvas, "--frames", "4"];
// Offscreen throughput counts draws even outside animation callbacks.
// It must not silently replace window or per-frame latency measurements.
const clearEntry = join(root, "webgpu/tests/present-clear.js");
for (const [entry, count] of [[still, 1], [canvas, 4], [clearEntry, 8]] as const) {
  const log = run(["--offscreen-bench", "--script", entry, "--frames", String(count)], true);
  assert.match(log, /\[offscreen\] in_flight=2 drain_us=\d+/);
  const intervals = JSON.parse(log.match(/\[offscreen-us\] (\[[^\n]+\])/)![1]);
  assert.equal(intervals.length, count);
  assert.doesNotMatch(log, /\[(?:present|frame)-us\]/);
}
const sequence = join(out, "test", "sequence");
mkdirSync(sequence, { recursive: true });
for (let i = 0; i <= 4; i++) {
  const path = join(sequence, String(i).padStart(5, "0") + ".png");
  if (existsSync(path)) unlinkSync(path);
}
const multiple = run([...multi, "--shot", file("canvas"), "--sequence", sequence], true);
assert.deepEqual([...multiple.matchAll(/canvas frame (\d+)/g)].map(m => +m[1]), [1,2,3,4]);
assert.match(multiple, /frames=4 elapsed=/);
for (let i = 0; i < 4; i++) assert.ok(existsSync(join(sequence, String(i).padStart(5, "0") + ".png")));
assert.ok(!existsSync(join(sequence, "00004.png")));
assert.deepEqual(readFileSync(join(sequence, "00003.png")), readFileSync(file("canvas")));
if (multiple.includes("hardware ray queries: true")) {
  const frames = readings(multiple);
  assert.ok(frames.some(f => f.active && f.sampledTextures === 1));
  assert.ok(frames.some(f => f.rasterReason === "scissor"));
}
const off = run([...multi, "--shot", file("canvasUnavailable")], false);
assert.match(off, /"rasterReason":"ray-query-unavailable"/);
run([...multi, "--mode", "raster", "--shot", file("canvasOff")], true);
compare("canvasUnavailable", "canvasOff", true);

const log = run(["--script", script], true);
if (!log.includes("hardware ray queries: true")) {
  compare("fallbackReference", "fallback", true);
  if (process.argv.includes("--require-rt") || requireFSR || requireDLSS || requireOIDN) throw new Error("No hardware ray queries");
  console.log("[hybrid] Fallback only. GPU assertions skipped.");
} else {
  const coverage = join(out, "test/material-coverage.js");
  writeFileSync(coverage, await bundleHybridEntry(join(root, "webgpu/tests/entries/material-coverage.ts"),
    { defaults: { quality: "medium", upscaler: "off" } }));
  const reportLog = run(["--script",coverage,"--analyze","--analyze-all","--mode","hybrid","--frames","3",
    "--shot",file("material-coverage")],true);
  const reports = Array.from(reportLog.matchAll(/^\[log\] threeRT-coverage (\{[^\n]+\})/gm));
  assert.equal(reports.length, 1);
  const report = JSON.parse(reports[0][1]);
  assert.deepEqual(report.counts, { full: 1, partial: 1, risk: 1, raster: 1, overlay: 1 });
  assert.equal(report.stats.blasBuilds, 0, "analysis discarded the warmed acceleration structures");
  assert.ok(report.draws[0].compiled.includes("positionNode"));
  assert.ok(report.draws[1].compiled.includes("roughnessNode"));
  assert.equal(report.draws[1].issues[0].slot, "emissiveNode");
  assert.equal(report.draws[3].issues[0].reason, "vertexNode");
  const timeline = JSON.parse(reportLog.match(/^\[log\] threeRT-timeline (\{[^\n]+\})/m)![1]);
  assert.equal(timeline.frames.length,3);
  const flash = timeline.findings.find((f: {draw: {object: string}}) => f.draw.object === "Transient");
  assert.deepEqual([flash.first,flash.last,flash.frames],[2,2,1]);
  const coverageImage = PNG.sync.read(readFileSync(file("material-coverage")));
  for (const [i, expected] of [[39,217,135],[255,218,65],[255,139,41],[239,51,77],[57,148,255]].entries()) {
    const at = (200*641 + 64 + i*128)*4;
    assert.ok(expected.every((x, c) => Math.abs(x - coverageImage.data[at+c]) <= 2), "coverage color " + i);
  }
  const noRT = run(["--script",coverage,"--analyze","--mode","hybrid","--frames","2"],false);
  assert.match(noRT, /threeRT-coverage .*"rasterReason":"ray-query-unavailable"/);
  async function analyzeSamples(name:string) {
    const script = join(out,"test/"+name+".js");
    writeFileSync(script,await bundleHybridEntry(join(root,"webgpu/tests/entries/"+name+".ts"),
      { defaults:{quality: "medium", upscaler: "off",effects:"world",reflectionSamples:1} }));
    const log = run(["--script",script,"--analyze","--mode","hybrid","--frames","2"],true);
    return JSON.parse(log.match(/^\[log\] threeRT-coverage (\{[^\n]+\})/m)![1]);
  }
  const inventory = await analyzeSamples("material-catalog");
  const draws = inventory.draws.filter((d:{object:string})=>d.object!=="floor");
  assert.equal(draws.length,29);
  assert.equal(new Set(draws.map((d:{materialType:string})=>d.materialType)).size,29);
  assert.equal(draws.filter((d:{coverage:string})=>d.coverage==="full").length,15);
  assert.equal(draws.filter((d:{coverage:string})=>d.coverage==="partial").length,14);
  assert.equal(inventory.stats.skippedMeshes,0);
  const parameters = await analyzeSamples("material-parameters");
  assert.deepEqual(parameters.counts,{full:21,partial:9,raster:0,risk:3,overlay:0});
  const risks = parameters.draws.filter((d:{coverage:string})=>d.coverage==="risk");
  assert.deepEqual(risks.map((d:{object:string})=>d.object).sort(),
    ["NodeMaterial screenUV","custom depthNode","standard screen UV"]);

  const deformTest = join(out, "test/deformation.js");
  await build({
    entryPoints: [join(root, "webgpu/sample/deformation-test.ts")],
    define: { __THREERT_SHOT_DIR__: JSON.stringify(join(out,"test")) },
    format: "iife", target: "es2022", bundle: true, outfile: deformTest,
  });
  assert.match(run(["--script",deformTest],true),/deformation checks passed/);
  for (const effect of ["reflection","shadow","diffuse"]) {
    const name = "deform-"+effect;
    compare(name,name+"-rest");
    compare(name+"-same",name+"-rest",true);
    compare(name,name+"-again",true);
    equivalent(name,name+"-baked");
  }
  compare("deform-height-before","deform-height-static",true);
  compare("deform-height-before","deform-height-offset");
  compare("deform-height-offset","deform-height");
  compare("deform-height","deform-height-baked",true);
  compare("deform-height-texel","deform-height-baked",true);
  compare("deform-height-texel","deform-height-texel-steady",true);
  compare("deform-receiver","deform-receiver-baked",true);
  compare("deform-extra","deform-extra-baked",true);
  compare("deform-shared-initial", "deform-shared-full");
  compare("deform-shared-full", "deform-shared-prefix");
  compare("deform-shared-prefix", "deform-shared-hidden");
  compare("deform-shared-prefix", "deform-shared-replay", true);
  compare("deform-shared-prefix", "deform-shared");
  compare("deform-shared", "deform-shared-baked", true);
  compare("deform-height-flat","deform-height-relief");
  compare("deform-height-relief","deform-height-relief-baked",true);
  // Where two layers share a plane, a ray may meet either of them, and a ray structure that is updated in place chooses
  // others than a new one. Any mixture of the two is right there. Elsewhere all of the baked pictures are the same.
  {
    const [fold, ...layers] = ["", "-baked", "-left", "-right"].map(name =>
      PNG.sync.read(readFileSync(file("deform-height-fold" + name))).data);
    let error = 0;
    for (let i = 0; i < fold.length; i++) {
      const values = layers.map(layer => layer[i]);
      error += Math.max(0, fold[i] - Math.max(...values), Math.min(...values) - fold[i]);
    }
    assert.ok(error / fold.length < 0.01, "coplanar fold mismatch " + error / fold.length);
  }
  const layerTest = join(out, "test/layers.js");
  await build({
    entryPoints: [join(root, "webgpu/sample/layers-test.ts")],
    define: { __THREERT_SHOT_DIR__: JSON.stringify(join(out,"test")) },
    format: "iife", target: "es2022", bundle: true, outfile: layerTest,
  });
  assert.match(run(["--script",layerTest],true),/layer checks passed/);
  // Check a patch in the mirror (also in the two-light footprint). This
  // excludes the camera pass, silhouette, and specular highlights.
  for (const [cases,ref] of [
    ["red order node","red"],["green","green"],["add add-unmarked","add"],["four empty","four"],
    ["clear ignored node-clear backface","clear"],["sprite sprite-unmarked points","spark"],
    ["sprite-ui sprite-screen moved","blue"],["shadow","shadow"],["shadow-one","shadow-one"],
    ["half","half"],["half-one","half-one"],
    ["gray","gray"],["gray-one","gray-one"]
  ]) {
    const expected = PNG.sync.read(readFileSync(file("layer-"+ref+"-ref")));
    for (const label of cases.split(" ")) {
      const actual = PNG.sync.read(readFileSync(file("layer-"+label)));
      let delta = 0, peak = 0;
      for (let y = 268; y < 292; y++) for (let x = 300; x < 340; x++) {
        for (let c = 0; c < 3; c++) {
          const i = (y*actual.width+x)*4+c;
          const error = Math.abs(actual.data[i]-expected.data[i]);
          delta += error;
          peak = Math.max(peak,error);
        }
      }
      const mean = delta/(24*40*3);
      const half = label.startsWith("half");
      assert.ok(mean <= (half ? 4 : 1) && peak <= (half ? 12 : 3), label+" mean "+mean+" peak "+peak);
    }
  }
  compare("layer-red","layer-green");
  compare("layer-sprite","layer-sprite-ui");
  compare("layer-shadow","layer-shadow-one");
  async function runFixture(name: string, pass: RegExp) {
    const script = join(out, "test/" + name + ".js");
    await build({
      entryPoints: [join(root, "webgpu/sample/"+name+"-test.ts")],
      define: { __THREERT_SHOT_DIR__: JSON.stringify(join(out,"test")) },
      format: "iife", target: "es2022", bundle: true, outfile: script,
    });
    const log = run(["--script",script],true);
    assert.match(log,pass);
    return log;
  }
  // The ray queue rounds the direction of a ray to 40 bits. Where two shaders work it out with another last bit, it can
  // end a step apart, and at the edge of something such a ray sees what is beside it. This is room for four pixels.
  const edges = 12;
  /** A few single values, `strays`, may differ by any amount: rays that pass an edge on its other side. */
  function equivalent(a: string, b: string, mean = 0.01, limit = 2, strays = 0) {
    const x = PNG.sync.read(readFileSync(file(a))), y = PNG.sync.read(readFileSync(file(b)));
    assert.deepEqual([x.width,x.height],[y.width,y.height]);
    let peak = 0, total = 0, over = 0;
    for (let i=0;i<x.data.length;i++) {
      const d = Math.abs(x.data[i]-y.data[i]);
      peak = Math.max(peak,d);
      total += d;
      if (d > limit) over++;
    }
    assert.ok(over <= strays && total/x.data.length < mean,a+" vs "+b+" peak "+peak+" over "+over+" sum "+total);
  }
  /** The noise of a capture: its root mean square difference from a clean one. */
  function noise(a: string, clean: string) {
    const x = PNG.sync.read(readFileSync(file(a))), y = PNG.sync.read(readFileSync(file(clean)));
    assert.deepEqual([x.width, x.height], [y.width, y.height]);
    let sum = 0;
    for (let i = 0; i < x.data.length; i++) if (i % 4 < 3) sum += (x.data[i] - y.data[i]) ** 2;
    return Math.sqrt(sum / (0.75 * x.data.length));
  }
  // Compare noisy captures by the mean of 40 pixel blocks in each half.
  function halves(a: string, b: string, left: boolean, right: boolean) {
    const x = PNG.sync.read(readFileSync(file(a))), y = PNG.sync.read(readFileSync(file(b)));
    assert.deepEqual([x.width, x.height], [y.width, y.height]);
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
      assert.ok(changed ? peaks[side] > 40 : peaks[side] < 16, a + " / " + b + " block means " + peaks);
    }
  }
  // A real application MRT on the right. Verify both the desired change
  // to the beauty output and isolation of the untouched attachment.
  function split(a:string,b:string,left:boolean,right:boolean) {
    const x=PNG.sync.read(readFileSync(file(a))),y=PNG.sync.read(readFileSync(file(b)));
    assert.deepEqual([x.width,x.height],[y.width,y.height]);
    const edits=[0,0];
    for(let i=0;i<x.data.length;i+=4) {
      const side=(i/4)%x.width < Math.floor(x.width/2) ? 0 : 1;
      if([0,1,2].some(k=>Math.abs(x.data[i+k]-y.data[i+k])>2)) edits[side]++;
    }
    for(const [side,changed] of [left,right].entries()) {
      assert.ok(changed ? edits[side]>500 : edits[side]===0,a+" / "+b+" left,right "+edits);
    }
  }
  await runFixture("pipeline-api",/pipeline API checks passed true/);
  await runFixture("compile-api",/compile API checks passed/);
  await runFixture("slice-targets", /slice target checks passed/);
  // Exercise the native entry policy without needing an OS window. What a loader has compiled
  // while its loop runs is there in the first frame.
  {
    const script = join(out, "test/loop-compile.js");
    writeFileSync(script, "__native.sys.backgroundCompile = 1;\n" + await bundleHybridEntry(
      join(root, "webgpu/tests/entries/loop-compile.ts"), { defaults: { quality: "medium", upscaler: "off", reflectionSamples: 1 } }));
    const states = readings(run(["--script", script, "--frames", "2", "--mode", "hybrid",
      "--shot", file("loop-compile")], true));
    assert.deepEqual(states.map(s => [s.active, s.rasterReason]), states.map(() => [true, null]));
    assert.equal(states[0].pipelineSource, "compileAsync");
    assert.equal(states.at(-1).pipelineSource, "cache");
  }
  await runFixture("render-alignment",/render alignment checks passed/);
  // Sample the three reflected panels well inside their edges. They use
  // a texture-backed irradiance node, an analytic direct light and both.
  const panels = (name:string) => {
    const p=PNG.sync.read(readFileSync(file("alignment-"+name)));
    return [105,320,530].map(x=>[0,1,2].map(c=>Number(p.data[(200*p.width+x)*4+c])));
  };
  const [field, both, uniform, fill, off] = ["field","both","uniform","fill","off"].map(panels);
  assert.ok(field[0][0]>150 && field[0][1]<5 && field[1].every(x=>x<5));
  assert.ok(fill[1][1]>150 && fill[1][0]<5 && fill[0].every(x=>x<5));
  assert.ok(both[2][0]>60 && both[2][1]>60 && both[2][2]<5);
  assert.ok(uniform[2][0]>both[2][0]+45 && uniform[2][1]>both[2][1]+45);
  assert.deepEqual(uniform.slice(0,2),both.slice(0,2));
  assert.ok(off.flat().every(x=>x<5));
  assert.ok(panels("probe").flat().every(x=>x<5), "r188 ignores scene light probes");
  const [instances,shift,shrink,empty] = ["instances","shift","shrink","empty"].map(panels);
  assert.ok(instances.every((row,i)=>row.every((c,j)=>i===j ? c>150 : c<5)));
  assert.ok(shift[0][2]>150 && shift[1].every(x=>x<5) && shift[2][2]>150);
  assert.ok(shrink[0][0]>15 && shrink[0][0]<120 && shrink[2].every(x=>x<5));
  assert.ok(empty.flat().every(x=>x<5));
  const gradient = panels("footprint")[1];
  assert.ok(gradient[0]>220 && Math.abs(gradient[0]-gradient[1])<5 && gradient[2]<5);
  const cut=PNG.sync.read(readFileSync(file("alignment-cutout")));
  const solid=PNG.sync.read(readFileSync(file("alignment-uncut")));
  for (const x of [250,320,390]) {
    const pixel=(200*cut.width+x)*4;
    assert.ok(solid.data[pixel]>220);
    assert.ok(x===320 ? cut.data[pixel]>220 : cut.data[pixel]<5);
  }
  const firstColor = panels("storage")[1], nextColor = panels("compute")[1];
  assert.ok(firstColor[0]>220 && firstColor[1]<5 && firstColor[2]>220);
  assert.ok(nextColor[0]<5 && nextColor[1]>220 && nextColor[2]>220);
  for (const [name,i] of [["atlas",0],["repaint",1],["swap",2],["packed",2],["packed-update",0]] as const) {
    const image=PNG.sync.read(readFileSync(file("alignment-"+name)));
    for (const x of [250,390]) for (let c=0;c<3;c++) {
      const level=image.data[(200*image.width+x)*4+c];
      assert.ok(x===390 && c===i ? level>220 : level<5,name+" cutout at "+x);
    }
  }
  equivalent("compile-first","compile-cold");
  equivalent("compile-return","compile-cold");
  equivalent("compile-manual","compile-cold");
  // The second green cutout is camera-visible throughout. Its shadow
  // appears on admission, while the blue reflection and the hole persist.
  for (const stage of ["pending", "admitted"]) {
    const shot = PNG.sync.read(readFileSync(file("compile-" + stage)));
    const at = (x: number, y: number, channel = 0) => shot.data[(y * shot.width + x) * 4 + channel];
    assert.ok(at(515, 180, 1) > 220 && at(515, 180) < 5, stage + " primary cutout");
    // The mirror hides a part of the ambient light from the panel in it. A
    // path traced to the end shows 199 and 229 here.
    assert.ok(Math.abs(at(320, 200, 1) - 199) < 25 && Math.abs(at(320, 200, 2) - 229) < 25, stage + " existing reflection");
    assert.ok(at(449, 226) > 50, stage + " alpha hole");
    assert.ok(stage === "pending" ? at(449, 179) > 50 : at(449, 179) < 5, stage + " shadow");
  }
  await runFixture("shadow-layers",/shadow layer checks passed/);
  // The left half of the shadow proxy is cut out. On the right half
  // only the lights selecting its layers should be blocked. Reverse the
  // material's light list for the reflected receiver.
  for (const [name,blocked] of [["red","r"],["green","g"],["both","rg"],
    ["none",""],["blue","b"],["mirror","r"]] as const) {
    const shot=PNG.sync.read(readFileSync(file("layers-"+name)));
    for (const x of [190,440]) for (const [c,channel] of ["r","g","b"].entries()) {
      const level=shot.data[(200*shot.width+x)*4+c];
      assert.ok(x===440 && blocked.includes(channel) ? level<5 : level>170,
        name+" shadow layer at "+x+" "+channel+"="+level);
    }
  }
  await runFixture("material-guide", /material guide checks passed/);
  await runFixture("texture-bias", /texture bias checks passed/);
  // The default coordinates, own ones and own gradients: four texels for a pixel are the second level, and at half
  // size the built-in upscaler asks for 1.3 levels less than the third.
  for (const [name, level] of [["native", 2], ["enlarged", 1.7]] as const) {
    const shot = PNG.sync.read(readFileSync(file("texture-bias-" + name)));
    const red = (x: number) => shot.data[(Math.floor(shot.height / 2) * shot.width + Math.floor(shot.width / 2 + x * shot.height / (8 * Math.tan(Math.PI / 6)))) * 4]! / 255;
    for (const x of [-2.1, -0.7, 0.7]) {
      const read = ((red(x) + 0.055) / 1.055) ** 2.4 * 255 / 28;
      assert.ok(Math.abs(read - level) < 0.1, `${name} texture at ${x} is read at level ${read}`);
    }
    // The prepass and the camera pass keep the same part of a cutout, and the light on it.
    assert.ok(red(2.1) > 0.7, name + " cutout");
  }
  await runFixture("specular-aa", /specular sampling checks passed/);
  compare("spec-aa-off", "spec-aa-on");
  compare("spec-aa-native", "spec-aa-full", true);
  const widths = (name: string) => PNG.sync.read(readFileSync(file("spec-aa-width-" + name)));
  const originalWidths = widths("before"), filteredWidths = widths("after");
  for (const channel of [0, 1]) {
    let wider = 0;
    for (let i = channel; i < originalWidths.data.length; i += 4) {
      const diff = filteredWidths.data[i] - originalWidths.data[i];
      assert.ok(diff >= -1, "specular filtering sharpened a lobe");
      if (diff > 2) wider++;
    }
    assert.ok(wider > 500, "missing filtered lobe " + channel);
  }
  function sampleRGB(name: string, x = 0.5) {
    const p = PNG.sync.read(readFileSync(file(name)));
    const pos = 4 * (Math.floor(p.height / 2) * p.width + Math.floor(p.width * x));
    return [...p.data.subarray(pos, pos + 3)];
  }
  await runFixture("rough-glass", /rough glass checks passed/);
  await runFixture("receiver", /reflection surface checks passed/);
  for (const name of ["receiver-paint", "receiver-paint-thin", "receiver-paint-glass"]) {
    const [r, g, b] = sampleRGB(name);
    const sky = sampleRGB(name, 0.63);
    assert.ok(r < 15 && g > 30 && b > 40, name + " missed the cyan panel " + [r, g, b]);
    assert.ok(sky[0] > 40 && sky[1] < 8 && sky[2] < 8, name + " missed the red sky " + sky);
  }
  for (const [solid, pane, x] of [["tinted", "thin-tinted", 0.5], ["tinted", "thin-tinted", 0.63], ["ambient", "deeper", 0.63], ["ambient", "behind", 0.5], ["ambient", "behind", 0.63]] as const) {
    const expected = sampleRGB("receiver-paint-" + solid, x), actual = sampleRGB("receiver-paint-" + pane, x);
    assert.ok(expected.every((v, i) => Math.abs(v - actual[i]) <= 5), `${pane} reflects another sky than ${solid} at ${x}: ${actual}, ${expected}`);
  }
  assert.ok(Math.max(...sampleRGB("receiver-paint-hidden")) < 5, "clearcoat leaked hidden specular");
  assert.ok(sampleRGB("receiver-paint-local")[0] > 40, "clearcoat lost its material environment");
  for (const name of ["mapped", "uniform", "product", "implicit", "override", "restored", "groups", "callback", "wrapped", "function"]) {
    equivalent("receiver-scalar", "receiver-" + name);
  }
  equivalent("receiver-polished", "receiver-polished-map");
  equivalent("receiver-normal", "receiver-normal-map", 0.01, 2, edges);
  equivalent("receiver-tangent", "receiver-tangent-node", 0.01, 2, edges);
  equivalent("receiver-fragment", "receiver-environment");
  // An application that replaces its output also replaces the reflection.
  equivalent("receiver-output", "receiver-fragment");
  halves("receiver-matte", "receiver-change-0", false, false);
  compare("receiver-matte", "receiver-matte-tint");
  compare("receiver-matte-tint", "receiver-custom-width");
  equivalent("receiver-dielectric", "receiver-varnish");
  equivalent("receiver-dielectric", "receiver-coat");
  compare("receiver-mapped", "receiver-geometry-only");
  for (const mode of ["off", "spatial"]) {
    split("receiver-mixed-" + mode + "-false", "receiver-mixed-" + mode + "-true", false, true);
  }
  compare("receiver-scalar", "receiver-fragment");
  compare("receiver-scalar", "receiver-rough");
  compare("receiver-scalar", "receiver-normal");
  compare("receiver-coat", "receiver-coat-normal");
  compare("receiver-coat-off", "receiver-coat-on");
  halves("receiver-change-0", "receiver-wet-dry", false, true);
  halves("receiver-change-0", "receiver-dry-wet", true, false);
  halves("receiver-change-0", "receiver-change-3", false, false);
  for (const step of [2, 4]) compare("receiver-change-0", "receiver-change-" + step);
  split("receiver-cutout-reference", "receiver-cutout", true, false);
  split("receiver-cutout-reference", "receiver-cutout-moved", true, false);
  halves("receiver-cutout-bare", "receiver-cutout-restored", false, false);
  await runFixture("finite-light", /finite light checks passed/);
  equivalent("disk-coat-wide", "disk-coat-restored");
  equivalent("disk-base-lit", "disk-base-restored");
  equivalent("disk-mirror-base-wide", "disk-mirror-base-hidden");
  const centerRGB = (name: string) => {
    const image = PNG.sync.read(readFileSync(file("disk-" + name)));
    const i = 4 * ((image.height >> 1) * image.width + (image.width >> 1));
    return image.data.subarray(i, i + 3);
  };
  assert.ok(Math.max(...centerRGB("coat-hidden")) < 2, "direct clearcoat survived");
  const hidden = centerRGB("base-hidden");
  assert.ok(hidden[0] > 30 && hidden[1] < 2 && hidden[2] < 2, "diffuse isolation " + hidden.join(","));
  assert.ok(centerRGB("base-lit")[1] > 100, "missing direct highlight");
  for (const kind of ["point", "spot", "coat", "mirror-base", "mirror-coat"]) {
    const hasControl = kind === "point" || kind === "spot";
    const prefix = "disk-" + kind + "-";
    const point = PNG.sync.read(readFileSync(file(prefix + "zero")));
    const wide = PNG.sync.read(readFileSync(file(prefix + "wide")));
    if (hasControl) equivalent(prefix + "zero", prefix + "removed");
    const center = 4 * ((point.height >> 1) * point.width + (point.width >> 1));
    assert.ok(point.data[center] > 160 && wide.data[center] < 0.75 * point.data[center], kind + " sharp peak");
    const shoulder = center + 4 * (kind.startsWith("mirror-") ? 18 : 48);
    assert.ok(wide.data[shoulder] > point.data[shoulder] + 5, kind + " missing shoulder");
    // Inspect linear energy as well as the peak. Simply darkening a light
    // cannot pass, and the other light (green) must remain unaffected.
    const linear = (v: number) => v <= 10 ? v / (255 * 12.92) : ((v / 255 + 0.055) / 1.055) ** 2.4;
    let before = 0, after = 0, leak = 0;
    for (let i = 0; i < point.data.length; i += 4) {
      before += linear(point.data[i]);
      after += linear(wide.data[i]);
      leak = Math.max(leak, Math.abs(point.data[i + 1] - wide.data[i + 1]));
    }
    if (hasControl) assert.ok(point.data[center + 1] > 120 && leak <= 1, kind + " changed unrelated light");
    assert.ok(Math.abs(after / before - 1) < 0.05, kind + " highlight energy " + after / before);
  }
  await runFixture("pass-node",/pass node checks passed/);
  split("pass-reference","pass-traced",true,false);
  split("pass-mirror","pass-mrt-mirror",false,true);
  split("pass-mrt-dark","pass-mrt-mirror",true,false);
  split("pass-map-first","pass-map-next",true,false);
  split("pass-mrt-wet","pass-mrt-dry",true,false);
  equivalent("pass-mrt-wet","pass-mrt-wet-again");
  split("pass-mirror","pass-map-next",false,false);
  split("pass-mirror","pass-overlay",false,true);
  split("pass-overlay-dark","pass-overlay",true,false);
  equivalent("pass-traced","pass-steady");
  equivalent("pass-manual-first","pass-optout");
  equivalent("pass-manual-next","pass-automatic");
  compare("pass-automatic","pass-optout");
  const outputEntry=join(out,"test/pass-output.js");
  writeFileSync(outputEntry,await bundleHybridEntry(join(root,"webgpu/tests/entries/pass-output.ts"),
    {defaults:{quality: "medium", upscaler: "off",reflectionSamples:1}}));
  const inspectOutput = (name:string,hw:boolean,mode:string,...options:string[]) =>
    run(["--script",outputEntry,"--frames","2","--mode",mode,"--shot",file("entry-"+name),...options],hw);
  const viaPass=readings(inspectOutput("auto",true,"hybrid"));
  if (process.argv.includes("--window") || process.argv.includes("--dx12")) {
    const delayed=run(["--window-bench","--frames","2","--script",outputEntry],true);
    assert.match(delayed,/two presentations in 12 callbacks/);
    assert.match(delayed,/\[present-us\] \[\d+, \d+\]/);
    assert.equal(readings(delayed)[0].pipelineSource,"compileAsync");
  }
  assert.ok(viaPass[0].pipelineSource==="compileAsync" && viaPass.every(s=>s.active && s.instances===2));
  // Orthographic cameras retain the original application targets.
  const preserved=readings(inspectOutput("mrt-upscale",true,"hybrid","--upscaler","fsr","--render-scale","0.67"));
  for (const state of preserved) assert.partialDeepStrictEqual(state,{
    active:true, upscaler:"off", reconstructionFallback:"multiple-render-targets", renderWidth:641, renderHeight:401,
  });
  equivalent("entry-auto","entry-mrt-upscale");
  const attachments = join(out,"test/pass-attachments.js");
  writeFileSync(attachments,await bundleHybridEntry(join(root,"webgpu/tests/entries/pass-attachments.ts")));
  for (const method of ["temporal","fsr",...(requireDLSS ? ["dlss"] : [])]) {
    const image = file("attachments-" + method);
    const calls = readings(run(["--script",attachments,"--frames","8","--shot",image,
      "--live","--upscaler",method,"--render-scale","0.5"],true));
    if (method === "fsr") checkFsr(calls.at(-1));
    else assert.partialDeepStrictEqual(calls.at(-1), { upscaler:method, reconstructionFallback:null });
    assert.partialDeepStrictEqual(calls.at(-1), {
      active:true, renderWidth:321, renderHeight:201,
      outputWidth:641, outputHeight:401,
    });
    const {data,width,height} = PNG.sync.read(readFileSync(image));
    assert.deepEqual([width,height],[641,401]);
    const at = (x:number,y:number,channel:number) => data[(y*width+x)*4+channel];
    assert.ok(at(100,100,0)>210 && at(100,100,1)<20,"missing beauty");
    for (let x=8; x<200; x++) {
      assert.ok(at(x,0,1)>200 && Math.abs(at(x,0,1)-at(x,1,1))<32, "jitter darkened the sky boundary");
    }
    assert.ok(at(320,100,1)>240 && at(320,300,1)<10,"missing or inverted mask");
    assert.ok(at(540,100,2)>240 && at(540,300,2)>240,"depth attachment changed");
  }
  // Both shortcuts can read resolved HDR from PassNode without redirecting
  // its depth or its second output. This emitter is outside the main view.
  for (const mode of ["hit-reuse", "screen-first"]) {
    const calls = readings(inspectOutput(mode,true,"hybrid","--reflection-mode",mode));
    assert.partialDeepStrictEqual(calls[0],{active:true,reflectionHistory:false,reflectionHistoryReason:"history-reset"});
    assert.partialDeepStrictEqual(calls.at(-1),{active:true,reflectionHistory:true,reflectionHistoryReason:null,
      reflectionMode:mode,reconstructionFallback:null});
    equivalent("entry-auto","entry-"+mode);
  }
  inspectOutput("fallback",false,"hybrid");
  inspectOutput("raster",true,"raster");
  split("entry-auto","entry-raster",true,false);
  equivalent("entry-fallback","entry-raster");
  await runFixture("shadow-api",/shadow API checks passed/);
  await runFixture("shadow-mask", /shadow mask checks passed/);
  for (const frame of [10, 19]) equivalent("mask-culled-" + frame, "mask-full-" + frame);
  await runFixture("light-visibility", /light visibility checks passed/);
  await runFixture("near-lights", /near lights checks passed/);
  await runFixture("many-lamps", /many lamps checks passed/);
  await runFixture("furnace", /furnace checks passed/);
  await runFixture("shadow-channels", /shadow channel checks passed/);
  // Without a history the noise is twice as large. Every lamp has a pattern of its own, so the pictures are not the same.
  const [near, far] = [0, 8].map(dark => noise("shadow-channels-" + dark, "shadow-channels-reference"));
  assert.ok(near < 0.75 && far < 1.25 * near, "noise of the first lamps " + near + ", behind eight others " + far);
  await runFixture("shadow-slots", /shadow slot checks passed/);
  compare("slots-motion-2", "slots-motion-3");
  equivalent("slots-motion-3", "slots-motion-5");
  equivalent("slots-maps-true", "slots-maps-false");
  for (const count of [1, 4]) {
    const base = "slots-" + count + "-";
    for (const step of [0, 1, 2]) equivalent(base + "explicit-" + step, base + "uniform-" + step);
    compare(base + "uniform-0", base + "uniform-1");
    equivalent(base + "uniform-0", base + "uniform-2");
  }
  for (const name of ["cast","steady","cast-world","sample"]) equivalent("shadow-right","shadow-"+name);
  for (const name of ["cast-edited","sample-edited"]) equivalent("shadow-left","shadow-"+name);
  for (const name of ["cancel","reset"]) equivalent("shadow-base","shadow-"+name);
  for (const name of ["left","right","tint","bypass"]) compare("shadow-base","shadow-"+name);
  equivalent("shadow-bypass","shadow-lit");
  equivalent("shadow-mirror-plain","shadow-mirror-shifted");
  for (const scope of ["shadow-scope-", "shadow-scope-local-"]) {
    equivalent(scope + "off", scope + "return");
    assert.deepEqual(sampleRGB(scope + "off", .45), sampleRGB(scope + "on", .45));
    assert.ok(sampleRGB(scope + "off", .55)[0] > 150 && sampleRGB(scope + "on", .55)[0] < 10,
      scope + "receiver did not follow the application's shadow toggle");
  }
  // Temporal filtering softens the boundary. Check both sides of the offset
  // shadow while the receiver exports its world origin and motion together.
  for (const x of [.15,.30,.5,.7]) {
    assert.deepEqual(sampleRGB("shadow-motion",x),sampleRGB("shadow-left",x),
      "moving receiver lost its shadow origin at x="+x);
  }
  assert.deepEqual(sampleRGB("shadow-tint"),[0,0,0],"renderer hook replaced ray shadow");
  assert.ok(sampleRGB("shadow-tint",.15)[1]<100,"renderer hook was ignored");
  for(const [suffix,channels] of Object.entries({
    red:[1,0,0],green:[0,1,0],blue:[0,0,1],both:[0,1,1],empty:[0,0,0],
    "backdrop-half":[1,1,0],"backdrop-red":[1,0,0],
  })) {
    const rgb=sampleRGB("shadow-lights-"+suffix);
    assert.ok(channels.every((on,k)=>on?rgb[k]>150:rgb[k]<8),suffix+" "+rgb);
  }
  equivalent("shadow-lights-red","shadow-lights-static");
  equivalent("shadow-lights-blue","shadow-lights-hooks");
  equivalent("shadow-lights-green","shadow-lights-backdrop-zero");
  await runFixture("vfx",/vfx checks passed/);
  {
    const image=(state:string,view:string)=>PNG.sync.read(readFileSync(file("vfx-"+state+"-"+view)));
    for(const state of ["still","move","gpu","updated","mesh","short","rain","copies","nonindexed","blend","range","points","line","dash"]) {
      equivalent("vfx-"+state+"-direct","vfx-"+state+"-camera");
      const a=image(state,"direct"),b=image(state,"mirror");
      if (state==="points") {
        // Two native one-pixel points, explicitly enlarged for the ray
        // query. Index 1 is outside drawRange and must stay black.
        for(const [x,channel] of [[160,0],[320,-1],[480,2]]) {
          for(const t of [a,b]) {
            const i=4*(184*t.width+x);
            for(let c=0;c<3;c++) assert.ok(c===channel ? t.data[i+c]>230 : t.data[i+c]<5,"point "+x);
          }
        }
        continue;
      }
      let signal=0,total=0,bad=0;
      for(let i=0;i<a.data.length;i+=4) {
        const delta=Math.max(...[0,1,2].map(c=>Math.abs(a.data[i+c]-b.data[i+c])));
        if (Math.max(a.data[i],a.data[i+1],a.data[i+2])>45) signal++;
        if (delta>24) bad++;
        total+=delta;
      }
      // A glossy mirror has a Fresnel response and some edge jitter.
      // A centered dot or a missing quadrant cannot pass this comparison.
      assert.ok(signal>15000 && bad<2000 && total/(a.width*a.height)<3.6,state+" "+signal+" "+bad+" "+total);
    }
    for (const [x,y] of [["still","move"],["gpu","updated"],["mesh","short"],["copies","nonindexed"],["line","dash"]]) {
      const a=image(x,"mirror"),b=image(y,"mirror");
      let changed=0;
      for(let i=0;i<a.data.length;i+=4) {
        if ([0,1,2].some(c=>Math.abs(a.data[i+c]-b.data[i+c])>35)) changed++;
      }
      assert.ok(changed>15000,"unchanged particle reflection "+x+" "+changed);
    }
  }
  await runFixture("vfx-soft",/soft particle checks passed/);
  {
    const blue=["far","middle","edge","contrast","hidden","short","large"].map(state=>{
      const image=PNG.sync.read(readFileSync(file("vfx-soft-"+state)));
      const reds=image.data.filter((x,i)=>i%4===0 && x>200).length;
      assert.ok(state==="hidden" || state==="short" ? reds===0 : reds>8000,"random instances "+state);
      return image.data[4*(image.width*200+320)+2];
    });
    const [far,middle,edge,contrast,hidden,short,large]=blue;
    assert.ok(short===0 && Math.abs(large-middle)<10,"world-scale soft particle "+blue);
    // A fixed world-space offset can round back onto the same billboard
    // and blend it twice. The centre ray alone can miss that pattern.
    const nearSheet = PNG.sync.read(readFileSync(file("vfx-soft-middle")));
    const farSheet = PNG.sync.read(readFileSync(file("vfx-soft-large")));
    let peak = 0;
    for (let y = 170; y < 230; y++) for (let x = 290; x < 350; x++) {
      const i = 4*(nearSheet.width*y+x)+2;
      peak = Math.max(peak, Math.abs(nearSheet.data[i]-farSheet.data[i]));
    }
    assert.ok(peak < 10, "soft particle interior changed with scene scale: " + peak);
    assert.ok(far>230 && middle>155 && middle<210 && edge<35 && contrast>70 && contrast<125 && hidden===0,"depth fade "+blue);
  }
  await runFixture("unmarked-effects", /unmarked effect checks passed/);
  // On the left a mirror, on the right a matte wall that only takes light from an effect if somebody asked for it.
  for (const kind of ["sprites", "points", "lines", "mesh", "copies", "volume"]) {
    split(`unmarked-${kind}-default`, `unmarked-${kind}-world`, false, true);
    split(`unmarked-${kind}-default`, `unmarked-${kind}-marked`, true, false);
  }
  for (const effects of ["marked", "world"]) for (const kind of ["marked", "excluded"]) split(`unmarked-${kind}-default`, `unmarked-${kind}-${effects}`, false, false);
  split("unmarked-many-default", "unmarked-many-marked", false, false);
  split("unmarked-many-default", "unmarked-many-world", true, true);
  await runFixture("shared-effects", /shared effect checks passed/);
  for (const step of ["first", "moved", "rested", "turned", "grown", "left", "faded", "quiet", "aside"]) {
    equivalent(`effects-shared-${step}`, `effects-apart-${step}`);
  }
  await runFixture("object-color", /object color checks passed/);
  await runFixture("reflected-brightness", /reflected brightness checks passed/);
  await runFixture("reflected-shadows", /reflected shadow checks passed/);
  await runFixture("reflected-reliefs", /reflected relief checks passed/);
  await runFixture("same-place", /same place checks passed/);
  await runFixture("single-sprites", /single sprite checks passed/);
  for (const step of ["first", "moved", "fewer", "more", "turned", "quiet"]) {
    equivalent(`sprites-joined-${step}`, `sprites-alone-${step}`);
    // Rays add up the sprites with 32 bits. Drawn, each one is rounded into a frame buffer of 16, on some GPUs always down.
    equivalent(`sprites-joined-${step}`, `sprites-drawn-${step}`, 0.05, 2, edges);
  }
  await runFixture("vfx-volume",/volume graph checks passed/);
  equivalent("vfx-volume-dark","vfx-volume-empty");
  equivalent("vfx-volume-unlit","vfx-volume-skip");
  equivalent("vfx-volume-behind","vfx-volume-behind-reversed");
  equivalent("vfx-volume-overlap","vfx-volume-overlap-reversed");
  equivalent("vfx-volume-dark","vfx-volume-blocked");
  equivalent("vfx-volume-lit","vfx-volume-clear-path");
  equivalent("vfx-volume-jitter","vfx-volume-lit");
  {
    const lit=PNG.sync.read(readFileSync(file("vfx-volume-lit")));
    const cut=PNG.sync.read(readFileSync(file("vfx-volume-slice")));
    const skip=PNG.sync.read(readFileSync(file("vfx-volume-skip")));
    const dark=PNG.sync.read(readFileSync(file("vfx-volume-dark")));
    const hot=4*(200*lit.width+480), cold=4*(200*lit.width+130)+2;
    const local=PNG.sync.read(readFileSync(file("vfx-volume-local")));
    const shadow=PNG.sync.read(readFileSync(file("vfx-volume-shadow-path")));
    const right=4*(200*lit.width+200)+2;
    assert.ok(lit.data[cold]-shadow.data[cold]>120 &&
      Math.abs(shadow.data[right]-lit.data[right])<=2 && shadow.data[hot]===lit.data[hot],
      "an edge-on caster must attenuate only the occluded volume samples");
    const [far,inside,near]=["behind","overlap","ahead"].map(s=>
      PNG.sync.read(readFileSync(file("vfx-volume-"+s))).data[cold-2]);
    assert.ok(far+5<inside && inside+5<near,"incorrect attenuation between bounded volume graphs");
    assert.ok(Math.abs(local.data[cold]-lit.data[cold])<4 && local.data[hot]===lit.data[hot],
      "lightsNode selects a point light outside the scene");
    // A point light still contributes a primary specular highlight without the volume.
    assert.ok(lit.data[cold]>dark.data[cold]+100 && skip.data[cold]===dark.data[cold],
      "scatter lit / skipped / dark "+[lit.data[cold],skip.data[cold],dark.data[cold]]);
    assert.ok(lit.data[hot]>160 && skip.data[hot]===lit.data[hot],"independent volume emission");
    assert.ok(cut.data[hot]>20 && cut.data[hot]<lit.data[hot]/2);
  }
  await runFixture("vfx-fields",/3D texture checks passed/);
  equivalent("vfx-fields-green","vfx-fields-back");
  equivalent("vfx-fields-empty","vfx-fields-pending");
  equivalent("vfx-fields-green","vfx-fields-restore");
  {
    const rgb=(name:string,x:number,y=200)=>{
      const p=PNG.sync.read(readFileSync(file("vfx-fields-"+name)));
      const start=4*(p.width*y+x);
      return [p.data[start],p.data[start+1],p.data[start+2]] as number[];
    };
    const r=rgb("green",160);
    assert.ok(r[0]>175 && r[0]<210 && r[1]+r[2]===0,"one half of the 3D field is occupied");
    assert.deepEqual(rgb("ready",160),r);
    const a=rgb("green",480), b=rgb("red",480);
    const swapped=rgb("swap",480);
    assert.ok(swapped[0]+swapped[1]===0 && swapped[2]>230,"texture3D uniform swap");
    assert.ok(a[0]===0 && a[1]>230 && b[0]>230 && b[1]===0 && a[2]===b[2],"3D storage updates");
    assert.ok(rgb("one",480,134)[2]-rgb("one",480,266)[2]>150,"volume Y gradient");
    assert.deepEqual(rgb("one",480),a);
    assert.deepEqual(rgb("one",160),[0,0,0]);
    assert.deepEqual(rgb("empty",480),[0,0,0]);
  }
  await runFixture("light-grid", /light grid checks passed/);
  await runFixture("hit-lighting",/hit lighting checks passed/);
  {
    const pick=(name:string)=>{
      const p=PNG.sync.read(readFileSync(file("hit-light-"+name)));
      return (x:number,y=100)=>{
        const start=4*(y*p.width+x);
        return [...p.data.subarray(start,start+3)];
      };
    };
    equivalent("hit-light-holes","hit-light-restored");
    const holes=pick("holes"), raw=pick("raw"), moved=pick("moved"), clipped=pick("prepass");
    for(const [i,x] of [106,320,534].entries()){
      for(const dx of [-58,0,58]) for(const y of [140,205,260]){
        const original=raw(640-x-dx,y);
        assert.ok(holes(x+dx,y).every((v,k)=>Math.abs(v-original[k])<8),"discard at "+[x+dx,y]);
      }
      assert.ok(holes(x,205)[i]>245 && moved(x,205)[i]===0 && moved(x-58,205)[i]>245,"animated discard");
      assert.ok(clipped(x,140)[i]>245 && clipped(x,205)[i]===0,"normal-pass discard");
    }
    const lit=pick("lit"), gain=pick("gain"), area=pick("area");
    const direct=pick("direct"), narrow=pick("narrow"), back=pick("back");
    const [dim,soon,bright]=["dim","soon","bright"].map(name=>pick("private-"+name)(106)[0]) as [number,number,number];
    assert.ok(bright-dim>40 && Math.abs(soon-bright)<8,"a changed light of one material in a reflection "+[dim,soon,bright]);
    for(const x of [106,320,534]) for(const y of [100,300]){
      const ref=direct(640-x,y);
      assert.ok(lit(x,y).every((v,k)=>Math.abs(v-ref[k])<9),"direct versus mirrored light at "+[x,y]);
    }
    assert.ok(lit(106)[0]-lit(158,120)[0]>35,"post-lighting UVs");
    assert.ok(gain(106)[2]-lit(106)[2]>90 && gain(320)[2]-lit(320)[2]>80,"lit and unlit output gains");
    assert.ok(gain(534)[0]-lit(534)[0]>110 && lit(534)[2]-gain(534)[2]>100,"post-lighting alpha");
    assert.deepEqual(area(106),[0,0,0]);
    assert.deepEqual(area(320),gain(320));
    assert.deepEqual(area(106,300),gain(106,300));
    assert.deepEqual(area(534,300),[0,0,0]);
    for(const x of [106,320]){
      assert.ok(area(x,300)[0]-narrow(x,300)[0]>85 && narrow(x,300)[0]>20,"rectangle size");
      assert.deepEqual(back(x,300),[0,0,0]);
    }
  }
  await runFixture("thin-shadow", /thin shadow checks passed/);
  for (const lights of [2, 4]) {
    for (const scale of [1, 0.5]) {
      const shot = PNG.sync.read(readFileSync(file("thin-" + lights + "-" + scale)));
      const lit = (x: number, channel: number) => {
        const i = (200 * shot.width + x) * 4 + channel;
        return shot.data[i]! > 80;
      };
      // One-pixel receivers with a different normal, a floating strip and
      // a shadow in a second array layer. Do not borrow the wall's shadow.
      for (const x of [241, 297, 399]) {
        assert.equal(lit(x, 0), x !== 241);
        assert.equal(lit(x, 1), x !== 399);
        assert.equal(lit(x, 2), lights === 4 && x !== 241);
      }
    }
  }
  await runFixture("reflected-light", /reflected light checks passed/);
  {
    function mean(name: string, channel = 0) {
      const image = PNG.sync.read(readFileSync(file("reflected-" + name)));
      let sum = 0;
      for (let i = channel; i < image.data.length; i += 4) sum += image.data[i]!;
      return sum / (image.width * image.height);
    }
    // A mirror, a red card, and the sky. Neither single-segment budget
    // can deliver the full path. Blocking the sky must still take effect.
    const red = mean("budget-22");
    assert.ok(red > 80 && red > 2 * mean("budget-22", 1));
    assert.ok(mean("budget-12") < 5 && mean("budget-21") < 5);
    assert.ok(mean("metal") > 2 * Math.max(mean("sheltered"), mean("dim")));
    // The rays reach the radiance cache in another order each time.
    equivalent("reflected-metal", "reflected-restored", 0.001, 4);
    // In the reverse scene a white wall receives colour from the metal.
    assert.ok(mean("white-2") > mean("white-1") + 40);
    assert.ok(Math.abs(mean("white-probes") / mean("white-2") - 1) < 0.15);
    // The rough metal sends back as much light, but spreads it.
    assert.ok(mean("white-2") > mean("white-rough") + 4);
    assert.ok(mean("white-rough") > mean("white-rough", 1) + 20);
    assert.ok(Math.abs(mean("white-open") - mean("white-open", 1)) < 1);
  }
  await runFixture("extra-shadows", /extra shadow checks passed/);
  for (const scale of ["full", "half"]) {
    const read = (name: string) => PNG.sync.read(readFileSync(file("shadows-" + scale + "-" + name)));
    const pixel = (shot: PNG, x: number, channel: number) => {
      const i = Math.floor((x + 3.2) * shot.width / 6.4);
      return shot.data[(Math.floor(shot.height / 2) * shot.width + i) * 4 + channel]!;
    };
    const all = read("all"), four = read("four"), three = read("three");
    assert.deepEqual(read("back").data, all.data, scale + " shadow array after 11 → 4 → 3 → 11 lights");
    // Unshadowed red fill. The fourth (green) and eleventh (blue) lights
    // project the card onto different parts of the same receiver.
    for (const image of [all, four, three])
      for (const x of [-2.2, 0, 0.9]) assert.ok(pixel(image, x, 0) > 120, scale + " red fill");
    assert.ok(pixel(three, 0, 1) < 5 && pixel(four, 0, 1) > 130, scale + " fourth light");
    assert.ok(pixel(four, 0.9, 1) < 5 && pixel(all, 0.9, 1) < 5 && pixel(all, 0.9, 2) > 130);
    assert.ok(pixel(four, 0, 2) < 5 && pixel(all, -2.2, 2) < 5 && pixel(all, -2.2, 1) > 130);
    const half = pixel(read("strength"), -2.2, 2);
    const clear = pixel(read("layers"), -2.2, 2);
    assert.ok(half > 80 && half + 25 < clear && clear > 145, scale + " shadow intensity and layers");
  }
  await runFixture("path-budget",/path budget checks passed/);
  {
    const pick=(name:string,right:boolean)=>{
      const p=PNG.sync.read(readFileSync(file("budget-"+name)));
      const i=4*(Math.floor(p.width*(right ? .75 : .25))+Math.floor(p.height/2)*p.width);
      return [...p.data.subarray(i,i+3)];
    };
    equivalent("budget-6-6","budget-12-12");
    assert.deepEqual(pick("1-2",true),pick("6-2",true));
    assert.deepEqual(pick("6-2",false),pick("6-6",false));
    assert.deepEqual(pick("1-6",true),pick("6-6",true));
    assert.ok(pick("6-6",false)[0]-pick("1-2",false)[0]>70,"missing layers");
    const blue=pick("6-2",true)[2];
    assert.ok(blue>160 && blue-pick("6-6",true)[2]>35,"refraction limit lost background or attenuation");
  }
  await runFixture("vertex-stack",/vertex stack checks passed/);
  await runFixture("placed-history",/placed history checks passed/);
  for (const [prefix,poses] of [["stack-",2],["stack-instanced-",4],["stack-prefix-",5],
    ["stack-morph-",3],["stack-groups-",3]] as const) {
    for (let i=0;i<poses;i++) {
      equivalent(prefix+"raw"+i,prefix+"camera"+i);
      const reflected=PNG.sync.read(readFileSync(file(prefix+"mirror"+i)));
      const baked=PNG.sync.read(readFileSync(file(prefix+"baked"+i)));
      assert.deepEqual([reflected.width,reflected.height],[baked.width,baked.height]);
      // Allow a few pixels exactly on a triangle edge. Morph and skin
      // transforms use JS doubles on the reference and f32 on the device.
      let changed=0;
      for(let k=0;k<reflected.data.length;k+=4) {
        if ([0,1,2].some(c=>Math.abs(reflected.data[k+c]-baked.data[k+c])>2)) changed++;
      }
      assert.ok(changed<12,prefix+i+" vs baked "+changed);
    }
    compare(prefix+"mirror0",prefix+"mirror1");
  }
  await runFixture("skin-motion",/skin motion checks passed/);
  for (let i=0;i<3;i++) equivalent("skin-mirror"+i,"skin-baked"+i);
  compare("skin-mirror0","skin-mirror1");
  {
    const vertex = join(out, "test/vertex-refit.js");
    for (const [mode, policy] of [["build", "build"], ["blas", "update"]]) {
      await build({
        entryPoints: [join(root, "webgpu/sample/vertex-refit-test.ts")],
        define: { __THREERT_SHOT_DIR__: JSON.stringify(join(out, "test")), __THREERT_POLICY__: JSON.stringify(policy) },
        format: "iife", target: "es2022", bundle: true, outfile: vertex,
      });
      const result = run(["--script", vertex], true, { THREERT_RT_UPDATE: mode });
      assert.ok(result.includes("vertex refit checks passed " + policy));
    }
    for (const name of ["first", "moving", "short", "partial", "spread", "none", "none-all"])
      equivalent("vertex-build-" + name, "vertex-update-" + name);
    compare("vertex-update-first", "vertex-update-moving");
    for (const name of ["none", "none-all"]) equivalent("vertex-update-" + name, "vertex-update-" + name.replace("none", "kept"));
    compare("vertex-update-none", "vertex-update-none-all");

    // Same camera, rays and poses, including off-screen actors, restarts,
    // simultaneous hide/show and same-size index edits.
    const script = join(out,"test/refit.js");
    let reference: RefitFrame[] = [];
    for (const mode of ["build","blas"]) {
      const shots=join(out,"test","refit-"+mode);
      mkdirSync(shots,{recursive:true});
      const settings={count:10,frames:76,scenario:"events",shots};
      await build({entryPoints:[join(root,"webgpu/sample/refit-test.ts")],outfile:script,bundle:true,
        format:"iife",target:"es2022",define:{__THREERT_REFIT__:JSON.stringify(settings)}});
      const result=run(["--script",script,"--fps","1000"],true,{THREERT_RT_UPDATE:mode});
      const samples:RefitFrame[]=JSON.parse(result.match(/\[log\] refit (\[.*\])/)![1]);
      verifyRefit("events",samples,mode,10);
      if(mode==="build") { reference=samples; continue; }
      assert.deepEqual(samples.map(s=>[s.i,s.triangles,s.vertices]),reference.map(s=>[s.i,s.triangles,s.vertices]));
      for(const {i} of samples) {
        const a=PNG.sync.read(readFileSync(file("refit-build/"+i)));
        const b=PNG.sync.read(readFileSync(file("refit-"+mode+"/"+i)));
        assert.deepEqual([a.width,a.height],[b.width,b.height]);
        let changed=0;
        for(let j=0;j<a.data.length;j+=4) {
          if(Math.max(...[0,1,2].map(k=>Math.abs(a.data[j+k]-b.data[j+k])))>2) changed++;
        }
        assert.ok(changed<12,"refit "+mode+" frame "+i+" changed "+changed+" pixels");
      }
    }
    compare("refit-build/0","refit-build/17");
    compare("refit-blas/46","refit-blas/53");
  }
  await runFixture("animated-surface",/animated surface checks passed/);
  for (const kind of ["shared","copies","absolute","single","resize"]) {
    const prefix="animated-"+kind+"-";
    for(let i=0;i<3;i++) {
      if (kind==="shared" || kind==="copies") equivalent(prefix+"raw"+i,prefix+"camera"+i);
      equivalent(prefix+"camera"+i,prefix+"reference"+i);
      equivalent(prefix+"mirror"+i,prefix+"baked"+i);
    }
    compare(prefix+"mirror0",prefix+"mirror1");
  }
  await runFixture("material-compat",/material compatibility checks passed/);
  {
    equivalent("compat-surface","compat-steady");
    equivalent("compat-surface","compat-custom-restored");
    compare("compat-surface","compat-normal-blend");
    equivalent("compat-edited","compat-gpu-wire");
    equivalent("compat-edited","compat-nonindexed-wire");
    const view = (name:string) => PNG.sync.read(readFileSync(file("compat-"+name)));
    const pixel = (p: PNG, x:number, y=0) => {
      const at = 4*(Math.floor((x/9+.5)*p.width) + Math.floor((.5-y/6)*p.height)*p.width);
      return [...p.data.subarray(at,at+3)];
    };
    const coverage = (p: PNG, x:number) => {
      let total=0, hit=0;
      for (let y=0;y<p.height;y++) for (let i=0;i<p.width;i++) {
        if (Math.abs((i/p.width-.5)*9-x)>=1.1 || Math.abs((.5-y/p.height)*6-1.5)>=1.1) continue;
        total++;
        if (p.data[4*(y*p.width+i)]>128) hit++;
      }
      return hit/total;
    };
    const surface=view("surface"), edited=view("edited"), direct=view("direct");
    assert.ok(Math.abs(coverage(surface,-3)-.34)<.035 && Math.abs(coverage(edited,-3)-.72)<.035,"alpha hash coverage");
    // Similar total coverage can hide dotted lines. Six grid cells
    // require seven continuous horizontal edges, including both borders.
    let rows=0;
    for(let y=0;y<surface.height/2;y++){
      let count=0;
      for(let x=231;x<=409;x++) if(surface.data[4*(y*surface.width+x)]>128) count++;
      if(count>=175) rows++;
    }
    assert.ok(rows>=7,"dotted or missing wire boundaries "+rows);
    const wire=coverage(surface,0);
    assert.ok(wire>.04 && wire<.2 && Math.abs(wire-coverage(direct,0))<.04,"wire edges "+wire);
    assert.ok(coverage(surface,3)<.001 && coverage(edited,3)>.999,"alpha-to-coverage threshold");
    for (const x of [-3,0,3]) {
      const expected=pixel(direct,-x,-1.5), actual=pixel(surface,x,-1.5);
      assert.ok(actual.every((c,i)=>Math.abs(c-expected[i])<9),"custom blend "+x+" "+actual+" vs "+expected);
    }
    for (const [name,left] of [["shared",true],["swapped",false]] as const) {
      const raw=view(name+"-direct"), reflected=view(name);
      for (const x of [-2,0,1,3]) {
        const expected=pixel(raw,-x);
        assert.ok(pixel(reflected,x).every((c,i)=>Math.abs(c-expected[i])<9),"shared material "+name+" "+x);
      }
      assert.ok(Math.max(...pixel(reflected,left?-2:1))<5 && Math.min(...pixel(reflected,left?1:-2))>235,"shadow mask "+name);
      assert.ok(pixel(reflected,left?0:3)[left?0:1]>235,"per-instance reference "+name);
    }
    const faded=view("faded"), disabled=view("disabled");
    assert.ok(pixel(faded,1).every(c=>c>172 && c<195) && pixel(faded,3)[2]>235,"shadow opacity and edited reference");
    assert.ok(Math.min(...pixel(disabled,1))>235,"disabled shadow receiver");
  }
  await runFixture("material-models",/material model checks passed/);
  {
    const delta=(a:number[],b:number[])=>Math.max(...a.map((v,c)=>Math.abs(v-b[c])));
    const panels=(state:string,count:number)=>{
      const base="models-"+state;
      const colors=(view:"direct"|"camera"|"mirror")=>{
        const mirror=view==="mirror";
        const p=PNG.sync.read(readFileSync(file(base+"-"+view)));
        return Array.from({length:9},(_,i)=>{
          // Turning the camera around reverses the columns.
          const x=Math.floor(((mirror?i%3:2-i%3)+.5)*p.width/3);
          const y=Math.floor((Math.floor(i/3)+.5)*p.height/3);
          const k=4*(x+y*p.width);
          return [...p.data.subarray(k,k+3)];
        });
      };
      const direct=colors("direct"),camera=colors("camera"),mirror=colors("mirror");
      // Allow for mirror reflectance and the traced gloss of a rough panel.
      for(let i=0;i<9;i++) assert.ok(delta(direct[i],camera[i])<=8,
        base+" panel "+i+" direct "+direct[i]+" traced "+camera[i]);
      for(let i=0;i<count;i++) assert.ok(delta(direct[i],mirror[i])<=8,
        base+" panel "+i+" direct "+direct[i]+" reflected "+mirror[i]);
      return mirror;
    };
    const red=panels("red",9),blue=panels("blue",9);
    for(let i=0;i<9;i++) assert.ok(delta(red[i],blue[i])>40,"stale model input on panel "+i);
    const before=panels("front",6),edited=panels("edited",6),back=panels("back",6);
    for(const i of [0,3,4]) assert.ok(delta(before[i],edited[i])>40,"map transform or shininess "+i);
    assert.ok(delta(edited[2],back[2])>30,"missing signed toon gradient");
    assert.ok(edited[5][0]<20 && back[5][0]>160,"missing SSS back light");
    for (const colors of [before,edited,back]) {
      assert.ok(delta(colors[7],[128,128,255])<10,"normal material must encode its view normal independently of lighting "+colors[7]);
    }
    assert.ok(Math.max(...before[6])<20 && before[8][1]>200,"screen-dependent fallback or ray override");
    const three=panels("three",9),four=panels("four",9);
    panels("restore",9);
    equivalent("models-three-mirror","models-restore-mirror");
    assert.ok(three[0][2]<5 && four[0][2]>125,"fourth scene light ignored on secondary hits");
    assert.ok(Math.max(...four[1])<5 && four[2][1]>125 && four[2][2]<5,"scene list replaced a local override");
  }
  await runFixture("early-draws",/early draws checks passed/);
  for (const path of ["frame","late","compile"]) equivalent("early-"+path,"early-control");
  compare("early-before","early-frame");
  equivalent("early-mirror-steady","early-mirror-first");
  equivalent("early-mirror-order","early-mirror-edit");
  compare("early-mirror-first","early-mirror-edit");
  await runFixture("depth-seed",/depth seed checks passed/);
  for (let i=0;i<12;i++) compare("seed-all"+i,"seed-all"+i+"-without",true);
  for (const odd of ["colour","offset","stencil","blend","hidden","callback","output","glow","bundle"])
    for (const i of [0,1]) compare("seed-"+odd+i,"seed-"+odd+i+"-without",true);
  await runFixture("material-scheduling", /material scheduling checks passed/);
  for (const step of ["start", "edit", "empty"]) {
    // Without room for its hits all rays are shaded where they were traced.
    equivalent("limited-" + step, "inline-" + step);
    for (const path of ["auto", "bins"]) equivalent(path + "-" + step, "inline-" + step, 0.01, 2, edges);
    // The queue also rounds the light of a ray to half floats.
    equivalent("multi-bins-" + step, "multi-inline-" + step, 0.05, 2, 50);
    equivalent("mixed-bins-" + step, "mixed-inline-" + step, 0.05, 2, 50);
  }
  compare("multi-bins-start", "multi-bins-edit");
  compare("multi-bins-edit", "multi-bins-empty");
  compare("bins-start", "bins-edit");
  compare("bins-edit", "bins-empty");
  await runFixture("physical",/physical checks passed/);
  equivalent("physical-constant","physical-node");
  // Only the scene with constants has a program, and with it a queue. Its glass ball shows the rounded directions.
  equivalent("physical-constant","physical-mapped",0.01,2,edges);
  equivalent("physical-detail","physical-detail-node",0.01,2,edges);
  // What a pixel covers of the second coordinates comes from the corners of the triangle, and is rounded in another way.
  equivalent("physical-relief-flat","physical-relief-uv1",0.01,2,edges);
  equivalent("physical-relief","physical-relief-both",0.01,2,edges);
  equivalent("physical-baked-tint","physical-instance-tint",0.01,2,edges);
  const plainFinish = PNG.sync.read(readFileSync(file("physical-flat")));
  const finish = PNG.sync.read(readFileSync(file("physical-constant")));
  // An equality check on two black images is meaningless. Require a
  // visible change in each lobe's own region when its controls are removed.
  const changes = Array<number>(8).fill(0);
  for (let y=0;y<finish.height;y++) for (let x=0;x<finish.width;x++) {
    const at = 4*(y*finish.width+x);
    const id = Math.floor(4*x/finish.width)+4*Math.floor(2*y/finish.height);
    if ([0,1,2].some(c=>Math.abs(finish.data[at+c]-plainFinish.data[at+c])>2)) changes[id]++;
  }
  assert.ok(changes.every(n=>n>100),"physical lobe changes "+JSON.stringify(changes));
  await runFixture("node-coverage",/node coverage checks passed/);
  for (const mode of ["reflection","camera","shadow"]) {
    const prefix = "cut-"+mode+"-";
    const baked = PNG.sync.read(readFileSync(file(prefix+"baked")));
    for (const label of ["mask","alpha"]) {
      const hit = PNG.sync.read(readFileSync(file(prefix+label)));
      let different = 0;
      for (let i=0;i<hit.data.length;i+=4) {
        if ([0,1,2].some(c=>Math.abs(hit.data[i+c]-baked.data[i+c])>2)) different++;
      }
      // At a threshold through a pixel center rasterization and a ray
      // need not include exactly the same edge.
      assert.ok(different <= hit.height,prefix+label+" edge error "+different);
    }
    compare(prefix+"mask",prefix+"edited");
    equivalent(prefix+"ink",prefix+"ink-reference");
    if (mode==="shadow") {
      for (const suffix of ["only","inverse","stencil"]) equivalent(prefix+"mask",prefix+suffix);
      const [r,g,b]=sampleRGB(prefix+"red",.7);
      assert.ok(r>170 && g<15 && b<15,"wrong castShadowNode tint "+[r,g,b]);
    } else {
      for(const suffix of ["only","stencil","red"]) equivalent(prefix+"whole",prefix+suffix);
      compare(prefix+"mask",prefix+"inverse");
    }
    if (mode !== "camera") equivalent(prefix+"sheet",prefix+"sheet-baked");
  }
  await runFixture("bad-programs",/bad program checks passed/);
  for (const name of ["unlit","lit","cutout","vertices","shadow","particles","volume","light"]) {
    for (const path of ["draw","prepared","background"]) equivalent("bad-"+name+"-"+path,"bad-"+name+"-reference");
  }
  equivalent("bad-front-draw","bad-front-reference");
  await runFixture("wgsl-textures",/handed texture checks passed/);
  for (const name of ["read","texel","offset","gradient","nested","layout","volume","cube","vertices","gathered"]) {
    equivalent("wgsl-"+name,"wgsl-"+name+"-direct");
  }
  await runFixture("storage-buffers",/storage buffer checks passed/);
  for (const name of ["writable","nested","members","frames","matrices","columns","loop","eight","instances","swapped","particles"]) {
    equivalent("stored-"+name,"stored-"+name+"-plain");
  }
  await runFixture("hit-textures", /hit texture checks passed/);
  for (const name of ["layers", "layers-loaded", "layers-gathered", "layers-far", "layers-level", "layers-shifted", "layers-drawn", "integers",
    "integers-volume", "depths", "depths-compared", "depths-gathered", "depths-cube", "gathered", "written", "stored", "drawn", "floats", "functions",
    "holes", "swapped"]) {
    equivalent("hit-" + name, "hit-" + name + "-plain");
  }
  // (On some GPUs single pixels of particles lose a channel, at random. A wrong layer would change most of the 290,000 values.)
  equivalent("hit-particles", "hit-particles-plain", 4, 2, 30_000);
  await runFixture("texture-levels", /texture level checks passed/);
  // On the left the camera sees a panel, on the right a mirror shows one like it. A quarter of a level is the least step.
  for (const name of ["far", "far-perspective", "far-nearest", "far-nearest-perspective", "seam", "seam-perspective", "seam-mirrored",
    "seam-mirrored-perspective", "leaning", "cutout", "sheet", "nodes", "nodes-perspective",
    "nodes-cutout", "nodes-cutout-own", "nodes-cutout-leaning", "nodes-sheet", "nodes-sheet-own", "uneven", "uneven-perspective", "posed",
    "posed-perspective", "distant", "distant-perspective", "distant-cutout", "distant-posed", "distant-posed-perspective", "second", "second-perspective", "second-leaning", "second-cutout", "second-nodes", "second-nodes-perspective",
    "second-uneven", "second-uneven-perspective", "second-posed", "second-bump", "second-bump-perspective", "sprite", "sprite-perspective",
    "sprite-map", "sprite-sheet", "sprite-sheet-perspective", "points", "levels", "levels-perspective", "levels-perspective-enlarged",
    // Only with a table for all textures.
    ...existsSync(file("levels-crowd")) ? ["crowd", "crowd-perspective"] : []]) {
    const shot = PNG.sync.read(readFileSync(file("levels-" + name))), unit = Math.floor(shot.width / 6.4);
    let difference = 0, detail = 0, count = 0;
    for (let y = Math.round(shot.height / 2 - 1.1 * unit); y < shot.height / 2 + 1.1 * unit; y++) {
      for (let x = Math.round(0.6 * unit); x < 2.8 * unit; x++) for (let c = 0; c < 3; c++, count++) {
        const at = 4 * (y * shot.width + x) + c;
        difference += Math.abs(shot.data[at]! - shot.data[at + 4 * Math.round(3 * unit)]!);
        detail += shot.data[at]!;
      }
    }
    assert.ok(detail / count > 5, name + " panel is black");
    assert.ok(difference / count < 6, `${name} looks different in a mirror: ${(difference / count).toFixed(2)}`);
  }
  await runFixture("visible-triangles", /visible triangles checks passed/);
  // A ray and the raster can disagree about a pixel on an edge.
  for (const name of ["seen", "chunks"]) equivalent("visible-all", "visible-" + name, 0.02, 255);
  await runFixture("copies-in-view", /copies in view checks passed/);
  equivalent("copies-whole", "copies-view");
  await runFixture("one-sided", /one-sided checks passed/);
  for (const name of ["mirror", "queue", "occlusion", "coarse", "probes"]) {
    const probes = name === "probes", none = `sides-${name === "queue" ? "mirror" : name}-none`;
    // The world probes see hidden sides as black.
    equivalent(none, `sides-${name}-hidden`, probes ? 1 : 0.01, probes ? 8 : 2);
    equivalent(`sides-${name}-both`, `sides-${name}-shown`, probes ? 0.1 : 0.01, 2);
    compare(none, `sides-${name}-shown`);
  }
  await runFixture("outlines", /outline checks passed/);
  for (let i = 0; i < 2; i++) equivalent(`outlines-by-hand-${i}`, `outlines-found-${i}`, 0.01, 2);
  await runFixture("batched-mesh", /batched mesh checks passed/);
  // The pixels on an edge can go to the other side of it.
  for (let step = 0; step < 6; step++) equivalent(`batched-meshes-${step}`, `batched-batch-${step}`, 0.01, 255);
  compare("batched-batch-5", "batched-untraced");
  for (let step = 0; step < 5; step++) equivalent(`batched-fade-meshes-${step}`, `batched-fade-batch-${step}`);
  // Every object has a history of its own, whatever the order of the draws. With that of another it leaves stripes.
  equivalent("batched-moving-meshes", "batched-moving-batch", 0.15, 255);
  await runFixture("batched-vertices", /batched vertices checks passed/);
  for (let step = 0; step < 7; step++) equivalent(`batched-vertices-copies-${step}`, `batched-vertices-batch-${step}`, 0.01, 255);
  equivalent("batched-vertices-plain", "batched-vertices-still", 0.01, 255);
  // The noise of two runs differs by as much, and a history without the motion of the vertices by four times that.
  equivalent("batched-vertices-moving-copies", "batched-vertices-moving-batch", 0.25, 255);
  await runFixture("gpu-vertices", /gpu vertices checks passed/);
  // Two of the sheets have rounded normals, so that a few rays go another way.
  for (let step = 0; step < 4; step++) equivalent(`gpu-vertices-cpu-${step}`, `gpu-vertices-gpu-${step}`, 0.03, 255);
  await runFixture("vertex-node", /vertex node checks passed/);
  for (let step = 0; step < 4; step++) equivalent(`vertex-node-cpu-${step}`, `vertex-node-gpu-${step}`, 0.05, 255);
  await runFixture("program-names",/program name checks passed/);
  equivalent("names-written","names-direct");
  await runFixture("local-values",/local value checks passed/);
  // A bias and a sine round differently from one GPU to the next, by one level of 255.
  equivalent("local-written","local-direct",0.02);
  await runFixture("volume",/volume checks passed/);
  for (const label of ["box","clipped","linear","exp","split","box-split"]) {
    equivalent("volume-"+label,"volume-reference");
  }
  for(const label of ["near","far","overlap","coincident"]) {
    const shot="volume-"+label;
    equivalent(shot,shot+"-reorder");
    equivalent(shot,shot+"-baked");
    equivalent(shot+"-camera",shot+"-camera-baked");
  }
  equivalent("volume-glass","volume-glass-baked");
  equivalent("volume-fog-glass","volume-fog-baked");
  equivalent("volume-glass-hidden","volume-empty");
  compare("volume-glass-alpha","volume-glass-hidden");
  compare("volume-mono","volume-dispersion");
  for (const [a,b] of [["volume-camera","volume-reference"],["volume-sphere-camera","volume-sphere"]]) {
    const x = PNG.sync.read(readFileSync(file(a))), y = PNG.sync.read(readFileSync(file(b)));
    // The camera path is outside the mirror's Fresnel response. A small
    // brightness difference and subpixel sphere rim shifts are expected.
    let err = 0;
    for (let i=0;i<x.data.length;i++) err += Math.abs(x.data[i]-y.data[i]);
    assert.ok(err < x.data.length*1.8,a+" camera vs reflected volume");
  }
  await runFixture("attributes",/attribute checks passed/);
  equivalent("attribute-inputs","attribute-baked");
  equivalent("attribute-inputs","attribute-steady");
  equivalent("attribute-dynamic","attribute-reference");
  compare("attribute-inputs","attribute-dynamic");
  const materialTest = join(out, "test/materials.js");
  await build({
    entryPoints: [join(root, "webgpu/sample/materials-test.ts")],
    define: { __THREERT_SHOT_DIR__: JSON.stringify(join(out,"test")) },
    format: "iife", target: "es2022", bundle: true, outfile: materialTest,
  });
  const materialLog = run(["--script", materialTest], true);
  assert.match(materialLog, /material checks passed/);
  for (const name of ["mirror", "shadow", "ambient", "diffuse", "nonindexed"]) {
    // Mask filtering and subpixel coverage can move a silhouette slightly.
    // Compare against physically trimmed meshes, including the lower half.
    const a = PNG.sync.read(readFileSync(file("material-" + name)));
    const b = PNG.sync.read(readFileSync(file("material-" + name + "-split")));
    assert.equal(a.data.length, b.data.length);
    let changed = 0, sum = 0;
    for (let i = 0; i < a.data.length; i += 4) {
      const gap = Math.max(...[0,1,2].map(c => Math.abs(a.data[i+c] - b.data[i+c])));
      sum += gap;
      changed += Number(gap > 2);
    }
    console.log("[hybrid] material vs split", name, changed, sum * 4 / a.data.length);
    assert.ok(changed < a.width * a.height * 0.005 && sum < a.width * a.height * 0.2, name);
  }
  compare("material-before", "material-restored", true);
  compare("material-before", "material-faded");
  compare("material-before", "material-clipped");
  const colorAt = (name: string, y: number, x = 320) => {
    const { width, data } = PNG.sync.read(readFileSync(file("material-" + name)));
    const start = (width*y + x) * 4;
    return Array.from(data.subarray(start, start + 3) as Uint8Array);
  };
  const faces = [[1,0,0],[0,1,1],[0,1,0],[1,0,1],[0,0,1],[1,1,0],[1,0,1],[0,1,0]];
  for (const [i, expected] of faces.entries()) {
    const name = i < 6 ? "cube"+i : i === 6 ? "mip" : "probe-update";
    // Upper pixel goes through Three, lower pixel through the hardware hit.
    for (const y of [150,273]) assert.deepEqual(colorAt(name,y).map(x => Number(x>150)), expected, name);
  }
  assert.ok(colorAt("coated",273)[1] > colorAt("bare",273)[1] + 70);
  assert.deepEqual(colorAt("coated",273), colorAt("screen",273));
  assert.notDeepEqual(colorAt("coated",150), colorAt("screen",150));
  const label = (name: string, x: number) => colorAt(name,273,x);
  assert.ok(label("label",270)[0] > 200 && label("label",370)[2] > 200);
  assert.ok(label("blend",370).every(c => c > 120 && c < 210));
  assert.ok(label("separated",370)[0] > 200 && colorAt("separated",150,370)[0] < 10);
  assert.ok(label("moved",270)[2] > 200 && label("moved",370)[0] > 200);
  assert.ok(label("over",270)[2] < 10 && label("under",270)[2] > 200);

  const reflectionTest = join(out, "test/reflections.js");
  const cases = ["cold","warm","tinted","cyan","outside","right","far","hidden","vertex","scroll"];
  const variants = ["hardware","screen-first","hit-reuse"];
  for (const mode of variants) for (const name of cases) {
    const path = file(mode + "-" + name);
    if (existsSync(path)) unlinkSync(path);
  }
  await build({
    entryPoints: [join(root, "webgpu/sample/reflections-test.ts")],
    define: { __THREERT_SHOT_DIR__: JSON.stringify(join(out,"test")) },
    format: "iife", target: "es2022", bundle: true, outfile: reflectionTest,
  });
  assert.match(run(["--script", reflectionTest], true), /reflection checks passed/);
  // Unlit constant colors should agree even on the frame that the
  // source changes or leaves the frustum. Interior hits are asserted on GPU.
  for (const mode of variants.slice(1)) for (const name of cases) {
    equivalent(mode + "-" + name, "hardware-" + name);
  }
  compare("hardware-outside", "hardware-hidden");
  compare("hardware-warm", "hardware-cyan");
  compare("hardware-vertex", "hardware-scroll");

  function reflectionError(a: PNG, b: PNG, green = true) {
    assert.equal(a.width, b.width);
    assert.equal(a.height, b.height);
    let sum = 0, count = 0;
    for (let y = 20; y < a.height - 20; y++) for (let x = 20; x < a.width - 20; x++) {
      const i = 4 * (y * a.width + x);
      sum += Math.max(Math.abs(a.data[i] - b.data[i]), green ? Math.abs(a.data[i+1] - b.data[i+1]) : 0,
        Math.abs(a.data[i+2] - b.data[i+2]));
      count++;
    }
    return sum / count;
  }
  await runFixture("pose-history",/pose history checks passed/);
  for (const kind of ["bone","morph","instance"]) for (let i=0;i<6;i++) {
    const a=PNG.sync.read(readFileSync(file("pose-"+kind+i)));
    const b=PNG.sync.read(readFileSync(file("pose-rigid"+i)));
    let peak=0;
    for(let k=0;k<a.data.length;k++) peak=Math.max(peak,Math.abs(a.data[k]-b.data[k]));
    // Rounding a half-float motion vector can address an adjacent gradient
    // texel. A bright silhouette or a repeated offset after stopping cannot.
    assert.ok(peak<=8 && reflectionError(a,b)<.02,"deformed reprojection "+kind+i+" peak "+peak);
    if (i===2 || i===3) equivalent("pose-"+kind+i,"pose-rigid"+i);
  }
  await runFixture("emitter-ranking", /emitter ranking checks passed/);
  const reflectedLog = await runFixture("history-motion",/reflection motion checks passed/);
  for (const method of ["sobol","adaptive"]) {
    const image=(name:string)=>PNG.sync.read(readFileSync(file(`motion-${method}-${name}`)));
    const error=(a:PNG,b:PNG)=>reflectionError(a,b,false);
    const reference=image("reference");
    const cold=error(image("cold"),reference), edit=error(image("edit"),reference);
    const stable=error(image("still"),image("steady")), late=error(image("late"),reference), stale=error(image("still"),reference);
    console.log("[hybrid] reflected animation",method,{stale,cold,edit,late,stable});
    // Beside an edge, some of the past fits the surroundings for a few frames. A sharp mirror has little noise of its own, so
    // that is measured against the past itself.
    assert.ok(cold>0 && edit<stale*.4 && late<cold+stale*.05 && stable<cold*.3,"stale reflection or loss of temporal stability");
  }
  await runFixture("reflection-history", /reflection history checks passed/);
  const linear = (v: number) => v <= 10 ? v / (255 * 12.92) : ((v / 255 + 0.055) / 1.055) ** 2.4;
  // Integrate the whole lobe in linear space. A single bright pixel or a
  // vanishing reflection must not pass just because the image is stable.
  const reflectedEnergy = (name: string) => {
    const { data } = PNG.sync.read(readFileSync(file("emitter-" + name)));
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) sum += linear(data[i]);
    return sum;
  };
  const visibleEnergy = reflectedEnergy("visible"), referenceEnergy = reflectedEnergy("reference");
  assert.ok(referenceEnergy > 1 && Math.abs(visibleEnergy / referenceEnergy - 1) < 0.4,
    "small emitter reflection energy " + visibleEnergy + " vs " + referenceEnergy);
  assert.ok(reflectedEnergy("blocked") < 0.01 * referenceEnergy, "occluded emitter leaked through a blocker");
  if (reflectedLog.includes("emitter grid captured")) {
    const single = reflectedEnergy("single");
    const cells = (frame: number) => {
      const { data, width, height } = PNG.sync.read(readFileSync(file("emitter-grid-" + frame)));
      const energy = Array<number>(32).fill(0);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++)
        energy[8 * Math.floor(4*y/height) + Math.floor(8*x/width)] += linear(data[4 * (y*width + x)]);
      return energy;
    };
    const a = cells(28), b = cells(31);
    // Every cell should retain a comparable lobe. Aggregate brightness
    // alone cannot distinguish a stable bank from a few noisy highlights.
    assert.ok(single > 1 && [...a, ...b].every(v => v > 0.45 * single && v < 1.6 * single),
      "lost a reflected light " + JSON.stringify({ single, a, b }));
    assert.ok(a.every((v, i) => Math.abs(v - b[i]) < 0.3 * single), "unstable reflection after emitter changes");
    assert.ok(reflectedEnergy("grid-blocked") < 0.01 * single, "stale reflection behind a blocker");
    for (const grid of ["one-ray", "one-ray-full"]) {
      const oneRay = reflectedEnergy(grid) / 32;
      assert.ok(oneRay > 0.8 * single && oneRay < 1.2 * single,
        grid + " reflection energy " + oneRay + " vs " + single);
    }
    const queued = reflectedEnergy("one-ray-queue") / reflectedEnergy("one-ray");
    assert.ok(Math.abs(queued - 1) < 0.02, "a queue changes the light of the lamps by " + queued);
    for (const frame of [11, 25, 35]) {
      const merged = reflectedEnergy("merged-" + frame);
      const copies = reflectedEnergy("instanced-" + frame);
      assert.ok(merged > 0.5 * 32 * single && Math.abs(copies / merged - 1) < 0.15,
        "reflection changed with batching at " + frame + " (" + merged + " vs " + copies + ")");
    }
  }
  await runFixture("history-reprojection", /mirror reprojection checks passed/);
  compare("reproject-ref-1", "reproject-ref-4");
  for (const method of ["sobol", "adaptive"]) for (const scale of ["full", "half"]) {
    const load = (name: string) => PNG.sync.read(readFileSync(file("reproject-" + name)));
    const frame = (i: number | string) => load(`${method}-${scale}-${i}`);
    // Balance subpixel stability against over-blurring and trails when
    // moving the camera, replacing the occluder and revealing the poster.
    const moving = [1, 4, 7].map(i => reflectionError(frame(i), load("ref-" + i)));
    const stable = reflectionError(frame(-1), frame(0));
    const reset = reflectionError(frame("reset"), load("ref-7"));
    console.log("[hybrid] moving mirror", method, scale, { moving, stable, reset });
    assert.ok(reset > 0 && stable < 5 && Math.max(...moving) < reset * 1.3 &&
      moving.reduce((sum, v) => sum + v) / moving.length < (scale === "full" ? 23 : 32),
      "mirror reprojection lost detail, ghosted or became unstable");
  }
  await runFixture("radiance", /radiance checks passed/);
  await runFixture("probes", /probes checks passed/);
  await runFixture("light-volume", /light volume checks passed/);
  await runFixture("own-sky", /own sky checks passed/);
  await runFixture("own-environment", /own environment checks passed/);
  await runFixture("ray-limits", /ray limit checks passed/);
  await runFixture("volumetric-fog", /volumetric fog checks passed/);
  await runFixture("reconstruction", /reconstruction checks passed/);
  await runFixture("ray-grid", /ray grid checks passed/);
  equivalent("grid-1-1", "grid-1-0.5");
  equivalent("grid-0.5-1", "grid-0.5-0.5");
  compare("grid-1-1", "grid-0.5-0.5");
  const samplingTest = join(out, "test/sampling.js");
  for (const name of ["cold", "split", "reset", "warm", "outside", "gone", "packed-green", "packed-blue", "direct-blue", "node-blue", "partial-orange",
      "glossy-0","glossy-1","glossy-12","glossy-13","glossy-shared-12","glossy-shared-13","glossy-reference","glossy-dark","glossy-off"]) {
    const path = file("sampling-" + name);
    if (existsSync(path)) unlinkSync(path);
  }
  await build({
    entryPoints: [join(root, "webgpu/sample/sampling-test.ts")],
    define: { __THREERT_SHOT_DIR__: JSON.stringify(join(out, "test")) },
    format: "iife", target: "es2022", bundle: true, outfile: samplingTest,
  });
  assert.match(run(["--script", samplingTest], true), /sampling checks passed/);
  compare("sampling-cold", "sampling-reset", true);
  compare("sampling-cold", "sampling-split", true);
  // A bright box leaves the frustum but still reflects in the floor.
  // On deletion, even a very dim lingering outline is a regression.
  function lit(name: string, threshold: number) {
    const { data, width, height } = PNG.sync.read(readFileSync(file("sampling-" + name)));
    const counts = [0, 0];
    for (let i = 0; i < data.length; i += 4) {
      if (Math.max(data[i], data[i+1], data[i+2]) > threshold) counts[+(i >= 2 * width * height)]++;
    }
    return counts;
  }
  const warm = lit("warm", 80), outside = lit("outside", 80);
  assert.ok(warm[0] > 1000 && warm[1] > 1000 && !outside[0] && outside[1] > 1000, "off-screen mirror");
  assert.deepEqual(lit("gone", 2), [0, 0], "ghost on mirror after deletion");
  const mirror = PNG.sync.read(readFileSync(file("sampling-outside")));
  let orange = 0;
  for (let i = 0; i < mirror.data.length; i += 4) {
    const [r, g, b] = mirror.data.subarray(i, i + 3);
    if (r > 80 && r > g + 45 && g > b + 8) orange++;
  }
  assert.ok(orange > 900, "offscreen hit lost vertex colour");
  for (const name of ["packed-green","packed-blue","direct-blue","node-blue"]) {
    const {data} = PNG.sync.read(readFileSync(file("sampling-" + name)));
    const c = name.endsWith("blue") ? 2 : 1;
    let matched = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i+c] > 80 && data[i+c] > Math.max(data[i],data[i+3-c]) + 45) matched++;
    }
    assert.ok(matched > 900, name + " lost reflected texture");
  }

  // The box is above the frustum. Measure its orange reflection in the
  // lower half of the image using the same GPU for the 64-sample reference.
  const glossy = (n: number | string) => PNG.sync.read(readFileSync(file("sampling-glossy-" + n)));
  type Image = ReturnType<typeof glossy>;
  const redError = (a: Image, b: Image) => {
    let sum = 0;
    const start = Math.floor(a.height / 2) * a.width;
    for (let i=start * 4; i<a.data.length; i+=4) sum += Math.abs(a.data[i] - b.data[i]);
    return sum / (a.width * a.height - start);
  };
  const coldGloss = glossy(0), warmGloss = glossy(13), referenceGloss = glossy("reference");
  const initial = redError(coldGloss,glossy(1)), settled = redError(glossy(12),warmGloss);
  const noisy = redError(coldGloss,referenceGloss), filtered = redError(warmGloss,referenceGloss);
  console.log("[hybrid] glossy temporal change",initial,settled,"reference error",noisy,filtered);
  const shared = glossy("shared-13");
  console.log("[hybrid] temporal change without the filter",redError(glossy("shared-12"),shared),
    "reference error",redError(shared,referenceGloss));
  // Against the noise of a single frame. The change between the first two is no measure of it: a better start makes that smaller.
  assert.ok(initial > 1 && settled < noisy * 0.4, "rough reflection did not stabilize");
  assert.ok(noisy > 1 && filtered < noisy * 0.75, "lost energy or detail in rough reflection");
  for (const name of ["glossy-dark","glossy-off"]) {
    assert.deepEqual(lit(name,2),[0,0],"residual light after source went dark");
  }

  const partial = PNG.sync.read(readFileSync(file("sampling-partial-orange")));
  let tinted = 0;
  for (let i = 0; i < partial.data.length; i += 4) {
    const [r,g,b] = partial.data.subarray(i,i+3);
    if (r > 80 && r > g + 45 && g > b + 8) tinted++;
  }
  assert.ok(tinted > 900, "unsupported pixel-space slot altered the remaining TSL channels");

  const views = join(out, "test/hdr-views.js");
  writeFileSync(views, await bundleHybridEntry(join(root, "webgpu/tests/entries/hdr-views.ts"),
    { defaults: { quality: "low", upscaler: "off" } }));
  const logViews = run(["--script", views, "--frames", "7", "--shot", file("hdr-views")], true);
  assert.ok(readings(logViews).every(f => f.active && f.renderWidth === 320 && f.renderHeight === 200),
    "only the flagged full-size HDR view should be traced");
  const viewRaster = run(["--script", views, "--frames", "7", "--mode", "raster"], true);
  const viewFallback = run(["--script", views, "--frames", "7"], false);
  for (const log of [logViews, viewRaster, viewFallback]) {
    const allocations = [...log.matchAll(/view buffers (\d+) (\d+)/g)].map(m => +m[2]);
    assert.equal(allocations.length, 7, log);
    assert.ok(allocations[0] > 0 && allocations.slice(-3).every(v => v === 0),
      "switching between mirror and main view recreated buffers: " + allocations);
  }


  // These checks compare two pictures pixel by pixel. The order in which rays
  // reach the radiance cache varies, so they run without it.
  const exact = { upscaler: "off", radianceCache: false } as const;
  const uncached = join(out, "test/uncached.js");
  await build({ entryPoints: [join(root, "webgpu/sample/hybrid.ts")], outfile: uncached, bundle: true,
    format: "iife", target: "es2022", mainFields: ["module", "main"], loader: { ".glb": "binary" },
    define: { __THREERT_HYBRID_OPTIONS__: JSON.stringify({ radianceCache: false }) } });

  // Compare an overridden transform getter (always recompute) with
  // cached instances on both standard and meshlet drawing pipelines.
  const history = await bundleHybridEntry(join(root, "webgpu/tests/entries/instance-history.ts"),
    { defaults: { quality: "medium", ...exact } });
  const frames = 32;
  const baseline: Buffer[] = [];
  for (const mode of ["rescan", "tracked", "meshlet", "visibility"]) {
    const readThrough = mode === "rescan";
    const dir = join(out, "test", mode);
    mkdirSync(dir, { recursive: true });
    const paths = Array.from({ length: frames }, (_, i) => join(dir, String(i).padStart(5, "0") + ".png"));
    for (const p of paths) if (existsSync(p)) unlinkSync(p);
    const source = dir + ".js";
    writeFileSync(source, `globalThis.historyMode=${JSON.stringify(mode)};\n` + history);
    const samples = readings(run(["--script", source, "--frames", String(frames), "--sequence", dir], true));
    assert.ok(samples.every(f => f.active));
    // The floor is retained either way. Stock getters additionally retain
    // one small mesh and a pool large enough to reach the range path.
    assert.equal(samples.at(-1)!.instances, 38);
    assert.equal(samples.at(-1)!.reusedInstances, readThrough ? 1 : 38);
    for (const [i, path] of paths.entries()) {
      const data = PNG.sync.read(readFileSync(path)).data;
      if (readThrough) baseline.push(data);
      else if (mode === "tracked") assert.ok(data.equals(baseline[i]), mode + " instance mismatch at frame " + i);
      // Every pipeline rounds the depth in its own way, and a history can carry that to the next level of a pixel.
      else assert.ok(data.every((v, k) => Math.abs(v - baseline[i][k]) <= 1), mode + " instance mismatch at frame " + i);
    }
  }
  console.log("[hybrid] Recomputed, retained, meshlet and visibility buffer instance images match for", frames, "frames");
  // The images would also match if every frame silently fell back. A single
  // copy moves in frame 2, then the parent moves all 36 copies in frame 4.
  const motionLog = run(["--script", join(out, "test", "tracked.js"), "--frames", "6", "--cpu-profile"], true);
  const movement = [...motionLog.matchAll(/\[cpu-profile\] (\{[^\n]+\})/g)].map(m => JSON.parse(m[1]));
  assert.deepEqual(movement.map(f => f.rayRetainedUpdates), [0, 0, 1, 0, 36, 0]);
  assert.deepEqual(movement.map(f => f.rayBatchBytes), [0, 0, 4, 0, 4, 0]);
  assert.equal(movement[4].rayBytes, 4, "parent motion resent per-copy ray packets");
  if (movement[0].bundleBytes !== undefined) {
    assert.ok(movement.some(f => f.bundleBytes > 0 && f.bundleWorkNs > 0), "missing native bundle recording");
    assert.ok(movement.every(f => f.bundleBytes <= f.commandBytes));
    assert.equal(movement[4].bundleBytes, 0, "stable commands were recorded again after parent motion");
  }

  // Compare full native G-buffer replay against the same scene and shaders
  // with retention disabled. Counters prevent an all-fallback false positive.
  const prepassFrames = 24;
  const reference: Buffer[] = [];
  for (const retainedPrepass of [false, true]) {
    const dir = join(out, "test", retainedPrepass ? "prepass-retained" : "prepass-direct");
    mkdirSync(dir, { recursive: true });
    const source = dir + ".js";
    const entry = join(root, "webgpu/tests/entries/retained-prepass.ts");
    writeFileSync(source, await bundleHybridEntry(entry, { defaults: { quality: "medium", ...exact, retainedPrepass } }));
    const paths = Array.from({ length: prepassFrames }, (_, i) => join(dir, String(i).padStart(5, "0") + ".png"));
    for (const p of paths) if (existsSync(p)) unlinkSync(p);
    const samples = readings(run(["--script", source, "--frames", String(prepassFrames), "--sequence", dir], true));
    assert.ok(samples.every(s => s.active));
    assert.equal(samples[0].prepassReusedDraws, 0);
    assert.equal(samples.at(-1)!.prepassReusedDraws, retainedPrepass ? 3 : 0);
    for (const [i, path] of paths.entries()) {
      const data = PNG.sync.read(readFileSync(path)).data;
      if (!retainedPrepass) reference.push(data);
      else assert.ok(data.equals(reference[i]), "retained prepass mismatch at frame " + i);
    }
  }
  console.log("[hybrid] Native bundle and direct G-buffer images match for", prepassFrames, "frames");

  // The GPU places copies. Nothing of it is to be seen.
  {
    const source = join(out, "test/swaying-copies.js"), swayFrames = 40, images: Buffer[][] = [];
    writeFileSync(source, await bundleHybridEntry(join(root, "webgpu/tests/entries/swaying-copies.ts"), { defaults: { quality: "medium", ...exact } }));
    for (const placing of [false, true]) {
      const dir = join(out, "test", placing ? "sway-gpu" : "sway-host"), env = { THREERT_RT_PLACING: placing ? "1" : "0" };
      mkdirSync(dir, { recursive: true });
      const paths = Array.from({ length: swayFrames }, (_, i) => join(dir, String(i).padStart(5, "0") + ".png"));
      for (const p of paths) if (existsSync(p)) unlinkSync(p);
      run(["--script", source, "--frames", String(swayFrames), "--sequence", dir], true, env);
      images.push(paths.map(path => PNG.sync.read(readFileSync(path)).data));
      // In the last of these frames a copy appears among a hundred that move. The host has to submit all of them for it.
      const log = run(["--script", source, "--frames", "27", "--cpu-profile"], true, env);
      const { rayRetainedUpdates } = JSON.parse([...log.matchAll(/\[cpu-profile\] (\{[^\n]+\})/g)].at(-1)![1]);
      assert.equal(rayRetainedUpdates, placing ? 105 : 6);
    }
    // A shader rounds the pose of a copy whose parent is turned in another way, and a history keeps that for a while.
    for (const [i, host] of images[0].entries()) {
      let apart = 0;
      for (const [k, v] of host.entries()) if (Math.abs(v - images[1][i][k]) > 1) apart++;
      assert.ok(apart < 100, apart + " values of copies placed by the GPU differ in frame " + i);
    }
    console.log("[hybrid] Copies placed by the GPU and by the host match for", swayFrames, "frames");
  }

  // The floor that rays meet lies over the one that is drawn. Rays that know of it begin on its outside, and the picture is
  // the one of a floor that rays meet where it is. Without, all of the floor lies in its own shadow.
  for (const materialBinning of [false, true]) {
    const drawn = async (name: string, off: number, proxyTolerance: number) => {
      const source = join(out, "test", name + ".js");
      const defaults = { ...exact, materialBinning, proxyTolerance, denoiser: "off" as const, globalIllumination: false, shadowSamples: 1, reflectionSamples: 4, renderScale: 1 };
      writeFileSync(source, `globalThis.STAND_IN=${off};\n` + await bundleHybridEntry(join(root, "webgpu/tests/entries/stand-in.ts"), { defaults }));
      assert.ok(readings(run(["--script", source, "--frames", "2", "--shot", file(name)], true)).every(s => s.active));
      return PNG.sync.read(readFileSync(file(name))).data;
    };
    const there = await drawn("stand-in-there", 0, 0), left = await drawn("stand-in-left", 0.03, 0.1), inside = await drawn("stand-in-inside", 0.03, 0);
    const differs = (image: Buffer) => { let n = 0; for (let i = 0; i < image.length; i += 4) if ([0, 1, 2].some(c => Math.abs(image[i + c] - there[i + c]) > 12)) n++; return n / (image.length / 4); };
    console.log("[hybrid] a stand-in above its surface, share of the picture that differs", { materialBinning, left: differs(left), inside: differs(inside) });
    assert.ok(differs(left) < 0.02);
    assert.ok(differs(inside) > 0.2);
  }
  assert.match(run(["--script", adapted, "--frames", "4", "--shot", file("auto")], true), /entry .*"active":true/);
  compare("original", "auto");
  run(["--script", script], false);
  for (const name of names) assert.ok(existsSync(file(name)), "missing shot " + name);
  compare("raster", "disabled", true);
  compare("raster", "scissor", true);
  compare("raster", "fallback", true);
  compare("hybrid", "unchanged", true);
  compare("first", "reset", true);
  compare("first", "panned");
  compare("panned", "displaced");
  const ref = PNG.sync.read(readFileSync(file("reference"))).data;
  const rmse = (name: string) => {
    const pix = PNG.sync.read(readFileSync(file(name))).data;
    let error = 0;
    for (let i = 0; i < pix.length; i++) if (i % 4 !== 3) error += (pix[i] - ref[i]) ** 2;
    return Math.sqrt(error / (pix.length * 0.75));
  };
  const first = rmse("first"), converged = rmse("converged");
  console.log("[hybrid] visibility RMSE vs 96 samples, 2 samples x 1/12 frames", { first, converged });
  assert.ok(converged < first * 0.85, "temporal filter did not reduce visibility error");
  compare("raster", "shadows");
  compare("raster", "ao");
  compare("hybrid", "shadows");
  compare("hybrid", "rotated");
  compare("rotated", "edited");
  compare("ground", "skinned");
  compare("skinned", "stillSkin", true);
  compare("ground", "bent", true);
  compare("bent", "morphed");
  compare("ground", "outside");
  compare("ground", "moved", true);
  compare("ground", "transparent", true);
  compare("resized", "disposed");
  for (const name of bounceNames) assert.ok(existsSync(file(name)), "missing shot " + name);
  compare("raster", "diffuse");
  compare("bare", "invisible", true);
  compare("invisible", "mirror");
  compare("mirror", "reordered", true);
  compare("environment", "envReflection");
  compare("mirror", "restored", true);
  compare("mirror", "retinted");
  // An empty scene reflects the same ambient light, now found by the rays.
  equivalent("bare", "reused", 0.02);
  compare("mapped", "offset");
  compare("mapped", "nodeMirror", true);
  compare("nodeMirror", "dimmed");
  compare("nodeMirror", "transmitted");
  compare("raster", "balanced");
  compare("balanced", "balancedMoved");
  compare("balancedMoved", "balancedEdited");
  // Exercise the HDR render target, bloom, desktop GLB decode, indexed
  // instancing, and reflection of one mirror in another.
  function captureFrame(scene: string, name: string, ...args: string[]) {
    if (existsSync(file(name))) unlinkSync(file(name));
    const render = run(["--scene", scene, "--shot", file(name), ...args], true);
    const stats = readings(render).at(-1);
    assert.partialDeepStrictEqual(stats, {
      active: true, bounce: true, skippedMeshes: 0, rasterReason: null,
    });
    const image = PNG.sync.read(readFileSync(file(name)));
    assert.ok(image.data.some((v, i) => i % 4 !== 3 && v > 175), name + " looks blank");
    return stats;
  }
  function capture(scene: string, name: string, ...args: string[]) {
    const stats = captureFrame(scene, name, ...args);
    assert.equal(stats.normalUploadBytes, 0, name + " re-uploaded normals after warmup");
    return stats;
  }
  // Pin the provider so these checks use the requested size on every adapter.
  for (const [quality, scale, rays] of [["low", 0.5, 0.5], ["medium", 2/3, 0.5],
    ["high", 0.87, 0.5], ["ultra", 1, 1]] as const) {
    const log = run(["--scene", "studio", "--live", "--frames", "2", "--quality", quality,
      "--upscaler", "temporal"], true);
    assert.partialDeepStrictEqual(readings(log).at(-1), {
      active: true, bounce: quality !== "low", upscaler: "temporal",
      renderWidth: Math.ceil(641*scale), renderHeight: Math.ceil(401*scale),
      shadowRayWidth: Math.ceil(641*scale), shadowRayHeight: Math.ceil(401*scale),
      ...quality !== "low" && { reflectionRayWidth: Math.ceil(641*scale*rays), reflectionRayHeight: Math.ceil(401*scale*rays) },
    });
  }
  capture("circuit", "circuit");
  capture("circuit", "repeat", "--ray-sampling", "sobol");
  compare("circuit", "repeat", true);
  assert.partialDeepStrictEqual(capture("gallery", "mixed-grid", "--shadow-ray-scale", "0.5",
    "--diffuse-ray-scale", "1", "--reflection-ray-scale", "0.5"), {
    rayWidth: 641, rayHeight: 401, shadowRayWidth: 321, shadowRayHeight: 201,
    diffuseRayWidth: 641, diffuseRayHeight: 401, reflectionRayWidth: 321, reflectionRayHeight: 201,
  });
  capture("gallery", "gallery");
  assert.equal(capture("orrery", "orrery").sampledTextures, 2);
  capture("kaleido", "single", "--bounces", "1");
  capture("kaleido", "double", "--bounces", "2");
  compare("single", "double");

  // Both probes can be enabled with the largest binding layout. Reading
  // them must not change the image or the requested cap.
  const traced = ["--scene","orrery","--live","--ray-scale","0.5","--shadow-ray-scale","0.5","--upscaler","off","--frames","6","--ray-sampling","adaptive",
    "--reflection-samples","3","--reflection-mode","screen-first","--at","0","--duration","0.1"];
  run([...traced,"--script",uncached,"--shot",file("uncounted")],true);
  const diagnostic = run([...traced,"--script",uncached,"--sampling-counters","--reflection-counters","--shot",file("counted")],true);
  compare("counted","uncounted",true);
  const budgets = [...diagnostic.matchAll(/\[log\] sampling-counters (\{.*\})/g)].map(m=>JSON.parse(m[1]));
  const queries = [...diagnostic.matchAll(/\[log\] reflection-counters (\{.*\})/g)].map(m=>JSON.parse(m[1]));
  assert.equal(budgets.length,6);
  assert.equal(queries.length,6);
  for (const [i,b] of budgets.entries()) {
    assert.equal(b.reflectionLimit,b.receivers*3);
    assert.ok(b.reflectionLimit >= b.reflectionSamples && b.reflectionSamples >= queries[i].rays && queries[i].rays > 0);
  }

  const cached = readings(run([...traced, "--shot", file("cached-orrery")], true)).at(-1);
  assert.partialDeepStrictEqual(cached, { active: true, radianceCache: true, radianceCacheReason: null });
  const spatial = readings(run([...traced, "--denoiser", "spatial",
    "--shot", file("spatial-orrery")], true)).at(-1);
  assert.partialDeepStrictEqual(spatial, { active: true, radianceCache: false, radianceCacheReason: "temporal-required" });

  // Test a regular application with top-level await and a standard GLTFLoader.
  // Its three textures, two morphed meshes and original code travel unchanged.
  const project = join(out, "test/project");
  const main = join(project, "src/main.ts");
  const assets = join(project, "assets");
  mkdirSync(join(project, "src", "maps"), { recursive: true });
  mkdirSync(assets, { recursive: true });
  const nested = join(project, "src", "maps", "test.ts");
  writeFileSync(nested, [
    'import { TextureLoader } from "three/webgpu";',
    'const name: string = "../../assets/Texture%20map.png?version=1";',
    'const url = new URL(name, import.meta.url);',
    'const map = await new TextureLoader().loadAsync(url.href);',
    'if (map.image.naturalWidth !== 5 || map.image.naturalHeight !== 3 || !map.image.complete) throw new Error("TextureLoader failed");',
    'map.dispose();',
    'console.log("local texture decoded");',
  ].join("\n"));
  const png = new PNG({ width: 5, height: 3 });
  png.data.fill(230);
  writeFileSync(join(assets, "Texture map.png"), PNG.sync.write(png));
  writeFileSync(main, 'import "./maps/test.ts";\n' + readFileSync(join(root, "webgpu/sample/loader-test.ts"), "utf8"));
  copyFileSync(join(root, "showcase/museum/assets/horse_statue_01_1k.glb"), join(assets, "Horse sculpture.glb"));
  const cli = spawnSync(process.execPath, [join(root, "cli/threert.ts"), "build", "--renderer", "hybrid",
    "--project", project, "--assets", "assets", "--entry", "src/main.ts", "--quality", "medium",
    "--upscaler", "fsr", "--reflection-mode", "hit-reuse", "--ray-sampling", "adaptive",
    "--reflection-samples", "3", "--render-scale", "0.75", "--js-only"], { encoding: "utf8", cwd: root });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  const app = join(project, ".threert/desktop/sample.js");
  const loaded = run(["--script", app, "--frames", "4", "--shot", file("model")], true);
  assert.match(loaded, /local texture decoded/);
  checkFsr(readings(loaded).at(-1));
  assert.partialDeepStrictEqual(readings(loaded).at(-1), {
    instances: 2, skippedMeshes: 0, sampledTextures: 3, preparedVertexBytes: 0, blasBuilds: 0,
    raySampling: "adaptive", reflectionMode: "hit-reuse", reflectionHistory: true,
    instanceUpdates: 0, tlasBuilt: false, renderWidth: 481, renderHeight: 301,
  });
  const native = run(["--script", app, "--frames", "4", "--upscaler", "off",
    "--reflection-mode", "screen-first", "--ray-sampling", "sobol", "--shot", file("nativeModel")], true);
  assert.partialDeepStrictEqual(readings(native).at(-1), { raySampling: "sobol", reflectionMode: "screen-first", reflectionHistory: true,
    upscaler: "off", renderWidth: 641, renderHeight: 401 });
  compare("nativeModel", "model");
  if (process.argv.includes("--window")) {
    const changed = run(["--window-test", "--script", app], true);
    assert.match(changed, /orbit changed/);
    assert.match(changed, /viewport changed/);
    assert.match(changed, /"reflectionRayWidth":241,"reflectionRayHeight":151/);
    // AppKit may round the requested 641x401 framebuffer up to 642x402.
    // The 75% render scale rounds that up to 482x302 at full ray resolution.
    assert.match(changed, process.platform === "darwin"
      ? /"reflectionRayWidth":481,"reflectionRayHeight":301|"reflectionRayWidth":482,"reflectionRayHeight":302/
      : /"reflectionRayWidth":481,"reflectionRayHeight":301/);
    // The window test disables and resumes tracing before the first F7
    // change. Both first frames at the initial scale must start fresh.
    const draws = readings(changed);
    assert.deepEqual(new Set(draws.map(x => x.reflectionMode)), new Set(variants));
    assert.deepEqual(new Set(draws.map(x => x.raySampling)), new Set(["sobol", "adaptive"]));
    assert.deepEqual(draws.slice(0, 2).map(r => [r.reflectionRayWidth, r.historyFrames]), [[241, 1], [241, 1]]);
    assert.match(changed, /presented 18 application frames/);
  }

  const sr = ["--quality", "medium", "--render-scale", "0.6666666666666666", "--frames", "8"];
  const capped = capture("studio", "capped", "--frames", "8", "--max-render-pixels", "64000", "--denoiser", "off");
  assert.partialDeepStrictEqual(capped, {
    upscaler: "temporal", reconstructionFallback: null, outputWidth: 641, outputHeight: 401,
    renderWidth: 319, renderHeight: 200, dynamicResolution: false, dynamicResolutionFallback: null, viewGpuMs: null,
  });
  const dynamic = capture("studio", "dynamic", "--frames", "24", "--target-fps", "60", "--render-scale", "0.5");
  assert.partialDeepStrictEqual(dynamic, {
    upscaler: "temporal", reconstructionFallback: null, raySampling: "adaptive", outputWidth: 641, outputHeight: 401,
    renderWidth: 321, renderHeight: 201,
  });
  if (dynamic.dynamicResolution) {
    assert.ok(dynamic.viewGpuMs > 0);
    assert.equal(dynamic.dynamicResolutionFallback, null);
  } else {
    assert.equal(dynamic.viewGpuMs, null);
    assert.equal(dynamic.dynamicResolutionFallback, "gpu-timestamps-unavailable");
  }
  const fsr = capture("studio", "fsr", ...sr, "--upscaler", "fsr");
  checkFsr(fsr);
  // Reading the freshly written output must not cause a deferred wgpu clear.
  const firstFsr = captureFrame("studio", "fsr-first", "--frames", "1", "--denoiser", "off",
    "--upscaler", "fsr", "--render-scale", "0.5");
  checkFsr(firstFsr);
  assert.equal(firstFsr.historyFrames, 1);
  assert.ok(firstFsr.normalUploadBytes > 0);
  assert.partialDeepStrictEqual(fsr, { renderWidth: 428, renderHeight: 268 });
  checkFsr(capture("studio", "fsr-no-filter", ...sr, "--denoiser", "off", "--upscaler", "fsr"));
  capture("studio", "temporalSR", ...sr, "--script", uncached, "--upscaler", "temporal");
  if (process.platform !== "darwin") {
    const fallback = capture("studio", "fallbackSR", ...sr, "--script", uncached, "--upscaler", "metalfx");
    assert.equal(fallback.upscaler, "temporal");
    assert.ok(fallback.reconstructionFallback);
    compare("temporalSR", "fallbackSR", true);
  } else {
    const dir = join(out, "test", "coverage-history");
    const entry = join(dir, "coverage.js");
    mkdirSync(dir, { recursive: true });
    writeFileSync(entry, await bundleHybridEntry(join(root, "webgpu/tests/entries/coverage-history.ts"),
      { defaults: { quality: "medium", effects: "world", upscaler: "metalfx", renderScale: .75 } }));
    const view = readings(run(["--script", entry, "--live", "--size", "320x180",
      "--frames", "41", "--sequence", dir], true)).at(-1);
    assert.ok(view?.active);
    if (view.upscaler === "metalfx") {
      const frame = (i: number) => PNG.sync.read(readFileSync(join(dir, String(i).padStart(5, "0") + ".png")));
      // Measure the settled grille. A blank or blurred image is stable too,
      // so check both adjacent-frame error and retained spatial contrast.
      let previous = frame(16);
      const { width, height } = previous;
      let delta = 0, sum = 0, square = 0, count = 0;
      for (let i = 17; i < 32; i++) {
        const current = frame(i);
        for (let y = 20; y < height - 20; y++) for (let x = 24; x < width - 24; x++) {
          const p = (y * width + x) * 4;
          const value = current.data[p];
          delta += Math.abs(value - previous.data[p]);
          sum += value;
          square += value * value;
          count++;
        }
        previous = current;
      }
      const contrast = Math.sqrt(square / count - (sum / count) ** 2);
      console.log("[hybrid] MetalFX grille, adjacent-frame MAE and contrast", delta / count, contrast);
      assert.ok(delta / count < 5, "Unstable static coverage: " + delta / count);
      assert.ok(contrast > 20, "Lost fine detail");
      const centre = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
      const wall = frame(32).data;
      for (let p = 0; p < wall.length; p += 4)
        assert.ok(wall[p] >= 160, "Grille left a trail on the uncovered wall");
      assert.ok(frame(36).data[centre] > wall[centre] + 30, "Light switch was delayed");
      assert.ok(Math.abs(frame(40).data[centre] - wall[centre]) < 5, "Lamp left a trail");
    } else {
      assert.equal(view.upscaler, "temporal");
      assert.ok(view.reconstructionFallback);
      console.log("[hybrid] MetalFX unavailable:", view.reconstructionFallback);
    }
  }
  if (requireDLSS) {
    assert.partialDeepStrictEqual(capture("studio", "dlss", ...sr, "--upscaler", "dlss", "--denoiser", "off"),
      { upscaler: "dlss", reconstructionFallback: null, denoiser: "off" });
    assert.partialDeepStrictEqual(capture("studio", "dlaa", "--quality", "ultra", "--upscaler", "dlss"),
      { upscaler: "dlss", reconstructionFallback: null, renderWidth: 641, renderHeight: 401 });
    assert.partialDeepStrictEqual(capture("studio", "dlssAdaptive", ...sr, "--upscaler", "dlss",
      "--denoiser", "temporal", "--ray-sampling", "adaptive"), { upscaler: "dlss", raySampling: "adaptive" });
    assert.partialDeepStrictEqual(capture("studio", "rr", ...sr, "--denoiser", "dlss-rr", "--ray-sampling", "adaptive"),
      { raySampling: "sobol", upscaler: "dlss-rr", reconstructionFallback: null, denoiser: "dlss-rr" });
    for (const mode of variants.slice(1)) {
      assert.partialDeepStrictEqual(capture("studio","rr-"+mode,...sr,"--reflection-mode",mode,
        "--bounces","2","--denoiser","dlss-rr"), {
        reflectionMode: mode, reflectionHistory: true, upscaler: "dlss-rr", reconstructionFallback: null,
      });
    }
    compare("fsr", "dlss");
    compare("dlss", "rr");
  } else if (!vendor) {
    const fallback = capture("studio", "rrFallback", ...sr, "--script", uncached, "--denoiser", "dlss-rr");
    assert.partialDeepStrictEqual(fallback, { upscaler: "temporal", denoiser: "temporal" });
    assert.ok(fallback.reconstructionFallback);
    compare("temporalSR", "rrFallback", true);
    assert.partialDeepStrictEqual(capture("studio","rrFallbackAdaptive",...sr,
      "--denoiser","dlss-rr","--ray-sampling","adaptive"),
      { upscaler:"temporal", denoiser:"temporal", raySampling:"adaptive" });
  }
  if (requireOIDN) {
    assert.partialDeepStrictEqual(capture("studio","oidn-hit","--reflection-mode","hit-reuse","--denoiser","oidn"),
      { reflectionMode: "hit-reuse", reflectionHistory: true, denoiser: "oidn", reconstructionFallback: null });
    assert.partialDeepStrictEqual(capture("studio", "oidn", "--denoiser", "oidn", "--ray-sampling", "adaptive"),
      { raySampling: "sobol", reconstructionFallback: null, denoiser: "oidn" });
  } else if (!vendor) {
    assert.match(capture("studio", "offlineFallback", "--denoiser", "oidn").reconstructionFallback, /OIDN is unavailable/);
  }
}
const checkDx12 = process.argv.includes("--dx12");
if (process.argv.includes("--window") || checkDx12) {
  for (const hw of [true, false]) {
    assert.match(run(["--window-test"], hw), /presented 18 frames.*all five scenes/);
  }
  const once = run(["--window-bench", "--frames", "1", "--script", still], true);
  assert.match(once, /\[present-us\] \[\d+\]/);
  const clear = run(["--window-bench", "--frames", "4", "--script", join(root, "webgpu/tests/present-clear.js")], true);
  const intervalsUs: number[] = JSON.parse(clear.match(/\[present-us\] (\[[^\n]+\])/)![1]);
  const stagesUs: number[][] = JSON.parse(clear.match(/\[present-parts-us\] (\[[^\n]+\])/)![1]);
  const attempts: number[][] = JSON.parse(clear.match(/\[acquire-attempts\] (\[[^\n]+\])/)![1]);
  assert.equal(intervalsUs.length, 4);
  assert.ok(stagesUs.every(row => row.length === 6));
  assert.deepEqual(stagesUs.map(row => row.reduce((a, b) => a + b, 0)), intervalsUs);
  assert.equal(attempts.length, intervalsUs.length);
  for (const [i, [count, longestUs]] of attempts.entries()) {
    assert.ok(count >= 1 && longestUs >= 0 && longestUs <= stagesUs[i][1]);
    if (count === 1) assert.equal(longestUs, stagesUs[i][1]);
  }
  const events = run(["--window-test", "--script", canvas], true);
  assert.match(events, /canvas pointer true/);
  assert.match(events, /presented 18 application frames/);
  assert.equal([...events.matchAll(/canvas frame \d+/g)].length, 18);
  const app = await bundleHybridEntry(join(root, "webgpu/sample/circuit-app.ts"));
  const input = `for (const type of ["keydown","keyup"]) {
    window.addEventListener(type, e => console.log("entry key", type, e.code));
  }
  for (const type of ["pointerdown","pointermove","pointerup","wheel"]) {
    window.addEventListener(type, e => console.log("entry mouse", type, e.clientX, e.buttons, e.deltaY || 0));
  }\n`;
  writeFileSync(adapted, input + app);
  const preview = run(["--window-test", "--script", adapted], true);
  assert.match(preview, /entry key keydown KeyW/);
  assert.match(preview, /entry key keyup KeyW/);
  assert.match(preview, /entry mouse pointerdown 60 1/);
  assert.match(preview, /entry mouse pointermove 85 1/);
  assert.match(preview, /entry mouse pointerup 85 0/);
  assert.match(preview, /entry mouse wheel 85 0 -100/);
  assert.match(preview, /presented 18 application frames/);
  const intervals = run(["--window-bench", "--frames", "8", "--script", adapted], true);
  // A Retina window rounds odd physical dimensions to whole AppKit points.
  const size = process.platform === "darwin" ? "(?:641x401|642x402)" : "641x401";
  assert.match(intervals, new RegExp("\\[swapchain\\] " + size + " \\w+ drain_us=\\d+"));
  const samples: number[] = JSON.parse(intervals.match(/\[present-us\] (\[[^\n]+\])/)![1]);
  assert.equal(samples.length, 8);
  assert.ok(samples.every(x => x > 0));
  if (checkDx12) {
    // Resize after presenting direct canvas views. DXGI rejects a resize
    // if a JS wrapper still holds an old swapchain buffer until the next GC.
    const resized = run(["--window-test", "--script", adapted], true, { WGPU_BACKEND: "dx12" });
    assert.match(resized, /\(Dx12\), hardware ray queries: false/);
    assert.match(resized, /presented 18 application frames/);
  }
}
