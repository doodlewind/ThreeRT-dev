/// <reference types="@webgpu/types" />
import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { texture, uv } from "three/tsl";
import { RenderGraph } from "../src/hybrid/graph/graph.ts";
import { HitQueue, planTiles, rayCapacity, type RayCells } from "../src/hybrid/passes/hits/hit-queue.ts";
import { frameBytes, headerBytes, maxBinHits, originValues, rayBytes, shadeWidth, valueBytes } from "../src/hybrid/passes/hits/hit-queue-wgsl.ts";
import { inputsWGSL, surfaceMapMask } from "../src/hybrid/tables/materials/inputs.ts";
import { checkHybridOptions, emptyStats } from "../src/hybrid/settings/options.ts";
import { SurfacePrograms } from "../src/hybrid/tables/materials/programs.ts";
import { type Kernel, Shader } from "../src/hybrid/graph/shader.ts";
import { hitAt, HitRow, materialAt, MaterialProperties } from "../src/hybrid/tables/materials/layout.ts";
import { compileNodeMaterial } from "../src/tsl.ts";

test("scheduling options accept zero and reject invalid budgets and switches", () => {
  checkHybridOptions({ materialBinning: true, materialBinBudgetMiB: 0 });
  for (const value of [-1, NaN, Infinity, "4" as never]) {
    assert.throws(() => checkHybridOptions({ materialBinBudgetMiB: value }), /materialBinBudgetMiB/);
  }
  assert.throws(() => checkHybridOptions({ materialBinning: 1 as never }), /materialBinning/);
});

