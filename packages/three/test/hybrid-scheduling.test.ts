/// <reference types="@webgpu/types" />
import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { positionLocal, texture, uv, vec3 } from "three/tsl";
import { DeformationWarmup } from "../src/hybrid/deformation-warmup.ts";
import { RenderGraph } from "../src/hybrid/graph/graph.ts";
import { HitQueue, planTiles, rayCapacity } from "../src/hybrid/tracing/hit-queue.ts";
import { frameBytes, headerBytes, maxBinHits, rayBytes, shadeWidth } from "../src/hybrid/tracing/hit-queue-wgsl.ts";
import { inputsWGSL, surfaceMapMask } from "../src/hybrid/materials/inputs.ts";
import { checkHybridOptions, emptyStats } from "../src/hybrid/settings/options.ts";
import type { HitBatch } from "../src/hybrid/view/program.ts";
import { SurfacePrograms } from "../src/hybrid/materials/programs.ts";
import { Shader } from "../src/hybrid/graph/shader.ts";
import { compileNodeMaterial } from "../src/tsl.ts";

test("scheduling options accept zero and reject invalid budgets and switches", () => {
  checkHybridOptions({ materialWarmupMs: 0, materialBinning: true, materialBinBudgetMiB: 0 });
  for (const key of ["materialWarmupMs", "materialBinBudgetMiB"]) {
    for (const value of [-1, NaN, Infinity, "4"]) {
      assert.throws(() => checkHybridOptions({ [key]: value }), new RegExp(key));
    }
  }
  assert.throws(() => checkHybridOptions({ materialBinning: 1 as never }), /materialBinning/);
});

test("automatic sorting counts texture sample sites once per resident program without capturing textures", () => {
  const image = new T.DataTexture();
  const node = new T.MeshBasicNodeMaterial();
  node.colorNode = texture(image, uv()).rgb.add(texture(image, uv().mul(2)).rgb);
  const compiled = compileNodeMaterial(node, { hybrid: { extraResources: true } });
  assert.equal(compiled.textures.length, 1);
  assert.equal(compiled.textureSamples, 2);
  const table = new SurfacePrograms();
  const submit = (count: number, samples: number, programs = table) => {
    programs.begin();
    for (let i = 0; i < count; i++) {
      const fn = { ...compiled, name: "p" + samples + "_" + i, textureSamples: samples };
      for (let copy = 0; copy < 8; copy++) programs.use(fn);
    }
    programs.finish();
    for (const record of programs.programs) assert.ok(!("textures" in record));
    return programs.textureHeavy;
  };
  assert.equal(submit(32, 2), false);
  assert.equal(submit(8, 32), false);
  assert.equal(submit(16, 4), false);
  assert.equal(submit(24, 4), true);
  assert.equal(submit(2, 4, new SurfacePrograms(table)), true);
  assert.equal(submit(2, 4), true);
  assert.equal(submit(1, 1), false);
  assert.equal(submit(16, 8), true);
  assert.equal(submit(0, 0), false);
});

