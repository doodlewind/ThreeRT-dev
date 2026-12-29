import assert from "node:assert/strict";
import test from "node:test";
import { rayTracingOptions, renderScales, type RayTracingOptions } from "../src/hybrid.ts";
import { planRayGrid, planSampling } from "../src/hybrid/settings/options.ts";
import { resolveLighting } from "../../../webgpu/entry/lighting.ts";

const host = { mode: "hybrid", live: 1, interactive: 0 };

test("the API, packaged games and native quality flags share one profile", () => {
  assert.deepEqual(rayTracingOptions(), rayTracingOptions({ quality: "high" }));
  assert.deepEqual(resolveLighting(host, {}), rayTracingOptions());
  assert.deepEqual(resolveLighting({ ...host, live: 0 }, {}), rayTracingOptions());
  for (const [quality, counts, renderScale, rayScale] of [
    ["low", [1, 1, 0, 0, 1], 0.5, 0.5],
    ["medium", [1, 0, 2, 2, 1], 2/3, 0.5],
    ["high", [1, 0, 4, 2, 1], 0.87, 0.5],
    ["ultra", [4, 0, 8, 4, 2], 1, 1],
  ] as const) {
    const settings = rayTracingOptions({ quality });
    assert.equal("quality" in settings, false);
    assert.deepEqual([settings.shadowSamples, settings.aoSamples, settings.diffuseSamples,
      settings.reflectionSamples, settings.reflectionBounces], counts);
    assert.equal(settings.renderScale, renderScale);
    assert.equal(settings.rayScale, rayScale);
    assert.equal(planRayGrid(settings).shadow, 1);
    assert.equal(settings.upscaler, "auto");
    assert.equal(settings.denoiser, "temporal");
    assert.deepEqual(resolveLighting(host, { quality }), settings);
    assert.deepEqual(resolveLighting({ ...host, quality }, { quality: "ultra" }), settings);
  }
});

test("the built-in still images keep eight reflection rays", () => {
  const still = (build: RayTracingOptions, live = 0) => resolveLighting({ ...host, live }, build, {}).reflectionSamples;
  assert.equal(still({}), 8);
  assert.equal(still({ reflectionSamples: 2 }), 2);
  assert.equal(still({ quality: "ultra" }), 4);
  assert.equal(still({}, 1), rayTracingOptions().reflectionSamples);
});

test("screen fractions and GPU feedback never select a different lighting profile", () => {
  const high = rayTracingOptions();
  assert.deepEqual(renderScales, { performance: 1/2, balanced: 7/12, quality: 2/3, native: 1 });
  for (const renderScale of Object.values(renderScales)) {
    assert.deepEqual(rayTracingOptions({ renderScale }), { ...high, renderScale });
  }
  const budget = rayTracingOptions({ quality: "medium", targetFps: 60, maxRenderPixels: 2073600 });
  assert.equal(budget.renderScale, 2/3);
  assert.equal(planSampling(budget).rays.own.sampling, "adaptive");
  assert.equal(planSampling(rayTracingOptions({ targetFps: 60, upscaler: "off" })).reconstruct, false);
  for (const invalid of ["balanced", "performance", "quality", "constructor", null, 0]) {
    assert.throws(() => rayTracingOptions({ quality: invalid as never }), /quality/);
  }
});

test("explicit fields survive a profile change and only matching host flags replace them", () => {
  const build: RayTracingOptions = {
    quality: "ultra", targetFps: 60, upscaler: "fsr", renderScale: 0.6,
    shadowRayScale: 1, reflectionSamples: 0, globalIllumination: false,
  };
  const runtime = { quality: "high", renderScale: 0.5, maxShadowLights: 3, raySampling: "sobol" } as const;
  const settings = resolveLighting({ ...host, ...runtime }, build);
  assert.deepEqual(settings, rayTracingOptions({ ...build, ...runtime }));
  assert.equal(settings.diffuseSamples, 0);
  assert.equal(settings.reflectionSamples, 0);
  assert.equal(settings.upscaler, "fsr");
  assert.equal(settings.raySampling, "sobol");
  assert.equal(settings.maxShadowLights, 3);
  assert.equal(planRayGrid(settings).shadow, 1);
  assert.deepEqual(rayTracingOptions({ renderScale: undefined, rayScale: undefined, denoiser: undefined }),
    rayTracingOptions());
});

test("low can opt into either indirect effect and explicit disable wins over samples", () => {
  const low = { quality: "low" } as const;
  assert.equal(rayTracingOptions({ ...low, globalIllumination: true }).diffuseSamples, 1);
  assert.equal(rayTracingOptions({ ...low, reflections: true }).reflectionSamples, 2);
  assert.equal(rayTracingOptions({ ...low, reflections: true, reflectionSamples: 0 }).reflectionSamples, 0);
  assert.equal(rayTracingOptions({ ...low, reflectionSamples: 4 }).reflectionSamples, 4);
  assert.equal(rayTracingOptions({ ...low, globalIllumination: false, diffuseSamples: 4 }).diffuseSamples, 0);
  assert.equal(resolveLighting({ ...host, mode: "reflection" }, low).reflectionSamples, 2);
  assert.equal(resolveLighting({ ...host, mode: "indirect" }, low).diffuseSamples, 1);
});

test("without diffuse light, rough surfaces keep the environment instead of rays", () => {
  const bound = (options: RayTracingOptions) => rayTracingOptions(options).reflectionRoughness;
  for (const quality of ["medium", "high", "ultra"] as const) {
    assert.equal(bound({ quality }), undefined);
    assert.equal(bound({ quality, globalIllumination: false }), 0.4);
    assert.equal(bound({ quality, diffuseSamples: 0 }), 0.4);
    assert.equal(bound({ quality, globalIllumination: false, reflections: false }), undefined);
  }
  assert.equal(bound({ quality: "low" }), undefined);
  assert.equal(bound({ quality: "low", reflections: true }), 0.4);
  // What the application says itself holds.
  assert.equal(bound({ globalIllumination: false, reflectionRoughness: 0.7 }), 0.7);
  assert.equal(bound({ reflectionRoughness: 0.2 }), 0.2);
});
