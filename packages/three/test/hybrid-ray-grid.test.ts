import assert from "node:assert/strict";
import test from "node:test";
import { planRayGrid, planSampling, rayTracingOptions } from "../src/hybrid/settings/options.ts";
import { shadersOf } from "./view-program.ts";

test("per-effect grids inherit the profile and reject unsupported scales", () => {
  for (const key of ["shadowRayScale", "diffuseRayScale", "reflectionRayScale"] as const) {
    for (const value of [null, 0, 0.25, 0.75, 2, NaN, "1"]) {
      assert.throws(() => rayTracingOptions({ [key]: value }), new RegExp(key));
    }
  }
  const base = rayTracingOptions({ rayScale: 0.5, diffuseSamples: 1, reflectionSamples: 1 });
  assert.deepEqual(planRayGrid(base), { shadow: 2, diffuse: 2, reflection: 2, dispatch: 2, hasHalf: true, mixed: false });
  assert.deepEqual(planRayGrid({ ...base, reflectionRayScale: 1 }),
    { shadow: 2, diffuse: 2, reflection: 1, dispatch: 1, hasHalf: true, mixed: true });
});

test("inactive lobes cannot enlarge the dispatch or enable an extra resolve", () => {
  const off = rayTracingOptions({ denoiser: "off", rayScale: 0.5, reflections: false, globalIllumination: false,
    reflectionRayScale: 1, diffuseRayScale: 1 });
  assert.equal(planRayGrid(off).dispatch, 2);
  assert.equal(planRayGrid(off).mixed, false);
  const onlyMirror = { ...off, shadows: false, aoRadius: 0, reflectionSamples: 1 };
  const resolves = (options: typeof onlyMirror) => !!shadersOf({ grid: planRayGrid(options), denoiser: "off" }).resolve;
  assert.equal(resolves(onlyMirror), false);
  assert.equal(resolves({ ...onlyMirror, aoRadius: 1, aoSamples: 1 }), true);
  assert.equal(planRayGrid({ ...onlyMirror, aoSamples: 0, shadowRayScale: 0.5 }).mixed, false);
});

test("uniform overrides compile the same sampling and filter programs as rayScale", () => {
  for (const scale of [0.5, 1] as const) {
    const settings = { diffuseSamples: 1, reflectionSamples: 1 };
    const grid = planRayGrid({ ...settings, rayScale: scale });
    const explicit = planRayGrid({ ...settings, shadowRayScale: scale, diffuseRayScale: scale, reflectionRayScale: scale });
    const code = (grid: typeof explicit) => shadersOf({ grid, paths: () => "// secondary lighting", motion: true, sampling: "adaptive" });
    assert.deepEqual(code(explicit), code(grid));
    assert.equal(code(grid).resolve.match(/for \(var y = -radius/g)?.length, 1);
  }
});

test("the interleaved bounce brings its wide estimate, and nothing else pays for it", () => {
  const settings = { shadowSamples: 1, aoSamples: 1, aoRadius: 1.5, interleavedAO: true, interleavedGI: true,
    denoiser: "temporal" } as const;
  assert.equal(planSampling({ ...settings, diffuseSamples: 0, reflectionSamples: 0 }).interleavedGI, true);
  const code = (interleavedAO: boolean, interleavedGI: boolean) =>
    Object.values(shadersOf({ motion: true, interleavedAO, interleavedGI })).join("");
  for (const entry of ["fn widenRows", "fn widenColumns", "wideIn"]) {
    assert.ok(code(true, true).includes(entry), entry);
    assert.ok(!code(true, false).includes(entry) && !code(false, false).includes(entry), entry);
  }
});
