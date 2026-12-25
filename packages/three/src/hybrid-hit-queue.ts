/// <reference types="@webgpu/types" />
import { frameBytes, headerBytes, maxBinHits, rayBytes, shadeWidth } from "./hybrid-hit-queue-wgsl.ts";
import type { RenderGraph, Resources } from "./hybrid-graph.ts";
import type { HybridStats } from "./hybrid-options.ts";
import type { HitBatch } from "./hybrid-pipelines.ts";

// Budget all six buffers for the worst case (every sample hits). A smaller
// queue changes only the tiling. It cannot change the sampling sequence.
const valueBytes = 16, orderBytes = 4, indirectBytes = 12;
const sampleBytes = rayBytes + valueBytes + orderBytes;
// Small tiles pay a full scan, five dispatches and an indirect argument
// copy each. Keep single-tile views and explicit comparisons available.
const minAutomaticTileRays = 1 << 17;

function matrixBytes(slots: number) {
  return 2 ** Math.ceil(Math.log2(Math.max(1, slots))) * frameBytes;
}

export function rayCapacity(
  limits: GPUSupportedLimits, budget: number, slots: number, width: number, height: number, samples: number
) {
  const binding = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
  const frames = matrixBytes(slots);
  if (frames > binding || !width || !height || !samples) return 0;
  const fixed = frames + headerBytes + indirectBytes;
  const alignment = Math.max(limits.minUniformBufferOffsetAlignment, 16);
  const limit = Math.min(
    (budget - fixed) / (sampleBytes + valueBytes / samples),
    (binding - headerBytes) / rayBytes,
    limits.maxComputeWorkgroupsPerDimension * shadeWidth,
    maxBinHits
  );
  if (limit < samples) return 0;
  // Power-of-two tiers keep buffers stable when an instance table grows.
  // Bound the offset table for every view up to the presentation size,
  // including a smaller input chosen by a reconstruction provider.
  const tier = 2 ** Math.floor(Math.log2(limit));
  const all = width * height * samples;
  // A whole grid can fit between two tiers. It never needs padding or a
  // second uniform record, so avoid splitting it at that boundary.
  if (all > tier && all <= limit && fixed + all * sampleBytes + width * height * valueBytes + alignment <= budget)
    return all;
  for (let rays = tier; rays >= samples; rays /= 2) {
    const pixels = Math.floor(rays / samples);
    const rows = Math.floor(pixels / Math.min(width, pixels));
    const tiles = Math.ceil(width / pixels) * Math.ceil(height / rows) * alignment;
    const bytes = fixed + rays * sampleBytes + pixels * valueBytes + tiles;
    if (tiles <= limits.maxBufferSize && bytes <= budget) return rays;
  }
  return 0;
}

export function planTiles(width: number, height: number, samples: number, maxRays: number) {
  // Bound samples by construction, including non-multiples of a workgroup.
  if (maxRays < samples || !samples || !width || !height) throw new RangeError("Invalid hit queue dimensions");
  const pixels = Math.floor(maxRays / samples);
  // Even tiles avoid allocating a nearly full queue for a thin final strip.
  const columns = Math.ceil(width / pixels);
  const w = Math.ceil(width / columns);
  const rows = Math.ceil(height / Math.floor(pixels / w));
  const h = Math.ceil(height / rows);
  return { w, h, capacity: w * h * samples, count: columns * rows };
}

type Storage = {
  queue: GPUBuffer;
  frames: GPUBuffer;
  values: GPUBuffer;
  order: GPUBuffer;
  tiles: GPUBuffer;
  indirect: GPUBuffer;
};

export class HitQueue {
  private readonly device: GPUDevice;
  private readonly samples: number;
  private readonly alignment: number;
  private readonly budget: number;
  private storage?: Storage;
  private tiles: GPUBufferBinding[] = [];
  private width = 0;
  private height = 0;
  private bytes = 0;

  constructor(device: GPUDevice, samples: number, budgetMiB = 64) {
    this.device = device;
    this.samples = samples;
    this.budget = budgetMiB * 1024 * 1024;
    this.alignment = Math.max(device.limits.minUniformBufferOffsetAlignment, 16);
  }