function warmup(budget = 1000) {
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 3;
  camera.updateMatrixWorld();
  const material = new T.MeshBasicNodeMaterial();
  material.positionNode = positionLocal.add(vec3(0.01));
  const mesh = new T.Mesh(new T.PlaneGeometry(0.2, 0.2), material);
  mesh.position.x = 1.2;
  mesh.geometry.computeBoundingSphere();
  const visible = new T.Mesh(new T.PlaneGeometry(), new T.MeshBasicMaterial());
  const normal = new T.MeshBasicNodeMaterial();
  const buffer = new T.StorageBufferAttribute(4, 3);
  scene.add(mesh, visible);
  const work = new DeformationWarmup(budget);
  const frame = (options: {
    key?: string;
    skip?: boolean;
    storage?: T.StorageBufferAttribute;
    before?: () => void;
    build?: () => void;
  } = {}) => {
    const stats = emptyStats();
    const stages: boolean[] = [];
    let draws = 0;
    scene.updateMatrixWorld();
    work.begin(scene, camera, options.key ?? "view");
    if (!options.skip) work.consider(scene, mesh, options.storage ?? buffer);
    const retained = work.retained.has(normal);
    options.before?.();
    for (const lit of [false, true]) {
      const draw = work.wrap(scene, camera, () => { draws++; }, lit, stats, (object, source) => {
        assert.equal(object, mesh);
        assert.equal(source, material);
        options.build?.();
        stages.push(lit);
        return lit ? material : normal;
      });
      // The first view provides the real context. Another draw in that
      // view must never consume a second stage in the same frame.
      for (let i = 0; i < 2; i++)
        draw(visible, scene, camera, visible.geometry, visible.material, null, null!, null!);
    }
    work.end();
    assert.equal(draws, 4);
    assert.equal(stats.prewarmedStages, stages.length);
    assert.ok(stages.length <= 1);
    assert.equal(work.retained.size, 0);
    return { stage: stages[0], ms: stats.materialWarmupMs, retained };
  };
  return { frame, mesh, camera, work, scene, normal, material };
}

test("a single graph can overrun the warmup budget and charges subsequent frames", t => {
  const { frame } = warmup(2);
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  assert.deepEqual(frame({ build: () => { clock += 5; } }), { stage: false, ms: 5, retained: false });
  for (let i = 0; i < 2; i++) assert.deepEqual(frame(), { stage: undefined, ms: 0, retained: true });
  assert.equal(frame().stage, true);
  assert.equal(frame().stage, undefined);
});

test("staged draws track view, geometry, buffer and node replacement, and drop absent objects", () => {
  const { frame, mesh, material, work, normal } = warmup();
  assert.equal(frame().stage, false);
  assert.equal(frame().stage, true);
  assert.equal(frame().stage, undefined);
  material.needsUpdate = true;
  assert.equal(frame().stage, false);
  material.positionNode = positionLocal.add(vec3(0.02));
  assert.equal(frame().stage, false);
  mesh.geometry = mesh.geometry.clone();
  assert.equal(frame().stage, false);
  assert.equal(frame({ storage: new T.StorageBufferAttribute(4, 3) }).stage, false);
  assert.equal(frame({ key: "other" }).stage, false);
  assert.equal(frame({ key: "other", skip: true }).retained, false);
  assert.equal(frame({ key: "other" }).stage, false);
  assert.equal(frame({ before: () => work.drawn(mesh, normal) }).stage, undefined);
  assert.equal(frame().stage, undefined);
  work.clear();
  assert.equal(frame().stage, false);
});

test("preparation respects live visibility, layers, render hooks and late edits", () => {
  const { frame, mesh, camera, scene, material } = warmup();
  mesh.geometry.boundingSphere = null;
  assert.equal(frame().stage, undefined);
  assert.equal(mesh.geometry.boundingSphere, null);
  mesh.geometry.computeBoundingSphere();
  mesh.position.x = 0;
  assert.equal(frame().stage, undefined);
  mesh.position.x = 1.2;
  scene.userData.threeRTPrewarm = false;
  assert.equal(frame().stage, undefined);
  delete scene.userData.threeRTPrewarm;
  camera.layers.set(3);
  assert.equal(frame().stage, undefined);
  camera.layers.set(0);
  mesh.onBeforeRender = () => assert.fail("unexpected render hook");
  assert.equal(frame().stage, undefined);
  mesh.onBeforeRender = T.Object3D.prototype.onBeforeRender;
  assert.equal(frame({ before: () => { material.visible = false; } }).stage, undefined);
  material.visible = true;
  assert.equal(frame({ before: () => { scene.remove(mesh); } }).stage, undefined);
  scene.add(mesh);
  assert.equal(frame().stage, false);
});

