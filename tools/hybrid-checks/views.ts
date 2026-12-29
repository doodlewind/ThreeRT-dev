// Passes and views, the size they are rendered at, and how a picture is put together from it.
import { strict as assert } from "node:assert";
import { capture, captureFrame, check, checkFsr, compare, entry, equivalent, file, fixture, picture, readings, requireDLSS, requireOIDN, run, say, sequence, split, uncached, vendor } from "./harness.ts";

fixture("pass-node", /pass node checks passed/, () => {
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
});
export const passOutput = () => entry("pass-output", { quality: "medium", upscaler: "off", reflectionSamples: 1 });
check("pass-output", async () => {
  const outputEntry=await passOutput();
  const inspectOutput = (name:string,hw:boolean,mode:string,...options:string[]) =>
    run(["--script",outputEntry,"--frames","2","--mode",mode,"--shot",file("entry-"+name),...options],hw);
  const viaPass=readings(await inspectOutput("auto",true,"hybrid"));
  assert.ok(viaPass[0].pipelineSource==="compileAsync" && viaPass.every(s=>s.active && s.instances===2));
  // Orthographic cameras retain the original application targets.
  const preserved=readings(await inspectOutput("mrt-upscale",true,"hybrid","--upscaler","fsr","--render-scale","0.67"));
  for (const state of preserved) assert.partialDeepStrictEqual(state,{
    active:true, upscaler:"off", reconstructionFallback:"multiple-render-targets", renderWidth:641, renderHeight:401,
  });
  equivalent("entry-auto","entry-mrt-upscale");
  // Both shortcuts can read resolved HDR from PassNode without redirecting
  // its depth or its second output. This emitter is outside the main view.
  for (const mode of ["hit-reuse", "screen-first"]) {
    const calls = readings(await inspectOutput(mode,true,"hybrid","--reflection-mode",mode));
    assert.partialDeepStrictEqual(calls[0],{active:true,reflectionHistory:false,reflectionHistoryReason:"history-reset"});
    assert.partialDeepStrictEqual(calls.at(-1),{active:true,reflectionHistory:true,reflectionHistoryReason:null,
      reflectionMode:mode,reconstructionFallback:null});
    equivalent("entry-auto","entry-"+mode);
  }
  await inspectOutput("fallback",false,"hybrid");
  await inspectOutput("raster",true,"raster");
  split("entry-auto","entry-raster",true,false);
  equivalent("entry-fallback","entry-raster");
});
check("pass-attachments", async () => {
  const attachments = await entry("pass-attachments");
  for (const method of ["temporal","fsr",...(requireDLSS ? ["dlss"] : [])]) {
    const calls = readings(await run(["--script",attachments,"--frames","8","--shot",file("attachments-" + method),
      "--live","--upscaler",method,"--render-scale","0.5"],true));
    if (method === "fsr") checkFsr(calls.at(-1));
    else assert.partialDeepStrictEqual(calls.at(-1), { upscaler:method, reconstructionFallback:null });
    assert.partialDeepStrictEqual(calls.at(-1), {
      active:true, renderWidth:321, renderHeight:201,
      outputWidth:641, outputHeight:401,
    });
    const {data,width,height} = picture("attachments-" + method);
    assert.deepEqual([width,height],[641,401]);
    const at = (x:number,y:number,channel:number) => data[(y*width+x)*4+channel];
    assert.ok(at(100,100,0)>210 && at(100,100,1)<20,"missing beauty");
    for (let x=8; x<200; x++) {
      assert.ok(at(x,0,1)>200 && Math.abs(at(x,0,1)-at(x,1,1))<32, "jitter darkened the sky boundary");
    }
    assert.ok(at(320,100,1)>240 && at(320,300,1)<10,"missing or inverted mask");
    assert.ok(at(540,100,2)>240 && at(540,300,2)>240,"depth attachment changed");
  }
});
check("hdr-views", async () => {
  const views = await entry("hdr-views", { quality: "low", upscaler: "off" });
  const logViews = await run(["--script", views, "--frames", "7", "--shot", file("hdr-views")], true);
  assert.ok(readings(logViews).every(f => f.active && f.renderWidth === 320 && f.renderHeight === 200),
    "only the flagged full-size HDR view should be traced");
  const viewRaster = await run(["--script", views, "--frames", "7", "--mode", "raster"], true);
  const viewFallback = await run(["--script", views, "--frames", "7"], false);
  for (const log of [logViews, viewRaster, viewFallback]) {
    const allocations = [...log.matchAll(/view buffers (\d+) (\d+)/g)].map(m => +m[2]);
    assert.equal(allocations.length, 7, log);
    assert.ok(allocations[0] > 0 && allocations.slice(-3).every(v => v === 0),
      "switching between mirror and main view recreated buffers: " + allocations);
  }
});
fixture("ray-limits", /ray limit checks passed/);
fixture("ray-grid", /ray grid checks passed/, () => {
  equivalent("grid-1-1", "grid-1-0.5");
  equivalent("grid-0.5-1", "grid-0.5-0.5");
  compare("grid-1-1", "grid-0.5-0.5");
});
fixture("reconstruction", /reconstruction checks passed/);
check("quality", async () => {
  // Pin the provider so these checks use the requested size on every adapter.
  for (const [quality, scale, rays] of [["low", 0.5, 0.5], ["medium", 2/3, 0.5],
    ["high", 0.87, 0.5], ["ultra", 1, 1]] as const) {
    const log = await run(["--scene", "studio", "--live", "--frames", "2", "--quality", quality,
      "--upscaler", "temporal"], true);
    assert.partialDeepStrictEqual(readings(log).at(-1), {
      active: true, bounce: quality !== "low", upscaler: "temporal",
      renderWidth: Math.ceil(641*scale), renderHeight: Math.ceil(401*scale),
      shadowRayWidth: Math.ceil(641*scale), shadowRayHeight: Math.ceil(401*scale),
      ...quality !== "low" && { reflectionRayWidth: Math.ceil(641*scale*rays), reflectionRayHeight: Math.ceil(401*scale*rays) },
    });
  }
});
check("captures", async () => {
  // Exercise the HDR render target, bloom, desktop GLB decode, indexed
  // instancing, and reflection of one mirror in another.
  await capture("circuit", "circuit");
  await capture("circuit", "repeat", "--ray-sampling", "sobol");
  compare("circuit", "repeat", true);
  assert.partialDeepStrictEqual(await capture("gallery", "mixed-grid", "--shadow-ray-scale", "0.5",
    "--diffuse-ray-scale", "1", "--reflection-ray-scale", "0.5"), {
    rayWidth: 641, rayHeight: 401, shadowRayWidth: 321, shadowRayHeight: 201,
    diffuseRayWidth: 641, diffuseRayHeight: 401, reflectionRayWidth: 321, reflectionRayHeight: 201,
  });
  await capture("gallery", "gallery");
  assert.equal((await capture("orrery", "orrery")).sampledTextures, 2);
  await capture("kaleido", "single", "--bounces", "1");
  await capture("kaleido", "double", "--bounces", "2");
  compare("single", "double");
});
const sr = ["--quality", "medium", "--render-scale", "0.6666666666666666", "--frames", "8"];
check("resolution", async () => {
  const capped = await capture("studio", "capped", "--frames", "8", "--max-render-pixels", "64000", "--denoiser", "off");
  assert.partialDeepStrictEqual(capped, {
    upscaler: "temporal", reconstructionFallback: null, outputWidth: 641, outputHeight: 401,
    renderWidth: 319, renderHeight: 200, dynamicResolution: false, dynamicResolutionFallback: null, viewGpuMs: null,
  });
  const dynamic = await capture("studio", "dynamic", "--frames", "24", "--target-fps", "60", "--render-scale", "0.5");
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
});
check("fsr", async () => {
  const fsr = await capture("studio", "fsr", ...sr, "--upscaler", "fsr");
  checkFsr(fsr);
  // Reading the freshly written output must not cause a deferred wgpu clear.
  const firstFsr = await captureFrame("studio", "fsr-first", "--frames", "1", "--denoiser", "off",
    "--upscaler", "fsr", "--render-scale", "0.5");
  checkFsr(firstFsr);
  assert.equal(firstFsr.historyFrames, 1);
  assert.ok(firstFsr.normalUploadBytes > 0);
  assert.partialDeepStrictEqual(fsr, { renderWidth: 428, renderHeight: 268 });
  checkFsr(await capture("studio", "fsr-no-filter", ...sr, "--denoiser", "off", "--upscaler", "fsr"));
});
check("temporal", async () => {
  await capture("studio", "temporalSR", ...sr, "--script", await uncached(), "--upscaler", "temporal");
  // What a machine does not have is replaced by it.
  if (process.platform !== "darwin") {
    const fallback = await capture("studio", "fallbackSR", ...sr, "--script", await uncached(), "--upscaler", "metalfx");
    assert.equal(fallback.upscaler, "temporal");
    assert.ok(fallback.reconstructionFallback);
    compare("temporalSR", "fallbackSR", true);
  }
  if (vendor) return;
  const fallback = await capture("studio", "rrFallback", ...sr, "--script", await uncached(), "--denoiser", "dlss-rr");
  assert.partialDeepStrictEqual(fallback, { upscaler: "temporal", denoiser: "temporal" });
  assert.ok(fallback.reconstructionFallback);
  compare("temporalSR", "rrFallback", true);
  assert.partialDeepStrictEqual(await capture("studio","rrFallbackAdaptive",...sr,
    "--denoiser","dlss-rr","--ray-sampling","adaptive"),
    { upscaler:"temporal", denoiser:"temporal", raySampling:"adaptive" });
});
if (process.platform === "darwin") check("coverage-history", async () => {
  const script = await entry("coverage-history", { quality: "medium", effects: "world", upscaler: "metalfx", renderScale: .75 });
  const { log, images } = await sequence("coverage-history", 41, ["--script", script, "--live", "--size", "320x180"]);
  const view = readings(log).at(-1);
  assert.ok(view?.active);
  if (view.upscaler === "metalfx") {
    const frame = (i: number) => images[i];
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
    say("MetalFX grille, adjacent-frame MAE and contrast", delta / count, contrast);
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
    say("MetalFX unavailable:", view.reconstructionFallback);
  }
});
if (requireDLSS) check("dlss", async () => {
  await capture("studio", "without-dlss", ...sr, "--upscaler", "fsr");
  assert.partialDeepStrictEqual(await capture("studio", "dlss", ...sr, "--upscaler", "dlss", "--denoiser", "off"),
    { upscaler: "dlss", reconstructionFallback: null, denoiser: "off" });
  assert.partialDeepStrictEqual(await capture("studio", "dlaa", "--quality", "ultra", "--upscaler", "dlss"),
    { upscaler: "dlss", reconstructionFallback: null, renderWidth: 641, renderHeight: 401 });
  assert.partialDeepStrictEqual(await capture("studio", "dlssAdaptive", ...sr, "--upscaler", "dlss",
    "--denoiser", "temporal", "--ray-sampling", "adaptive"), { upscaler: "dlss", raySampling: "adaptive" });
  assert.partialDeepStrictEqual(await capture("studio", "rr", ...sr, "--denoiser", "dlss-rr", "--ray-sampling", "adaptive"),
    { raySampling: "sobol", upscaler: "dlss-rr", reconstructionFallback: null, denoiser: "dlss-rr" });
  for (const mode of ["screen-first","hit-reuse"]) {
    assert.partialDeepStrictEqual(await capture("studio","rr-"+mode,...sr,"--reflection-mode",mode,
      "--bounces","2","--denoiser","dlss-rr"), {
      reflectionMode: mode, reflectionHistory: true, upscaler: "dlss-rr", reconstructionFallback: null,
    });
  }
  compare("without-dlss", "dlss");
  compare("dlss", "rr");
});
check("oidn", async () => {
  if (requireOIDN) {
    assert.partialDeepStrictEqual(await capture("studio","oidn-hit","--reflection-mode","hit-reuse","--denoiser","oidn"),
      { reflectionMode: "hit-reuse", reflectionHistory: true, denoiser: "oidn", reconstructionFallback: null });
    assert.partialDeepStrictEqual(await capture("studio", "oidn", "--denoiser", "oidn", "--ray-sampling", "adaptive"),
      { raySampling: "sobol", reconstructionFallback: null, denoiser: "oidn" });
  } else if (!vendor) {
    assert.match((await capture("studio", "offlineFallback", "--denoiser", "oidn")).reconstructionFallback, /OIDN is unavailable/);
  }
});
