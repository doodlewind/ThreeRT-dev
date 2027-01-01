/// <reference types="@webgpu/types" />
import { frameBytes, headerBytes, maxBinHits, originValues, rayBytes, shadeWidth, tileBytes, valueBytes } from "./hit-queue-wgsl.ts";
import type { Handle, RenderGraph, Resources } from "../../graph/graph.ts";
import type { Kernel } from "../../graph/shader.ts";
import type { HybridStats } from "../../settings/options.ts";
import { rayBuffers } from "../../shared/limits.ts";
import type { SortKernels } from "../../shared/program.ts";

// Budget all six buffers for the worst case (every sample hits). A smaller
// queue changes only the tiling. It cannot change the sampling sequence.
const orderBytes = 4, indirectBytes = 12;
const sampleBytes = rayBytes + valueBytes + orderBytes, originBytes = originValues * valueBytes;
// Small tiles pay a full scan, five dispatches and an indirect argument
// copy each. Keep single-tile views and explicit comparisons available.
const minAutomaticTileRays = 1 << 17;
/** Storage buffers that it adds to those of the rays. */
export const queueTables = 4;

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
  const alignment = Math.max(limits.minUniformBufferOffsetAlignment, tileBytes);
  const limit = Math.min(
    (budget - fixed) / (sampleBytes + originBytes / samples),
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
  if (all > tier && all <= limit && fixed + all * sampleBytes + width * height * originBytes + alignment <= budget)
    return all;
  for (let rays = tier; rays >= samples; rays /= 2) {
    const pixels = Math.floor(rays / samples);
    const rows = Math.floor(pixels / Math.min(width, pixels));
    const tiles = Math.ceil(width / pixels) * Math.ceil(height / rows) * alignment;
    const bytes = fixed + rays * sampleBytes + pixels * originBytes + tiles;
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

/** A grid of cells that send rays, each of them no more than `samples`. */
export interface RayCells { width: number; height: number; samples: number; }
interface Grid { cells: RayCells; w: number; h: number; tiles: GPUBufferBinding[]; }

/** What a frame has of the queue. Everyone who traces uses the same memory, one after the other. */
export class QueueFrame {
  private readonly graph: RenderGraph;
  private readonly sort: SortKernels;
  private readonly grids: readonly Grid[];
  private readonly resources: Resources & Record<"hitQueue" | "hitFrames" | "rayValues" | "hitOrder", Handle<GPUBuffer>>;
  private readonly hits: Handle<GPUBuffer>;

  constructor(graph: RenderGraph, sort: SortKernels, storage: Storage, grids: readonly Grid[]) {
    this.graph = graph;
    this.sort = sort;
    this.grids = grids;
    this.resources = {
      hitQueue: graph.import("hit queue", storage.queue), hitFrames: graph.import("hit transforms", storage.frames),
      rayValues: graph.import("ray values", storage.values), hitOrder: graph.import("hit order", storage.order),
    };
    this.hits = graph.import("hit count", storage.indirect);
    // All see the same TLAS. A single writer stores each instance's
    // transforms, and only a later dispatch reads them.
    graph.addClear(this.resources.hitFrames);
  }

  /** Traces the rays of a grid, shades the hits that need it, and lets `light` take what they brought. `dispatch` runs
   * the first and the last of these for a tile, or for the whole grid if it is not divided. The values need no clear:
   * `light` skips the same rays as `trace`. */
  run(grid: number, { trace, shade, light }: Record<"trace" | "shade" | "light", Kernel>, scene: Resources,
      dispatch: (kernel: Kernel, resources: Resources, w: number, h: number, whole: boolean) => void) {
    const { graph, sort, hits } = this, { w, h, tiles } = this.grids[grid]!, { hitQueue } = this.resources;
    for (const rayTile of tiles) {
      const resources = { ...scene, ...this.resources, rayTile };
      graph.addClear(hitQueue, 0, headerBytes);
      dispatch(trace, resources, w, h, tiles.length === 1);
      graph.addDispatch(sort.hitOffsets, resources, 1);
      // Indirect arguments must not alias a writable storage binding.
      graph.addBufferCopy(hitQueue, 0, hits, indirectBytes);
      graph.addDispatchIndirect(sort.groupHits, resources, hits);
      graph.addDispatchIndirect(shade, resources, hits);
      dispatch(light, resources, w, h, tiles.length === 1);
    }
  }
}

export class HitQueue {
  private readonly device: GPUDevice;
  private readonly alignment: number;
  private readonly budget: number;
  private storage?: Storage;
  private grids: Grid[] = [];
  private bytes = 0;

  constructor(device: GPUDevice, budgetMiB = 64) {
    this.device = device;
    this.budget = budgetMiB * 1024 * 1024;
    this.alignment = Math.max(device.limits.minUniformBufferOffsetAlignment, tileBytes);
  }

  /** Why a view has no queue for these grids. */
  blocker(storage: number, slots: number, grids: readonly RayCells[], automatic = false) {
    const { limits } = this.device;
    if (!(storage + queueTables <= rayBuffers(limits) && limits.maxUniformBuffersPerShaderStage >= 2 &&
        matrixBytes(slots) <= Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize))) return "limits";
    for (const { width, height, samples } of grids) {
      const capacity = rayCapacity(limits, this.budget, slots, width, height, samples);
      if (!capacity || (automatic && capacity < minAutomaticTileRays && capacity < width * height * samples)) return "budget";
    }
    return null;
  }

  private prepare(slots: number, wanted: readonly RayCells[]) {
    const { device, alignment } = this, matrices = matrixBytes(slots);
    if (this.storage && this.storage.frames.size >= matrices && this.grids.length === wanted.length && wanted.every((next, i) => {
      const { cells } = this.grids[i]!;
      return cells.width === next.width && cells.height === next.height && cells.samples === next.samples;
    })) return this.storage;
    this.dispose();
    const plans = wanted.map(({ width, height, samples }) =>
      planTiles(width, height, samples, rayCapacity(device.limits, this.budget, slots, width, height, samples)));
    const capacity = Math.max(...plans.map(plan => plan.capacity));
    const values = Math.max(...plans.map(({ capacity, w, h }) => capacity + originValues * w * h));
    const count = plans.reduce((sum, plan) => sum + plan.count, 0);
    const buffer = (size: number, usage = GPUBufferUsage.STORAGE) => device.createBuffer({
      size, usage: usage | GPUBufferUsage.COPY_DST,
    });
    const storage = this.storage = {
      queue: buffer(headerBytes + capacity * rayBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC),
      frames: buffer(matrices),
      values: buffer(values * valueBytes),
      order: buffer(capacity * orderBytes),
      tiles: buffer(count * alignment, GPUBufferUsage.UNIFORM),
      indirect: buffer(indirectBytes, GPUBufferUsage.INDIRECT),
    };
    this.bytes = Object.values(storage).reduce((sum, b) => sum + b.size, 0);
    const data = new Uint32Array(count * alignment / 4);
    let next = 0;
    this.grids = plans.map(({ w, h }, i) => {
      const cells = wanted[i]!, tiles: GPUBufferBinding[] = [];
      for (let y = 0; y < cells.height; y += h) for (let x = 0; x < cells.width; x += w) {
        const offset = next++ * alignment;
        data.set([x, y, Math.min(w, cells.width - x), Math.min(h, cells.height - y), cells.samples], offset / 4);
        tiles.push({ buffer: storage.tiles, offset, size: tileBytes });
      }
      return { cells, w, h, tiles };
    });
    device.queue.writeBuffer(storage.tiles, 0, data);
    return storage;
  }

  begin(graph: RenderGraph, sort: SortKernels, slots: number, grids: readonly RayCells[], stats: HybridStats) {
    const storage = this.prepare(slots, grids);
    stats.materialBinBytes = this.bytes;
    stats.materialBinTiles = this.grids.reduce((sum, { tiles }) => sum + tiles.length, 0);
    return new QueueFrame(graph, sort, storage, this.grids);
  }

  dispose() {
    if (this.storage) for (const b of Object.values(this.storage)) b.destroy();
    this.storage = undefined;
    this.grids = [];
  }
}
