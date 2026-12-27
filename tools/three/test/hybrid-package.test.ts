import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { packageHybrid, readPackageHybrid } from "../../../android/catalog/hybrid-package.ts";
import { hybridLaunchOptions } from "../../../android/runtime/policy.ts";
import { nativeThree } from "../../../android/tools/three-plugin.ts";
import { rayTracingOptions } from "../../../packages/three/src/hybrid/settings/options.ts";
import { qualityProfiles } from "../../../packages/three/src/hybrid/settings/quality.ts";
import { hybridChoices } from "../../../packages/three/src/hybrid/settings/settings.ts";
import { checkPackageCompatibility } from "../../check-package-compat.ts";

test("the minified player can create and toggle a renderer for old and new projects", async () => {
  const bundle = await build({
    entryPoints: [join(import.meta.dirname, "../../../android/runtime/three-hybrid.ts")],
    bundle: true, write: false, minify: true, target: "es2020", platform: "browser", format: "iife",
    define: { __ANDROID_HOST__: "true", __DEVELOPMENT__: "false", "process.env.NODE_ENV": '"production"' },
    plugins: [nativeThree()],
  });
  checkPackageCompatibility(bundle.outputFiles[0].text, "three-hybrid.js");
});

test("format 1 can run with only the original hybrid object, without a preset vocabulary", () => {
  const game = packageHybrid({
    quality: "high", raySampling: "sobol", renderScale: 0.75, upscaler: "temporal",
    reflectionSamples: 4, diffuseBounces: 1, targetFps: 60, maxRenderPixels: 900000,
    shadowRayScale: 1, diffuseRayScale: 0.5, reflectionRayScale: 1, nearLights: true,
  });
  assert.deepEqual(game.hybrid, {
    renderScale: 0.75, rayScale: 0.5, shadowSamples: 4, aoSamples: 0, diffuseSamples: 4,
    reflectionSamples: 4, reflectionBounces: 1, diffuseBounces: 1, maxTransparentLayers: 8,
    maxTransmissionCrossings: 8, upscaler: "auto", raySampling: "sobol",
  });
  assert.deepEqual(game.hybridV2, {
    targetFps: 60, maxRenderPixels: 900000, shadowRayScale: 1, diffuseRayScale: 0.5,
    reflectionRayScale: 1, nearLights: true, upscaler: "temporal",
  });
  assert.deepEqual(readPackageHybrid({hybrid: game.hybrid}), game.hybrid);
  assert.deepEqual(readPackageHybrid(game), {...game.hybrid, ...game.hybridV2});
  assert.deepEqual(packageHybrid({effects: "world"}), {hybrid: {effects: "world"}});
  assert.deepEqual(packageHybrid({effects: "reflections"}), {hybrid: {}, hybridV2: {effects: "reflections"}});
});

test("the format-1 writer never exposes a new enum to a released reader", () => {
  // Frozen independently of the authoring vocabulary. Older renderer setup
  // rejects an unfamiliar value, disabling all traced effects for the game.
  const accepted: Record<string, string[]> = {
    effects: ["marked", "world"],
    raySampling: ["sobol", "adaptive"],
    reflectionMode: ["hardware", "screen-first", "hit-reuse"],
    upscaler: ["auto", "off", "fsr", "dlss", "metalfx"],
    denoiser: ["auto", "off", "spatial", "temporal", "oidn", "dlss-rr", "metalfx-denoised"],
  };
  for (const [key, choices] of Object.entries(hybridChoices)) for (const value of choices) {
    const plan = packageHybrid({ [key]: value });
    for (const [name, item] of Object.entries(plan.hybrid)) {
      if (typeof item === "string") assert.ok(accepted[name]?.includes(item), name + " = " + item);
    }
    if (key !== "quality") assert.equal(readPackageHybrid(plan)[key], value);
  }
});

test("the packaged and direct rendering paths agree for every preset and effect override", () => {
  for (const quality of Object.keys(qualityProfiles) as (keyof typeof qualityProfiles)[]) {
    const cases: Parameters<typeof packageHybrid>[0][] = [
      {}, {ambientOcclusion: false, aoSamples: 9}, {diffuseBounces: 2, ambientOcclusion: true},
      {diffuseBounces: 1, aoSamples: 0}, {diffuseBounces: 1, globalIllumination: true, reflections: true},
      {diffuseBounces: 1, globalIllumination: false, diffuseSamples: 3, reflections: false, reflectionSamples: 5},
      {diffuseSamples: 0, reflectionSamples: 0, upscaler: "temporal", targetFps: 60},
    ];
    for (const overrides of cases) {
      const settings = {quality, ...overrides};
      const portable = JSON.parse(JSON.stringify(packageHybrid(settings)));
      assert.equal("quality" in portable.hybrid, false);
      assert.deepEqual(rayTracingOptions(readPackageHybrid(portable)), rayTracingOptions(settings));
    }
  }
});

test("unknown optional fields do not poison valid settings or smuggle in policy overrides", () => {
  const warnings: string[] = [];
  const game = {
    hybrid: JSON.parse('{"quality":"future","raySampling":"blue","renderScale":0.8,"reflections":false,"__proto__":{"effects":"marked"},"constructor":true}'),
    hybridV2: {targetFps: 0, rayScale: 1, reflectionRayScale: 0.5, upscaler: "future", quality: "ultra", enabled: true},
  };
  const options = hybridLaunchOptions({game}, warning => warnings.push(warning));
  assert.deepEqual(options, {
    effects: "world", quality: "low", raySampling: "sobol", renderScale: 0.8,
    reflectionRayScale: 0.5, reflections: false,
  });
  assert.equal(warnings.length, 9);
  assert.ok(warnings.some(w => w.includes("hybrid.quality")));
  assert.ok(warnings.some(w => w.includes("hybridV2.upscaler")));
  assert.equal(rayTracingOptions(options).reflectionSamples, 0);
  for (const raw of [null, 42, false, [], "quality"]) {
    assert.deepEqual(readPackageHybrid({hybrid: raw}), {});
    assert.deepEqual(readPackageHybrid({hybrid: {shadows: false}, hybridV2: raw}), {shadows: false});
  }
  for (const key of Object.keys(hybridChoices)) {
    assert.deepEqual(readPackageHybrid({hybrid: {[key]: "constructor"}}), {});
  }
  assert.deepEqual(readPackageHybrid({hybrid: {upscaler: "off"}, hybridV2: {upscaler: "future"}}), {upscaler: "off"});
});

test("author errors fail the build", () => {
  for (const quality of ["performance", "balanced", "quality", "unknown", "__proto__"]) {
    assert.throws(() => packageHybrid({quality}), /hybrid.quality/);
    assert.throws(() => rayTracingOptions({quality: quality as never}), /quality/);
  }
  assert.throws(() => packageHybrid({reflections: "yes"}), /hybrid.reflections/);
  assert.throws(() => packageHybrid({maxShadowLights: 12}), /hybrid.maxShadowLights/);
  assert.throws(() => packageHybrid({unknown: 1}), /unknown field/);
});