test("map specialization keeps shadow reads separate and shares only identical ORM lookups", () => {
  const row = new Float32Array(24);
  const props = new Float32Array(104);
  const surface = (mask: number) => inputsWGSL("", true, 0, false, false, mask).split("fn standardSurface")[1]
    .split("struct ShadedHit")[0];
  row[12] = -1;
  assert.doesNotMatch(surface(surfaceMapMask(row, props)), /mapAt\(/);
  row[14] = row[15] = 1;
  const shared = surfaceMapMask(row, props);
  assert.equal(surface(shared).match(/mapAt\(/g)?.length, 1);
  assert.match(surface(shared), /rg\.b/);
  row[14] = row[15] = 8;
  assert.equal(surfaceMapMask(row, props), shared);
  row[14] = 0;
  const mixed = surface(shared | surfaceMapMask(row, props));
  assert.equal(mixed.match(/mapAt\(/g)?.length, 2);
  assert.match(mixed, /mapAt\(row\.maps\.w/);
  row[12] = row[13] = row[14] = props[42] = props[54] = props[55] = 2;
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
        (rayBytes + 4) * capacity + 16 * (capacity + w * h);
      assert.ok(bytes <= budget * MiB);
    }
  }
  // A full grid fits just below the next power-of-two tier. Include the
  // transform table, histogram, dispatch arguments and dynamic alignment.
  const bytes = 480 * 270 * (7 * 52 + 16) + 2048 * frameBytes + headerBytes + 12 + 256;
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
  const queue = new HitQueue(device, 7, 4);
  assert.equal(queue.blocker(9, 2048, 480, 270, true), "budget");
  assert.equal(queue.blocker(9, 2048, 480, 270), null);
  assert.equal(queue.blocker(9, 2048, 80, 60, true), null);
  assert.equal(new HitQueue(device, 7, 8).blocker(9, 2048, 480, 270, true), null);
});

test("a single allocation covers odd edge tiles and follows pipeline switches and disposal", t => {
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
    },
  } as unknown as GPUDevice;
  const encoder = {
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
  const names = ["traceHits", "hitOffsets", "groupHits", "shadeHits", "indirectLight"];
  const batch = () => {
    const shader = new Shader("hits", `@group(0) var<uniform> rayTile: vec4u;
@group(0) var<storage, read_write> hitQueue: array<vec4u>;
${names.map(name => `fn ${name}() { hitQueue[0] = rayTile; }`).join("\n")}`);
    return Object.fromEntries(names.map(name => [name, shader.kernel(name)])) as HitBatch;
  };
  const graph = new RenderGraph(device);
  let frame = 0;
  const record = (kernels: HitBatch, slots: number) => {
    graph.beginRecording(++frame);
    queue.record(graph, kernels, {}, slots, stats);
    graph.endRecordingAndExecute(encoder);
  };
  const stats = { ...emptyStats(), rayWidth: 641, rayHeight: 401 };
  const queue = new HitQueue(device, 5, 16);
  const trace = batch();
  record(trace, 8);
  const count = stats.materialBinTiles;
  assert.ok(count > 1 && stats.materialBinBytes <= 16 * MiB);
  assert.equal(offsets.byteLength, count * 256);
  let area = 0;
  for (let i = 0; i < count; i++) {
    const [x, y, w, h] = offsets.subarray(64 * i, 64 * i + 4);
    assert.ok(x + w <= stats.rayWidth && y + h <= stats.rayHeight);
    area += w * h;
  }
  assert.equal(area, stats.rayWidth * stats.rayHeight);
  assert.deepEqual([copies, direct, indirect], [count, 3 * count, 2 * count]);
  record(trace, 8);
  assert.deepEqual([created, groups, destroyed], [6, 5 * count, 0]);
  record(batch(), 8);
  assert.deepEqual([created, groups, destroyed], [6, 10 * count, 0]);
  record(trace, 9);
  assert.equal(created - destroyed, 6);
  stats.rayHeight++;
  record(trace, 9);
  assert.equal(created - destroyed, 6);
  queue.dispose();
  queue.dispose();
  assert.equal(created, destroyed);
});
