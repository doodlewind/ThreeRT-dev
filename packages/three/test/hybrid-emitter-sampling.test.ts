/// <reference types="@webgpu/types" />
import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { RenderGraph } from "../src/hybrid/graph/graph.ts";
import { EmitterFeedback } from "../src/hybrid/passes/reflections/emitter-feedback.ts";
import { emitterCapacity, ReflectionEmitters } from "../src/hybrid/passes/reflections/emitter-sampling.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";

function proposals() {
  const data = ViewParams.create();
  const feedback = new EmitterFeedback();
  const emitters = new ReflectionEmitters(data, feedback);
  const bounds = (i: number) => data.emitterBounds.subarray(4*i, 4*i + 4);
  emitters.begin();
  function add(object: T.Mesh, geometry: T.BufferGeometry, power: number, count: number, start: number, length: number) {
    const emitter = emitters.prepare(geometry, power, count, start, length);
    if (emitter) for (let i = 0; i < count; i++) emitters.place(emitter, object, i, i);
  }
  return { data, emitters, feedback, bounds, add };
}

test("merged luminous islands have separate bounds, refreshed on edits and draw range changes", () => {
  const { emitters, bounds, data, add } = proposals();
  const geometry = new T.BufferGeometry();
  const position = new T.Float32BufferAttribute([
    -5, -1, 0, -3, -1, 0, -4, 1, 0,
    3, -1, 0, 5, -1, 0, 4, 1, 0,
  ], 3);
  geometry.setAttribute("position", position);
  geometry.setIndex([0, 1, 2, 3, 4, 5]);
  const mesh = new T.Mesh(geometry);
  add(mesh, geometry, 8, 1, 0, 6);
  assert.equal(data.emitterCount, 2);
  assert.equal(bounds(0)[0], -4);
  assert.equal(bounds(1)[0], 4);
  assert.equal(bounds(0)[3], Math.fround(Math.SQRT2));

  emitters.begin();
  position.setX(4, 7);
  position.needsUpdate = true;
  add(mesh, geometry, 8, 1, 0, 6);
  assert.equal(bounds(1)[0], 5);
  emitters.begin();
  add(mesh, geometry, 8, 1, 3, 3);
  assert.equal(data.emitterCount, 1);
  assert.equal(bounds(0)[0], 5);
  emitters.begin();
  geometry.index!.set([0, 1, 2], 3);
  geometry.index!.needsUpdate = true;
  add(mesh, geometry, 8, 1, 3, 3);
  assert.equal(bounds(0)[0], -4);
});

test("shared emission bounds keep the brightest proposal and respect the fixed capacity", () => {
  const { emitters, bounds, data, add } = proposals();
  const geometry = new T.PlaneGeometry().toNonIndexed();
  const mesh = new T.Mesh(geometry);
  for (const power of [1, 3, 2]) add(mesh, geometry, power, 1, 0, 6);
  assert.equal(data.emitterCount, 1);
  assert.ok(Math.abs(data.emitterPower[0] - 6 / Math.PI) < 1e-6);
  for (let i = 1; i <= emitterCapacity; i++) {
    mesh.matrixWorld.makeTranslation(i, 0, 0);
    add(mesh, geometry, 4, 1, 0, 6);
  }
  assert.equal(data.emitterCount, emitterCapacity);
  assert.equal(bounds(0)[0], emitterCapacity);
  emitters.begin();
  assert.equal(data.emitterCount, 0);
});

