/// <reference types="@webgpu/types" />

import { queueLayout } from "./hybrid-hit-queue.ts";
import type { BounceMaterials } from "./hybrid-bounce.ts";
import { reflectionBinding } from "./hybrid-guide.ts";
import { radianceBinding } from "./hybrid-radiance.ts";
import { counterBinding } from "./hybrid-counters.ts";
import { repairBinding } from "./hybrid-coverage.ts";
import { emitterBinding } from "./hybrid-emitter-feedback.ts";
import { fieldBinding } from "./hybrid-fields.ts";
import { mapSamplerBinding } from "./hybrid-surface.ts";
import { scatterBinding } from "./hybrid-fog-scattering.ts";
import { thinBinding } from "./hybrid-thin-reflections.ts";
import { probeBinding } from "./hybrid-probes.ts";
import { worldBinding } from "./hybrid-world-probes.ts";
import { type VisibilityOptions } from "./hybrid-visibility.ts";

// An automatic layout is exclusive to its entry point and drops resources
// unreachable from that entry. Share the draw's complete trace group instead.
// Preview must be able to describe it without allocating any scene buffers.
export function traceLayout(device: GPUDevice, hits: BounceMaterials, inputs: VisibilityOptions, groups?: boolean) {
  const entries: GPUBindGroupLayoutEntry[] = [];
  type Resource = Omit<GPUBindGroupLayoutEntry, "binding" | "visibility"> & { accelerationStructure?: object };
  const add = (binding: number, resource: Resource) => {
    entries.push({ binding, visibility: GPUShaderStage.COMPUTE, ...resource });
  };
  const read = (binding: number) => add(binding, { buffer: { type: "read-only-storage" } });
  const load = (binding: number) => add(binding, { texture: { sampleType: "unfilterable-float" } });
  add(0, { accelerationStructure: {} });
  add(1, { texture: { sampleType: "depth" } });
  load(2);
  add(3, { storageTexture: { format: "rgba8unorm" } });
  add(4, { buffer: { type: "uniform" } });
  add(7, { storageTexture: { format: "rgba16float" } });
  add(8, { storageTexture: { format: "rgba16float" } });
  if (inputs.temporal) read(28);
  const reuse = inputs.reflection === "screen-first" || inputs.reflection === "hit-reuse";
  if (inputs.radianceLibrary) add(radianceBinding, { buffer: { type: "storage" } });
  if (inputs.probes) for (const binding of [probeBinding, worldBinding]) add(binding, { buffer: { type: "storage" } });
  const reusesLight = !!inputs.radianceLibrary && !reuse;
  if (inputs.sampling === "adaptive" || reuse || reusesLight) load(32);
  if (reusesLight) load(34);
  if (reuse) load(36);
  if (inputs.reflection === "screen-first") read(37);
  if (inputs.counters) add(counterBinding, { buffer: { type: "storage" } });
  if (inputs.coverageRepair) add(repairBinding, { buffer: { type: "storage" } });
  if (inputs.emitterFeedback) add(emitterBinding, { buffer: { type: "storage" } });
  if (inputs.colored) add(48, { storageTexture: { format: "rgba8unorm", viewDimension: "2d-array" } });
  if (inputs.scattering) add(scatterBinding, { storageTexture: { format: "rgba16float" } });
  if (inputs.thinReflections) {
    add(thinBinding.depth, { texture: { sampleType: "depth" } });
    load(thinBinding.normal);
    add(thinBinding.output, { storageTexture: { format: "rgba16float" } });
  }
  if (inputs.origins) load(51);
  if (inputs.guide) load(reflectionBinding);

  hits.storageBuffers(groups, read);
  const { bindings, packed, cubes, volumes } = hits.textures;
  if (cubes || packed) add(15, { sampler: {} });
  for (let i = 0; i < bindings; i++) {
    add(16 + i, { texture: {} });
    add(mapSamplerBinding + i, { sampler: {} });
  }
  if (packed) add(16 + bindings, { texture: { viewDimension: "2d-array" } });
  for (let i = 0; i < cubes; i++) add(40 + i, { texture: { viewDimension: "cube" } });
  for (let i = 0; i < volumes; i++) {
    add(fieldBinding + 2 * i, { texture: { viewDimension: "3d" } });
    add(fieldBinding + 2 * i + 1, { sampler: {} });
  }

  const scene = device.createBindGroupLayout({ entries });
  return {
    traceLayout: device.createPipelineLayout({ bindGroupLayouts: [scene] }),
    hitLayout: inputs.materialBinning ? queueLayout(device, scene) : undefined,
  };
}
