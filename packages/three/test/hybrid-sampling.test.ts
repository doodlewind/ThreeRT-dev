import assert from "node:assert/strict";
import { test } from "node:test";
import { directPlan } from "../src/hybrid/view/frame-plan.ts";
import { planSampling, effectiveSampling } from "../src/hybrid/settings/options.ts";
import { TemporalFilter } from "../src/hybrid/lighting/temporal.ts";

test("adaptive sampling only reads feedback with a built-in temporal filter", () => {
  const plain = planSampling({});
  assert.equal(plain.requested, "sobol");
  assert.equal(plain.filter, "spatial");
  assert.equal(plain.motion, false);
  assert.equal(plain.historyTextures, 0);

  for (const denoiser of ["off", "spatial", "oidn"] as const) {
    const plan = planSampling({ raySampling: "adaptive", denoiser, rayScale: 0.5, reflectionSamples: 2 });
    assert.equal(plan.resolve, true, "half-rate samples must expand even without denoising");
    assert.equal(plan.historyTextures, 0);
    assert.equal(plan.classifyReflections, false);
    assert.equal(effectiveSampling(plan.requested, plan.accumulate), "sobol");
  }
  assert.equal(planSampling({ denoiser: "off", rayScale: 1 }).resolve, false);
});

test("a joint provider can release ownership without rebuilding the pass", () => {
  const plan = planSampling({ denoiser: "dlss-rr", raySampling: "adaptive", reflectionSamples: 2 });
  assert.ok(plan.reconstruct && plan.motion && plan.validateColor && plan.classifyReflections);
  const filter = new TemporalFilter({} as GPUDevice, 12, plan.accumulate, plan.validateColor);
  for (const joint of [true, false, true]) {
    const history = filter.keepsLight({ ...directPlan, joint });
    assert.equal(effectiveSampling(plan.requested, history), joint ? "sobol" : "adaptive");
    assert.equal(effectiveSampling("sobol", history), "sobol");
  }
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