test("map specialization keeps shadow reads separate and shares only identical ORM lookups", () => {
  const row = new Float32Array(HitRow.size / 4);
  const props = new Float32Array(MaterialProperties.size / 4);
  const surface = (mask: number) => inputsWGSL("", true, 0, false, false, mask).split("fn standardSurface")[1]
    .split("struct ShadedHit")[0];
  row[hitAt.map] = -1;
  assert.doesNotMatch(surface(surfaceMapMask(row, props)), /mapAt\(/);
  row[hitAt.roughnessMap] = row[hitAt.metalnessMap] = 1;
  const shared = surfaceMapMask(row, props);
  assert.equal(surface(shared).match(/mapAt\(/g)?.length, 1);
  assert.match(surface(shared), /rg\.b/);
  row[hitAt.roughnessMap] = row[hitAt.metalnessMap] = 8;
  assert.equal(surfaceMapMask(row, props), shared);
  row[hitAt.roughnessMap] = 0;
  const mixed = surface(shared | surfaceMapMask(row, props));
  assert.equal(mixed.match(/mapAt\(/g)?.length, 2);
  assert.match(mixed, /mapAt\(row\.maps\.w/);
  row[hitAt.map] = row[hitAt.emissiveMap] = row[hitAt.roughnessMap] = 2;
  props[materialAt.normalMap] = props[materialAt.clearcoatMap] = props[materialAt.clearcoatRoughnessMap] = 2;
  assert.equal(surface(surfaceMapMask(row, props)).match(/mapAt\(/g)?.length, 7);
});

const MiB = 1024 * 1024;
const limits = {
  maxStorageBuffersPerShaderStage: 16,
  maxStorageBufferBindingSize: 128 * MiB,
  maxBufferSize: 256 * MiB,
  maxUniformBuffersPerShaderStage: 12,
  minUniformBufferOffsetAlignment: 256,
  maxComputeWorkgroupsPerDimension: 65535,
} as GPUSupportedLimits;

test("the tile budget covers all rays, rank bits, last workgroup, and all six buffers", () => {
  for (const [width, height, samples] of [
    [1, 1, 1], [480, 270, 7], [641, 401, 5], [1920, 1080, 24], [8191, 103, 128], [16001, 2, 128],
  ]) {
    for (const budget of [16, 32, 64, 96]) {
      const max = rayCapacity(limits, budget * MiB, 2048, width, height, samples);
      assert.ok(max >= samples && max <= maxBinHits);
      const { w, h, capacity, count } = planTiles(width, height, samples, max);
      assert.ok(capacity <= max && capacity === w * h * samples);
      assert.equal(count, Math.ceil(width / w) * Math.ceil(height / h));
      assert.ok(Math.ceil(capacity / shadeWidth) <= limits.maxComputeWorkgroupsPerDimension);
      const bytes = headerBytes + 12 + 2048 * frameBytes + count * 256 +
        (rayBytes + 4) * capacity + valueBytes * (capacity + originValues * w * h);
      assert.ok(bytes <= budget * MiB);
    }
  }
  // A full grid fits just below the next power-of-two tier. Include the
  // transform table, histogram, dispatch arguments and dynamic alignment.
  const bytes = 480 * 270 * (7 * 44 + 16) + 2048 * frameBytes + headerBytes + 12 + 256;
  const tiles = (budget: number) => planTiles(480, 270, 7, rayCapacity(limits, budget, 2048, 480, 270, 7)).count;
  assert.equal(tiles(bytes), 1);
  assert.equal(tiles(bytes - 1), 2);
  const narrow = { ...limits, maxComputeWorkgroupsPerDimension: 2 } as GPUSupportedLimits;
  assert.equal(rayCapacity(narrow, 64 * MiB, 0, 16, 16, 1), 2 * shadeWidth);
  // A pathological number of aligned tile descriptors can exhaust a tiny budget.
  assert.equal(rayCapacity(limits, MiB, 2048, 8191, 103, 128), 0);
  assert.equal(rayCapacity(limits, 0, 1, 1, 1, 1), 0);
  assert.equal(rayCapacity(limits, 2 * MiB, 65536, 480, 270, 7), 0);
  assert.equal(rayCapacity(limits, 64 * MiB, 65536, 480, 270, 7), 1 << 20);
});

test("automatic scheduling avoids tiny batches while retaining single tiles and explicit comparisons", () => {
  const device = { limits } as GPUDevice;
  const queue = new HitQueue(device, 4);
  const large = { width: 480, height: 270, samples: 7 }, small = { width: 80, height: 60, samples: 7 };
  assert.equal(queue.blocker(9, 2048, [large], true), "budget");
  assert.equal(queue.blocker(9, 2048, [large]), null);
  assert.equal(queue.blocker(9, 2048, [small], true), null);
  // Everyone who has rays needs the room.
  assert.equal(queue.blocker(9, 2048, [small, large], true), "budget");
  assert.equal(new HitQueue(device, 8).blocker(9, 2048, [large], true), null);
  assert.equal(queue.blocker(13, 2048, [small]), "limits");
});

test("one allocation serves every grid, covers odd edge tiles and follows its views and disposal", t => {
  if (!("GPUBufferUsage" in globalThis)) {
    Reflect.set(globalThis, "GPUBufferUsage", { STORAGE: 128, UNIFORM: 64, COPY_DST: 8, COPY_SRC: 4, INDIRECT: 256 });
    t.after(() => { Reflect.deleteProperty(globalThis, "GPUBufferUsage"); });
  }
  Reflect.set(globalThis, "GPUShaderStage", { COMPUTE: 4 });
  let created = 0, destroyed = 0, groups = 0, copies = 0, direct = 0, indirect = 0;
  let offsets = new Uint32Array();
  const device = {
    limits,
    createBuffer({ size }: GPUBufferDescriptor) {
      created++;
      return { size, destroy() { destroyed++; } };
    },
    createBindGroup() { groups++; return {}; },
    createBindGroupLayout() { return {}; },
    createPipelineLayout() { return {}; },
    createShaderModule() { return {}; },
    createComputePipeline() { return {}; },
    queue: {
      writeBuffer(_buffer: GPUBuffer, _offset: number, data: Uint32Array) {
        offsets = data.slice();
      },
      submit() {},
    },
    createCommandEncoder: () => encoder,
  } as unknown as GPUDevice;
  const encoder = {
    finish() {},
    clearBuffer() {},
    copyBufferToBuffer(src: GPUBuffer, _a: number, dst: GPUBuffer, _b: number, size: number) {
      assert.notEqual(src, dst);
      assert.equal(size, 12);
      copies++;
    },
    beginComputePass() {
      return {
        setPipeline() {}, setBindGroup() {}, end() {},
        dispatchWorkgroups() { direct++; },
        dispatchWorkgroupsIndirect() { indirect++; },
      };
    },
  } as unknown as GPUCommandEncoder;
  // Each entry point sees the tile and the queue.
  const names = ["hitOffsets", "groupHits", "trace", "shade", "light"] as const;
  const shader = new Shader("hits", `@group(0) var<uniform> rayTile: vec4u;
@group(0) var<storage, read_write> hitQueue: array<vec4u>;
${names.map(name => `fn ${name}() { hitQueue[0] = rayTile; }`).join("\n")}`);
  const kernels = Object.fromEntries(names.map(name => [name, shader.kernel(name)])) as Record<typeof names[number], Kernel>;
  const graph = new RenderGraph(device);
  let frame = 0, whole = 0;
  const record = (runs: number[], slots: number, grids: RayCells[]) => {
    graph.beginRecording(++frame);
    const rays = queue.begin(graph, kernels, slots, grids, stats);
    for (const grid of runs) rays.run(grid, kernels, {}, (kernel, resources, w, h, all) => {
      whole += Number(all);
      graph.addDispatch(kernel, resources, w, h);
    });
    graph.endRecordingAndExecute();
  };
  const stats = emptyStats();
  const cells = { width: 641, height: 401, samples: 5 }, probes = { width: 300, height: 1, samples: 64 };
  const queue = new HitQueue(device, 16);
  record([0], 8, [cells]);
  const count = stats.materialBinTiles;
  assert.ok(count > 1 && stats.materialBinBytes <= 16 * MiB);
  assert.equal(offsets.byteLength, count * 256);
  let area = 0;
  for (let i = 0; i < count; i++) {
    const [x, y, w, h] = offsets.subarray(64 * i, 64 * i + 4);
    assert.ok(x + w <= cells.width && y + h <= cells.height);
    area += w * h;
  }
  assert.equal(area, cells.width * cells.height);
  assert.deepEqual([copies, direct, indirect, whole], [count, 3 * count, 2 * count, 0]);
  // Glass is a second run of the same cells, with the same buffers.
  copies = direct = indirect = 0;
  record([0, 0], 8, [cells]);
  assert.deepEqual([copies, direct, indirect], [2 * count, 6 * count, 4 * count]);
  assert.deepEqual([created, groups, destroyed], [6, 5 * count, 0]);
  record([0], 9, [cells]);
  assert.equal(created - destroyed, 6);
  record([0], 9, [{ ...cells, height: 402 }]);
  assert.equal(created - destroyed, 6);
  // The probes share the memory of the picture and have a tile of their own.
  const { materialBinBytes } = stats;
  record([0, 1], 9, [{ ...cells, height: 402 }, probes]);
  assert.equal(whole, 2);
  assert.equal(created - destroyed, 6);
  assert.equal(stats.materialBinTiles, count + 1);
  assert.equal(stats.materialBinBytes, materialBinBytes + 256);
  assert.deepEqual([...offsets.subarray(64 * count, 64 * count + 4)], [0, 0, 300, 1]);
  queue.dispose();
  queue.dispose();
  assert.equal(created, destroyed);
});
