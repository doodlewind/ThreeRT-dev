import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { Features, featureShaders, featureTables } from "../src/hybrid/features.ts";
import { emptyStats, type HybridOptions, planSampling } from "../src/hybrid/settings/options.ts";
import type { FeatureScene, FeatureView } from "../src/hybrid/view/feature.ts";
import { type FeatureName, type FeatureSwitches, passLabels } from "../src/hybrid/view/program.ts";
import { shadowView } from "./view-program.ts";

const make = (options: HybridOptions = {}) => new Features({
  device: {} as GPUDevice, options, plan: planSampling(options), bounce: true, diffuse: true, reflections: true, occlusion: true,
});
const limits = {
  maxStorageBuffersPerShaderStage: 16, maxStorageTexturesPerShaderStage: 8, maxStorageBufferBindingSize: 2 ** 30, maxBufferSize: 2 ** 30,
} as GPUSupportedLimits;
const scene = (has: Partial<FeatureScene> = {}): FeatureScene => ({
  scene: new T.Scene(), fog: false, glass: false, air: false, joint: false, limits, textures: { reserveGuides: () => true }, guides: 0, outputs: 3, ...has,
});
const view = (has: Partial<FeatureView> = {}): FeatureView => ({
  limits, buffers: 7, repair: false, temporal: true, history: true, joint: false, sky: true, width: 640, height: 360, stats: emptyStats(), ...has,
});
const named = (switches: Partial<Record<FeatureName, unknown>>) => Object.entries(switches).filter(([, on]) => on).map(([name]) => name).sort();

test("fog brings the light in the air along, and what a feature builds on takes it away", () => {
  const features = make({ volumetricFog: true }), wanted = features.wanted(scene({ fog: true }), false);
  const get = (has: Partial<FeatureView>) => named(features.allowed(wanted, view(has)));
  assert.deepEqual(get({}), ["lightVolume", "radianceCache", "screenProbes", "volumetricFog"]);
  assert.deepEqual(get({ temporal: false }), ["lightVolume", "volumetricFog"]);
  assert.deepEqual(get({ buffers: 14 }), ["lightVolume", "radianceCache", "volumetricFog"]);
  assert.deepEqual(get({ buffers: 15 }), ["radianceCache"]);
  assert.deepEqual(named(make().wanted(scene({ fog: true }), false)), ["radianceCache", "screenProbes"]);
  // Nothing has light from its surroundings here, not even the fog.
  assert.deepEqual(named(make({ volumetricFog: true, lightVolume: false }).wanted(scene({ fog: true }), false)), ["radianceCache", "screenProbes", "volumetricFog"]);
});

test("a feature that the scene had once keeps its shaders", () => {
  const features = make(), always = ["radianceCache", "screenProbes"];
  const frame = (has: Partial<FeatureScene>, preview = false) => {
    const on = features.allowed(features.wanted(scene(has), preview), view());
    return [named(on), named(features.begin(on))];
  };
  // A preview is of what comes later.
  const both = [...always, "lightVolume", "thinReflections"].sort();
  assert.deepEqual(named(features.wanted(scene({ glass: true, air: true }), true)), both);
  assert.deepEqual(frame({}), [always, always]);
  assert.deepEqual(frame({ glass: true, air: true }), [both, both]);
  // The light in the air rests. The pass of the glass runs and finds nothing.
  assert.deepEqual(frame({}), [both, [...always, "thinReflections"]]);
  assert.deepEqual(frame({ joint: true })[0], ["lightVolume", ...always]);
});

test("every pass has a shader with its function, and a name that no other pass has", () => {
  const all: FeatureSwitches = { interleavedAO: true, thinReflections: true, radianceCache: true, screenProbes: true, lightVolume: true, volumetricFog: true };
  const names = Object.keys(passLabels);
  for (const { code, passes } of featureShaders({ ...shadowView, ...all, interleavedGI: true, paths: () => "// test" }))
    for (const name in passes) {
      assert.match(code, new RegExp(`fn ${name}\\(`));
      names.push(name);
    }
  assert.equal(new Set(names).size, names.length);
  assert.equal(featureTables(all), 4);
});
