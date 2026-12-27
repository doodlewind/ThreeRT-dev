import assert from "node:assert/strict";
import { test } from "node:test";
import { planSampling } from "../src/hybrid/settings/options.ts";
import { shadersOf, signalsOf } from "./view-program.ts";

test("adaptive sampling only reads feedback with a built-in temporal filter", () => {
  const plain = planSampling({});
  assert.equal(plain.rays.own.sampling, "sobol");
  assert.equal(plain.rays.own.denoiser, "spatial");
  assert.equal(plain.motion, false);
  assert.equal(plain.historyTextures, 0);

  for (const denoiser of ["off", "spatial", "oidn"] as const) {
    const plan = planSampling({ raySampling: "adaptive", denoiser, rayScale: 0.5, reflectionSamples: 2 });
    assert.ok(shadersOf(plan.rays.own).resolve, "half-rate samples must expand even without denoising");
    assert.equal(plan.historyTextures, 0);
    assert.equal(plan.classifyReflections, false);
    assert.equal(plan.rays.own.sampling, "sobol");
  }
  assert.ok(!shadersOf(planSampling({ denoiser: "off", rayScale: 1 }).rays.own).resolve);
});

test("a joint provider can release ownership without rebuilding the pass", () => {
  const plan = planSampling({ denoiser: "dlss-rr", raySampling: "adaptive", rayScale: 0.5, reflectionSamples: 2 }), { own, provided } = plan.rays;
  assert.ok(plan.reconstruct && plan.motion && plan.validateColor && plan.classifyReflections);
  assert.deepEqual([own.denoiser, own.sampling, own.grid.reflection, own.spread.reflection], ["temporal", "adaptive", 2, 1]);
  // The provider gets a ray for every pixel, and four pixels share those of the cell.
  assert.deepEqual([provided.denoiser, provided.sampling, provided.grid.hasHalf, provided.spread.reflection], ["provider", "sobol", false, 0.25]);
});

test("a view has shaders for the signals that it keeps and mixes itself", () => {
  const past = ["shadow history", "diffuse history", "reflection history", "gloss history"];
  const shaders = (options: Parameters<typeof signalsOf>[0]) => {
    const all = shadersOf({ motion: true, paths: () => "", ...options });
    return ["resolve", ...past].filter(name => all[name]);
  };
  const [shadows, diffuse, reflections, gloss] = past;
  assert.deepEqual(shaders({ denoiser: "temporal" }), ["resolve", shadows, diffuse, reflections]);
  assert.deepEqual(shaders({ denoiser: "temporal", screenProbes: true }), ["resolve", ...past]);
  assert.deepEqual(shaders({ denoiser: "spatial" }), ["resolve"]);
  assert.deepEqual(shaders({ denoiser: "provider" }), []);
  // Those of the probes stay here, and the reflections take their light along.
  assert.deepEqual(shaders({ denoiser: "provider", screenProbes: true }), ["resolve", diffuse, reflections, gloss]);
  const { shadows: mask, ...light } = signalsOf({ denoiser: "provider", screenProbes: true });
  assert.deepEqual([mask, light.diffuse, light.gloss, light.reflections].map(signal => signal!.denoiser), ["provider", "temporal", "temporal", "provider"]);
});

test("velocity is shared and HDR history is reserved only for active reflections", () => {
  const base = { raySampling: "adaptive", denoiser: "temporal", diffuseSamples: 2 } as const;
  assert.equal(planSampling(base).historyTextures, 1);
  const disabled = planSampling({ ...base, reflectionMode: "screen-first", reflectionSamples: 0 });
  assert.equal(disabled.historyTextures, 1);
  assert.equal(disabled.reconstruct, false);
  for (const reflectionMode of ["screen-first", "hit-reuse"] as const) {
    const active = planSampling({ ...base, reflectionMode, reflectionSamples: 1 });
    assert.equal(active.historyTextures, 2);
    assert.equal(active.reuseMode, reflectionMode);
    assert.equal(active.reconstruct, true);
    const guides = planSampling({ reflectionMode, reflectionSamples: 1, denoiser: "off" });
    assert.ok(guides.motion && guides.validateColor && !guides.accumulate);
  }
});