test("instance and parent transforms update without refitting static geometry", () => {
  const { emitters, bounds, data, add } = proposals();
  const geometry = new T.PlaneGeometry();
  const mesh = new T.InstancedMesh(geometry, new T.MeshBasicMaterial(), 2);
  mesh.matrixWorld.makeScale(2, 1, 1);
  mesh.setMatrixAt(1, new T.Matrix4().makeTranslation(3, 0, 0));
  add(mesh, geometry, 5, 2, 0, 6);
  assert.equal(data.emitterCount, 2);
  assert.equal(bounds(1)[0], 6);
  assert.equal(bounds(1)[3], Math.fround(Math.SQRT2));
  emitters.begin();
  mesh.setMatrixAt(1, new T.Matrix4().makeTranslation(4, 0, 0));
  add(mesh, geometry, 5, 2, 0, 6);
  assert.equal(bounds(1)[0], 8);
  emitters.begin();
  add(mesh, geometry, Infinity, 2, 0, 6);
  add(mesh, geometry, 5, 0, 0, 6);
  add(mesh, geometry, 5, 2, 0, 9);
  geometry.index!.setUsage(T.DynamicDrawUsage);
  add(mesh, geometry, 5, 2, 0, 6);
  assert.equal(data.emitterCount, 0);
});

test("uniform-only views bound the CPU walk without keeping per-instance transforms", () => {
  const data = ViewParams.create();
  const emitters = new ReflectionEmitters(data);
  const geometry = new T.PlaneGeometry();
  const mesh = new T.InstancedMesh(geometry, new T.MeshBasicMaterial(), emitterCapacity);
  for (let i = 0; i < emitterCapacity; i++) mesh.setMatrixAt(i, new T.Matrix4().makeTranslation(i, 0, 0));
  emitters.begin();
  const light = emitters.prepare(geometry, 2, 100000, 0, 6)!;
  assert.equal(light.limit, emitterCapacity);
  emitters.retainRange(light, mesh, Int32Array.from({ length: emitterCapacity }, (_, i) => i), 0, 100000);
  assert.equal(data.emitterCount, emitterCapacity);
  assert.equal(data.ranksEmitters, 0);
  assert.equal(emitters.feedback, undefined);
});

test("large light batches respect both remaining region and triangle capacity", () => {
  const { emitters } = proposals();
  const plane = new T.PlaneGeometry();
  const mesh = new T.Mesh(plane);
  const light = emitters.prepare(plane, 2, 100000, 0, 6)!;
  assert.equal(light.limit, 16384);
  emitters.place(light, mesh, 0, 0);
  assert.equal(emitters.prepare(plane, 2, 100000, 0, 6)!.limit, 16383);
  const dense = new T.PlaneGeometry(1, 1, 32, 64);
  assert.equal(emitters.prepare(dense, 2, 100000, 0, 3*4096)!.limit, 63);
  emitters.begin();
  assert.equal(emitters.prepare(dense, 2, 100000, 0, 3*4096)!.limit, 64);
});

test("welds unindexed seams but preserves every disconnected piece in the hit lookup", () => {
  const { emitters } = proposals();
  const points: number[] = [];
  for (let i = 0; i < 24; i++) {
    const x = 2 * i;
    points.push(x, 0, 0, x+1, 0, 0, x, 1, 0, x, 1, 0, x+1, 0, 0, x+1, 1, 0);
  }
  const geometry = new T.BufferGeometry().setAttribute("position", new T.Float32BufferAttribute(points, 3));
  const light = emitters.prepare(geometry, 8, 1, 0, points.length/3)!;
  assert.equal(light.shape.regions.length, 24);
  assert.deepEqual([...light.shape.triangles], Array.from({ length: 48 }, (_, i) => i >> 1));
  assert.equal(emitters.prepare(geometry, 3, 1, 0, points.length/3)?.shape, light.shape);
  const section = emitters.prepare(geometry, 8, 1, 6, 6)!;
  assert.deepEqual([...section.shape.triangles], [0, 0]);
  assert.equal(section.shape.regions[0].sphere.center.x, 2.5);
});