  blocker(storage: number, slots: number, width: number, height: number, automatic = false) {
    const { limits } = this.device;
    if (!(storage + 4 <= limits.maxStorageBuffersPerShaderStage && limits.maxUniformBuffersPerShaderStage >= 2 &&
        matrixBytes(slots) <= Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize))) return "limits";
    const capacity = rayCapacity(limits, this.budget, slots, width, height, this.samples);
    if (!capacity || (automatic && capacity < minAutomaticTileRays && capacity < width * height * this.samples))
      return "budget";
    return null;
  }

  private prepare(slots: number, width: number, height: number,
      { w, h, count, capacity }: ReturnType<typeof planTiles>) {
    const { device, alignment } = this;
    const matrices = matrixBytes(slots);
    const values = (capacity + w * h) * valueBytes;
    if (!this.storage || this.storage.frames.size < matrices || this.storage.values.size !== values ||
        this.width !== width || this.height !== height) {
      this.dispose();
      const buffer = (size: number, usage = GPUBufferUsage.STORAGE) => device.createBuffer({
        size, usage: usage | GPUBufferUsage.COPY_DST,
      });
      this.storage = {
        queue: buffer(headerBytes + capacity * rayBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC),
        frames: buffer(matrices),
        values: buffer(values),
        order: buffer(capacity * orderBytes),
        tiles: buffer(count * alignment, GPUBufferUsage.UNIFORM),
        indirect: buffer(indirectBytes, GPUBufferUsage.INDIRECT),
      };
      this.bytes = Object.values(this.storage).reduce((sum, b) => sum + b.size, 0);
      this.width = width;
      this.height = height;
      const data = new Uint32Array(count * alignment / 4);
      let offset = 0;
      for (let y = 0; y < height; y += h) {
        for (let x = 0; x < width; x += w) {
          data.set([x, y, Math.min(w, width - x), Math.min(h, height - y)], offset);
          offset += alignment / 4;
        }
      }
      const { tiles } = this.storage;
      device.queue.writeBuffer(tiles, 0, data);
      this.tiles = Array.from({ length: count }, (_, i) => ({ buffer: tiles, offset: i * alignment, size: 16 }));
    }
    return this.storage;
  }

  record(graph: RenderGraph, kernels: HitBatch, scene: Resources, slots: number, stats: HybridStats) {
    const { rayWidth: width, rayHeight: height } = stats;
    const maxRays = rayCapacity(this.device.limits, this.budget, slots, width, height, this.samples);
    const plan = planTiles(width, height, this.samples, maxRays);
    const storage = this.prepare(slots, width, height, plan);
    stats.materialBinBytes = this.bytes;
    stats.materialBinTiles = plan.count;
    const hitQueue = graph.import("hit queue", storage.queue), hitFrames = graph.import("hit transforms", storage.frames);
    const rayValues = graph.import("ray values", storage.values), hitOrder = graph.import("hit order", storage.order);
    const hits = graph.import("hit count", storage.indirect);
    // All tiles see the same TLAS. A single writer stores each instance's
    // transforms, and only a later dispatch reads them.
    graph.addClear(hitFrames);
    const x = Math.ceil(plan.w / 8), y = Math.ceil(plan.h / 8);
    for (const rayTile of this.tiles) {
      const resources = { ...scene, hitQueue, hitFrames, rayValues, hitOrder, rayTile };
      graph.addClear(hitQueue, 0, headerBytes);
      graph.addClear(rayValues); // Misses and rejected directions have zero contribution.
      graph.addDispatch(kernels.traceHits, resources, x, y);
      graph.addDispatch(kernels.hitOffsets, resources, 1);
      // Indirect arguments must not alias a writable storage binding.
      graph.addBufferCopy(hitQueue, 0, hits, indirectBytes);
      graph.addDispatchIndirect(kernels.groupHits, resources, hits);
      graph.addDispatchIndirect(kernels.shadeHits, resources, hits);
      graph.addDispatch(kernels.indirectLight, resources, x, y);
    }
  }

  dispose() {
    if (this.storage) for (const b of Object.values(this.storage)) b.destroy();
    this.storage = undefined;
  }
}
