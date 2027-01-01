// How an application comes to the renderer: unmodified entries, what a launch says, and what a loader compiles.
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bin, check, checkFsr, compare, entry, equivalent, file, fixture, launch, out, picture, readings, root, run, sample, say, written } from "./harness.ts";
import { project } from "./project.ts";

check("options", async () => {
  for (const [option, ...value] of [["--ray-sampling"],["--ray-sampling","random"],
                                    ["--quality","balanced"],["--quality","invalid"],["--ray-scale","0.75"],
                                    ["--shadow-ray-scale","0"],["--diffuse-ray-scale","0.75"],["--reflection-ray-scale"],["--reflection-samples"],
                                    ["--transparent-layers","0"],["--transparent-layers","17"],["--transmission-crossings","2.5"],["--bounces","5"],
                                    ["--reflection-samples","-1"],["--reflection-samples","1.5"],["--reflection-samples","65"]]) {
    const invalid = await launch(bin,["--frames","1",option,...value]);
    assert.equal(invalid.status,1);
    assert.ok(invalid.stderr.includes("expected " + option), invalid.stderr);
  }
}, { rays: false });
check("unmodified", async () => {
  // The normal WebGPURenderer entry can be packaged without editing the loop.
  // Disabled and unavailable must both match the independently bundled entry.
  const original = await sample("scene", { as: "original" }), adapted = await entry("scene", {}, { as: "auto", from: "webgpu/sample" });
  await run(["--script", original, "--shot", file("original")], false);
  await run(["--script", adapted, "--frames", "4", "--shot", file("autoFallback")], false);
  await run(["--script", adapted, "--frames", "4", "--mode", "raster", "--shot", file("autoOff")], true);
  compare("original", "autoFallback", true);
  compare("original", "autoOff", true);
  const traced = await run(["--script", adapted, "--frames", "4", "--shot", file("auto")], true);
  if (!traced.includes("hardware ray queries: true")) return;
  assert.match(traced, /entry .*"active":true/);
  compare("original", "auto");
}, { rays: false });
// Exercise an explicit HybridRenderer and a standard WebGPURenderer entry
// without the demonstration scenes. Check frame boundaries and fallback.
check("still", async () => {
  const one = await run(["--script", await entry("still"), "--shot", file("still")], true);
  assert.match(one, /frames=1 elapsed=/);
  assert.match(one, one.includes("hardware ray queries: true") ? /hybrid entry true/ : /hybrid entry false/);
  const image = picture("still");
  assert.equal(image.width, 641);
  assert.equal(image.height, 401);
  assert.ok(image.data[4 * (200 * image.width + 320)] > image.data[0] + 40, "blank on-demand image");
}, { rays: false });
check("canvas", async () => {
  const multi = ["--script", await entry("canvas"), "--frames", "4"];
  mkdirSync(join(out, "test/canvas"), { recursive: true });
  const multiple = await run([...multi, "--shot", file("canvas"), "--sequence", join(out, "test/canvas")], true);
  assert.deepEqual([...multiple.matchAll(/canvas frame (\d+)/g)].map(m => +m[1]), [1,2,3,4]);
  assert.match(multiple, /frames=4 elapsed=/);
  for (let i = 0; i <= 4; i++) assert.equal(written("canvas/0000" + i), i < 4);
  assert.deepEqual(readFileSync(file("canvas/00003")), readFileSync(file("canvas")));
  if (multiple.includes("hardware ray queries: true")) {
    const frames = readings(multiple);
    assert.ok(frames.some(f => f.active && f.sampledTextures === 1));
    assert.ok(frames.some(f => f.rasterReason === "scissor"));
  }
  const off = await run([...multi, "--shot", file("canvasUnavailable")], false);
  assert.match(off, /"rasterReason":"ray-query-unavailable"/);
  await run([...multi, "--mode", "raster", "--shot", file("canvasOff")], true);
  compare("canvasUnavailable", "canvasOff", true);
}, { rays: false });
// Offscreen throughput counts draws even outside animation callbacks.
// It must not silently replace window or per-frame latency measurements.
check("offscreen-bench", async () => {
  for (const [script, count] of [[await entry("still"), 1], [await entry("canvas"), 4], [join(root, "webgpu/tests/present-clear.js"), 8]] as const) {
    const log = await run(["--offscreen-bench", "--script", script, "--frames", String(count)], true);
    assert.match(log, /\[offscreen\] in_flight=2 drain_us=\d+/);
    const intervals = JSON.parse(log.match(/\[offscreen-us\] (\[[^\n]+\])/)![1]);
    assert.equal(intervals.length, count);
    assert.doesNotMatch(log, /\[(?:present|frame)-us\]/);
  }
}, { rays: false });
check("scenes", async () => {
  const names = ["first", "converged", "reference", "panned", "displaced", "reset", "resizedHistory", "raster", "hybrid", "unchanged", "disabled", "scissor", "shadows", "ao", "rotated",
    "edited", "ground", "skinned", "stillSkin", "bent", "morphed", "outside", "moved", "transparent", "resized", "disposed", "fallbackReference", "fallback"];
  const bounceNames = ["mapped", "offset", "nodeMirror", "dimmed", "transmitted", "diffuse", "bare", "invisible",
    "mirror", "reordered", "environment", "envReflection", "restored", "retinted", "reused", "balanced", "balancedMoved", "balancedEdited"];
  const script = await sample("hybrid-test");
  const log = await run(["--script", script], true);
  if (!log.includes("hardware ray queries: true")) {
    compare("fallbackReference", "fallback", true);
    return;
  }
  await run(["--script", script], false);
  for (const name of names) assert.ok(written(name), "missing shot " + name);
  compare("raster", "disabled", true);
  compare("raster", "scissor", true);
  compare("raster", "fallback", true);
  compare("hybrid", "unchanged", true);
  compare("first", "reset", true);
  compare("first", "panned");
  compare("panned", "displaced");
  const ref = picture("reference").data;
  const rmse = (name: string) => {
    const pix = picture(name).data;
    let error = 0;
    for (let i = 0; i < pix.length; i++) if (i % 4 !== 3) error += (pix[i] - ref[i]) ** 2;
    return Math.sqrt(error / (pix.length * 0.75));
  };
  const first = rmse("first"), converged = rmse("converged");
  say("visibility RMSE vs 96 samples, 2 samples x 1/12 frames", { first, converged });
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
  for (const name of bounceNames) assert.ok(written(name), "missing shot " + name);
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
}, { rays: false });
fixture("pipeline-api", /pipeline API checks passed true/);
fixture("compile-api", /compile API checks passed/, () => {
  equivalent("compile-first","compile-cold");
  equivalent("compile-return","compile-cold");
  equivalent("compile-manual","compile-cold");
  // The second green cutout is camera-visible throughout. Its shadow
  // appears on admission, while the blue reflection and the hole persist.
  for (const stage of ["pending", "admitted"]) {
    const shot = picture("compile-" + stage);
    const at = (x: number, y: number, channel = 0) => shot.data[(y * shot.width + x) * 4 + channel];
    assert.ok(at(515, 180, 1) > 220 && at(515, 180) < 5, stage + " primary cutout");
    // The mirror hides a part of the ambient light from the panel in it. A
    // path traced to the end shows 199 and 229 here.
    assert.ok(Math.abs(at(320, 200, 1) - 199) < 25 && Math.abs(at(320, 200, 2) - 229) < 25, stage + " existing reflection");
    assert.ok(at(449, 226) > 50, stage + " alpha hole");
    assert.ok(stage === "pending" ? at(449, 179) > 50 : at(449, 179) < 5, stage + " shadow");
    // What is solid has its shadow from the first frame on.
    for (const [name, y] of [["solid", 350], ["trait", 50]] as const) {
      const shot = picture(`compile-${name}-${stage}`);
      const red = (x: number) => shot.data[(y * shot.width + x) * 4];
      assert.ok(red(435) < 5 && red(390) > 50, `${stage} shadow of a ${name}`);
    }
  }
});
fixture("slice-targets", /slice target checks passed/);
check("loop-compile", async () => {
  // Exercise the native entry policy without needing an OS window. What a loader has compiled
  // while its loop runs is there in the first frame.
  const script = await entry("loop-compile", { quality: "medium", upscaler: "off", reflectionSamples: 1 },
    { before: "__native.sys.backgroundCompile = 1;\n" });
  const states = readings(await run(["--script", script, "--frames", "2", "--mode", "hybrid",
    "--shot", file("loop-compile")], true));
  assert.deepEqual(states.map(s => [s.active, s.rasterReason]), states.map(() => [true, null]));
  assert.equal(states[0].pipelineSource, "compileAsync");
  assert.equal(states.at(-1).pipelineSource, "cache");
});
check("page-loop", async () => {
  // It asks for each of its frames itself. None of them stops for the shader of what is new.
  const script = await entry("page-loop", { quality: "medium", upscaler: "off", reflectionSamples: 1 },
    { before: "__native.sys.backgroundCompile = 1;\n" });
  const log = await run(["--script", script, "--frames", "100000", "--mode", "hybrid"], true);
  assert.match(log, /page loop rays render 0, rays cache 0, rays cache 1, rays compileAsync 0$/m);
});
check("project", async () => {
  const app = await project();
  const loaded = await run(["--script", app, "--frames", "4", "--shot", file("model")], true);
  assert.match(loaded, /local texture decoded/);
  checkFsr(readings(loaded).at(-1));
  assert.partialDeepStrictEqual(readings(loaded).at(-1), {
    instances: 2, skippedMeshes: 0, sampledTextures: 3, preparedVertexBytes: 0, blasBuilds: 0,
    raySampling: "adaptive", reflectionMode: "hit-reuse", reflectionHistory: true,
    instanceUpdates: 0, tlasBuilt: false, renderWidth: 481, renderHeight: 301,
  });
  const native = await run(["--script", app, "--frames", "4", "--upscaler", "off",
    "--reflection-mode", "screen-first", "--ray-sampling", "sobol", "--shot", file("nativeModel")], true);
  assert.partialDeepStrictEqual(readings(native).at(-1), { raySampling: "sobol", reflectionMode: "screen-first", reflectionHistory: true,
    upscaler: "off", renderWidth: 641, renderHeight: 401 });
  compare("nativeModel", "model");
});
check("workers", async () => {
  const log = await run(["--script", await entry("workers"), "--frames", "8", "--shot", file("workers")], true);
  assert.match(log, /decoded 4096 triangles, 7 levels/);
  assert.partialDeepStrictEqual(readings(log).at(-1), { active: true, instances: 2, sampledTextures: 1, fallbackMaterials: 0 });
  // The worker has turned the rings by three quarters of a circle: one is above the other. Each is red above and blue below.
  const shot = picture("workers"), redness = (y: number) => shot.data[(y * shot.width + 320) * 4] / shot.data[(y * shot.width + 320) * 4 + 2];
  assert.deepEqual([40, 170, 225, 360].map(y => redness(y) > 2 ? "red" : redness(y) < 0.5 ? "blue" : redness(y)), ["red", "blue", "red", "blue"]);
});