test("slot order, moving emitters, removals, resets and slot reuse preserve only valid scores", t => {
  for (const [key, value] of Object.entries({ GPUBufferUsage: { STORAGE: 128, COPY_DST: 8 }, GPUShaderStage: { COMPUTE: 4 } })) if (!(key in globalThis)) {
    Reflect.set(globalThis, key, value);
    t.after(() => { Reflect.deleteProperty(globalThis, key); });
  }
  let table = new Uint32Array(), bytes = 0, releases = 0, ranked = 0;
  const clears: number[] = [];
  const device = {
    createBuffer({ size }: GPUBufferDescriptor) {
      return { size, destroy() { releases++; } };
    },
    queue: {
      writeBuffer(buffer: GPUBuffer, offset: number, src: Uint32Array, first: number, count: number) {
        assert.ok(offset + count*4 <= buffer.size);
        bytes += 4 * count;
        if (first === 0) table = src.slice(0, count);
      },
      submit() {},
    },
    createCommandEncoder: () => encoder,
    createShaderModule() { return {}; },
    createComputePipeline() { return {}; },
    createBindGroupLayout() { return {}; },
    createPipelineLayout() { return {}; },
    createBindGroup() { return {}; },
  } as unknown as GPUDevice;
  const encoder = {
    finish() {},
    clearBuffer(buffer: GPUBuffer, offset: number, length: number) {
      assert.ok(offset >= 0 && offset + length <= buffer.size);
      clears.push(length);
    },
    beginComputePass: () => ({
      setPipeline() {}, setBindGroup() {}, end() {},
      dispatchWorkgroups() { ranked++; },
    }),
  } as unknown as GPUCommandEncoder;
  const graph = new RenderGraph(device);
  const { emitters, data, feedback } = proposals();
  const geometry = new T.PlaneGeometry();
  const list = Array.from({ length: 18 }, (_, i) => {
    const object = new T.Mesh(geometry);
    object.matrixWorld.makeTranslation(i, 0, 0);
    return { slot: i*2, object };
  });
  function render(items: typeof list, reset = false) {
    bytes = ranked = clears.length = 0;
    emitters.begin();
    for (const { slot, object } of items)
      emitters.place(emitters.prepare(geometry, 2, 1, 0, 6)!, object, 0, slot);
    feedback.end();
    assert.equal(feedback.prepare(device, data), bytes);
    graph.beginRecording(1);
    feedback.record(graph, reset);
    graph.endRecordingAndExecute();
    return bytes;
  }
  assert.ok(render(list) > 0);
  assert.equal(data.ranksEmitters, 1);
  assert.equal(ranked, 0);
  assert.equal(clears.length, 2);
  const [slots, bounds, regions] = table;
  assert.deepEqual([slots, regions], [35, 18]);
  // Slots are sparse. Both triangles of each plane map to one one-based ID.
  assert.deepEqual([...table.slice(6, 8)], [0, 0]);
  const first = 4 + table[4 + list[3].slot * 2];
  assert.deepEqual([...table.slice(first, first+2)], [4, 4]);
  assert.equal(new Float32Array(table.buffer)[4 + bounds + 3*5], 3);
  assert.equal(render([...list].reverse()), 0);
  assert.equal(ranked, 1);
  assert.equal(clears.length, 0);
  list[6].object.matrixWorld.makeTranslation(-5, 0, 0);
  assert.equal(render(list), 5 * 4);
  assert.equal(clears.length, 0);
  assert.ok(render(list.slice(0, -1)) > 0);
  assert.equal(ranked, 1);
  assert.equal(clears.length, 0);
  list[17].object = new T.Mesh(geometry);
  render(list);
  assert.equal(ranked, 1);
  assert.equal(clears.length, 1);
  const single = clears[0];
  assert.equal(single, 8 * 5 * 4); // Eight tiles with a mass and four 32-bit moments each.
  list[8].object = new T.Mesh(geometry);
  render(list);
  assert.deepEqual(clears, [single]);
  assert.equal(render(list, true), 0);
  assert.equal(ranked, 0);
  assert.ok(clears.includes(18 * single));
  assert.equal(render(list.slice(0, 4)), 0);
  assert.equal(data.ranksEmitters, 0);
  assert.equal(ranked, 0);
  render(list);
  assert.equal(ranked, 0);
  assert.ok(clears.includes(18 * single));
  feedback.dispose();
  assert.equal(feedback.buffer, undefined);
  assert.equal(releases, 1);
});
