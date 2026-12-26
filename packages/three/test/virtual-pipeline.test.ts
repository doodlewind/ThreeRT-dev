import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three/webgpu";
import { MeshletDrawingPipeline } from "three/addons/pipelines/MeshletDrawingPipeline.js";
import { VirtualBatch } from "../src/virtual/batch.ts";
import { VirtualGeometry, type Resident } from "../src/virtual/geometry.ts";
import type { MeshRecord } from "../src/virtual/format.ts";
import { MeshletBatch, VirtualGeometryPipeline, relied, resizeKeeping } from "../src/virtual/pipeline.ts";
import { VirtualStore } from "../src/virtual/stream.ts";
import { BUCKETS, MAX_CLUSTERS, bucketOf } from "../src/virtual/buckets.ts";
import { buildVirtualMesh, ready } from "../src/virtual/build.ts";

await ready;

/** A mesh in a file, a metre large, with an error in metres and a number of clusters for each step. */
function record(steps: [error: number, clusters: number][], name = "m"): MeshRecord {
  let offset = 0;
  return {
    name, offset: 0, bytes: steps.length * 64, center: [0, 0, 0], radius: 1, size: [1, 1, 1],
    steps: steps.map(([error, clusters]) => { const s = { error, clusters, vertices: clusters * 64, refs: clusters * 64, triangles: clusters * 100, offset, bytes: 64 }; offset += 64; return s; }),
  };
}
const proxy = () => ({ position: new Float32Array(9), normal: new Float32Array(9), uv: new Float32Array(6), index: Uint32Array.from([0, 1, 2]) });
const at = (x: number) => new THREE.Matrix4().makeTranslation(x, 0, 0);
const arrived = (g: VirtualGeometry, error = 0) => { g.resident = { virtual: true, steps: 1, error, chunkCount: 1, maxChunks: 1, geometry: g } as unknown as Resident; };

/** As much of a renderer as the pool asks for. */
function renderer() {
  const kept = new Map<object, object>(), device = { limits: { maxStorageBufferBindingSize: 2 ** 30, maxBufferSize: 2 ** 30 }, createBuffer: () => ({}), createCommandEncoder: () => ({ copyBufferToBuffer() {}, finish() {} }), queue: { writeBuffer() {}, submit() {} } };
  Object.assign(globalThis, { GPUBufferUsage: { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4, VERTEX: 32 } });
  return { backend: { device, get: (a: object) => kept.get(a) ?? kept.set(a, {}).get(a) } } as unknown as THREE.WebGPURenderer;
}

test("three.js still has every private member that the pipeline relies on", () => {
  const p = new MeshletDrawingPipeline() as unknown as Record<string, unknown>;
  for (const name of relied) assert.notEqual(p[name], undefined, name);
  assert.equal(typeof MeshletBatch.prototype.createPulledContext, "function");
});

test("a batch draws parts of about one size at once, each in a slot that it keeps", () => {
  const batch = new VirtualBatch(new THREE.MeshBasicMaterial(), { castShadow: false, userData: { tag: 7 } });
  const small = new VirtualGeometry(record([[0.1, 8]]), proxy()), large = new VirtualGeometry(record([[0.1, 8], [0, 6000]]), proxy());
  const parts = Array.from({ length: 100 }, (_, i) => batch.place(small, at(i))), other = batch.place(large, at(-1));
  const meshes = batch.children as THREE.InstancedMesh[];
  assert.equal(meshes.length, 2);
  const mesh = meshes[0], x = (slot: number) => { const m = new THREE.Matrix4(); mesh.getMatrixAt(slot, m); return m.elements[12]; };
  assert.equal(mesh.count, 128);
  assert.equal(mesh.castShadow, false);
  assert.equal(mesh.userData.tag, 7);
  for (const [i, p] of parts.entries()) assert.equal(x(p.slot), i);
  // Others go: whoever stays has not moved, and the next one takes what is free.
  const slot = parts[40].slot;
  batch.withdraw(parts[40]);
  assert.equal(x(parts[99].slot), 99);
  assert.equal(batch.place(small, at(500)).slot, slot);
  assert.equal(x(slot), 500);
  assert.equal(mesh.count, 128);
  void other;
});

test("a part moves, changes its mesh and has values of its own, in the slot it keeps", () => {
  const batch = new VirtualBatch(new THREE.MeshBasicMaterial(), { instanced: { tint: 4 } });
  const a = new VirtualGeometry(record([[0.1, 8]]), proxy()), b = new VirtualGeometry(record([[0.1, 100]]), proxy()), huge = new VirtualGeometry(record([[0.1, 8], [0, 6000]]), proxy());
  const part = batch.place(a, at(1), 100), mesh = batch.children[0] as THREE.InstancedMesh, tint = () => mesh.geometry.getAttribute("tint") as THREE.InstancedBufferAttribute, { slot } = part;
  batch.move(part, at(5).elements); batch.show(part, b);
  assert.equal(part.geometry, b); assert.equal(part.slot, slot);
  assert.equal(mesh.instanceMatrix.array[slot * 16 + 12], 5); assert.equal(part.matrixWorld.elements[12], 5);
  assert.throws(() => batch.show(part, huge));
  batch.value(part, "tint", [1, 0.1, 0, 2]);
  const { version } = tint(); batch.value(part, "tint", [1, 0.1, 0, 2]);
  assert.equal(tint().version, version); assert.equal(tint().array[slot * 4 + 3], 2);
  // Values stay with their parts when the list has to grow.
  for (let i = 0, n = mesh.count; i < n; i++) batch.place(a, at(i), 100);
  assert.equal(tint().count, mesh.count); assert.equal(tint().array[slot * 4 + 3], 2);
  part.visible = true; arrived(b); batch.update();
  assert.deepEqual((mesh.geometry as VirtualGeometry).resident!.instancedAttributes, [{ name: "tint", itemSize: 4 }]);
});

test("a batch is drawn from when one of its parts is both shown and there, and keeps its draw", () => {
  const batch = new VirtualBatch(new THREE.MeshBasicMaterial()), g = new VirtualGeometry(record([[0.1, 8]]), proxy()), part = batch.place(g, at(0)), mesh = batch.children[0];
  batch.update(); assert.equal(mesh.visible, false);
  part.visible = true; batch.update(); assert.equal(mesh.visible, false);
  arrived(g); batch.update(); assert.equal(mesh.visible, true);
  const { resident } = (mesh as THREE.Mesh).geometry as VirtualGeometry;
  part.visible = false; batch.update(); assert.equal(mesh.visible, true);
  part.visible = true; batch.update(); assert.equal(((mesh as THREE.Mesh).geometry as VirtualGeometry).resident, resident);
});

test("a size that is warm has its draw before there is a part", () => {
  const batch = new VirtualBatch(new THREE.MeshBasicMaterial());
  batch.warm([8, 60, 6000]);
  const meshes = batch.children as THREE.InstancedMesh[];
  assert.deepEqual(meshes.map(m => [m.visible, m.count, (m.geometry as VirtualGeometry).resident!.maxChunks]), [[true, 64, 64], [true, 64, 8192]]);
  const g = new VirtualGeometry(record([[0.1, 8]]), proxy());
  batch.place(g, at(0));
  assert.equal(meshes[0].count, 64);
  assert.equal(batch.children.length, 2);
});

test("an application can say how many instances of a size there will be", () => {
  const material = new THREE.MeshBasicMaterial(), pipeline = new VirtualGeometryPipeline({} as never) as unknown as { room(entry: object, capacity: number): number };
  const entry = (count: number, clusters: number) => ({ count, clusters: { virtual: true, maxChunks: clusters }, objects: [{ material }] });
  assert.equal(pipeline.room(entry(10, 256), 64), 8192);
  assert.equal(pipeline.room(entry(10, 256), 9000), 9000);
  material.userData.threeRTRoom = (clusters: number) => clusters === 256 ? 100 : undefined;
  assert.equal(pipeline.room(entry(10, 256), 9000), 100);
  assert.equal(pipeline.room(entry(120, 256), 180), 120);
  assert.equal(pipeline.room(entry(10, 512), 64), 4096);
  const batch = new VirtualBatch(material);
  batch.warm([200, 500]);
  assert.deepEqual((batch.children as THREE.InstancedMesh[]).map(m => m.count), [100, 64]);
});

test("a large mesh is uploaded over several frames, and drawn when all of it is there", () => {
  const r = renderer(), device = (r.backend as unknown as { device: { queue: { writeBuffer: unknown } } }).device, side = 300;
  let written = 0, all = 0;
  device.queue.writeBuffer = (_b: unknown, _at: number, data: ArrayBufferView, _from: number, size: number) => { const n = size * (data instanceof Uint32Array ? 4 : 1); written += n; all += n; };
  const position = new Float32Array(side * side * 3), normal = new Float32Array(side * side * 3), index: number[] = [];
  for (let z = 0; z < side; z++) for (let x = 0; x < side; x++) {
    const i = z * side + x; position.set([x, Math.sin(x * 0.7) * Math.cos(z * 0.9), z], i * 3); normal[i * 3 + 1] = 1;
    if (x && z) index.push(i, i - side, i - 1, i - side, i - side - 1, i - 1);
  }
  const built = buildVirtualMesh({ position, normal, index: Uint32Array.from(index) }), last = built.record.steps.at(-1)!;
  const store = new VirtualStore(r, { memoryMiB: 64, uploadMiB: 1, budgetMs: 1e9 }), g = store.geometry(built.record, (at, n) => built.bytes.subarray(at, at + n), proxy());
  store.add(new THREE.Mesh(g), () => 0.05);
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1e4);
  let frames = 0;
  while ((g.resident?.steps ?? 0) < built.record.steps.length && frames < 100) { written = 0; store.update(camera, 1000, 1 / 60); frames++; assert.ok(written < 2 * 2 ** 20, written + " bytes"); }
  assert.equal(g.resident!.chunkCount, last.clusters);
  assert.equal(all, last.vertices * 32 + last.clusters * 64 * 12, "each vertex and each cluster once");
  assert.ok(frames > 4);
});

test("a hidden mesh asks for the detail of the distance at which it may take over", () => {
  const store = new VirtualStore(renderer(), { memoryMiB: 8, pixelError: 1 }), never = () => new Promise<Uint8Array>(() => {});
  const far = store.geometry(record([[1, 8], [0.1, 32], [0.01, 128]]), never, proxy()), near = store.geometry(record([[1, 8], [0.1, 32], [0.01, 128]]), never, proxy());
  const batch = new VirtualBatch(new THREE.MeshBasicMaterial()), hidden = batch.place(far, at(0)), shown = batch.place(near, at(0));
  store.add(hidden, () => 1e4); store.add(shown);
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1e4); camera.position.set(0, 0, 3);
  store.update(camera, 1000, 1 / 60);
  arrived(far, 1); arrived(near, 0.1);
  // A metre at 10 km is a tenth of a pixel; ten centimetres at two metres are many.
  assert.ok(store.error(hidden) < 0.2);
  assert.ok(store.error(shown) > 20);
  assert.equal(store.replaces(hidden, shown), true);
  far.resident = undefined;
  assert.equal(store.replaces(hidden, shown), false, "not there yet");
});

test("what is as true as the mesh it replaces may do so at any distance", () => {
  const store = new VirtualStore(renderer(), { memoryMiB: 8, pixelError: 1 }), never = () => new Promise<Uint8Array>(() => {});
  const fine = store.geometry(record([[1, 8], [0.003, 32]]), never, proxy()), coarse = store.geometry(record([[1, 8], [0.04, 32]]), never, proxy());
  const batch = new VirtualBatch(new THREE.MeshBasicMaterial()), next = batch.place(fine, at(0)), now = batch.place(coarse, at(0));
  // The eye is in the box of the fine one, and a metre from that of the other: 60 pixels of error against 40.
  store.add(next, () => 0); store.add(now, () => 1);
  const camera = new THREE.PerspectiveCamera(44, 1, 0.1, 1e4);
  store.update(camera, 900, 1 / 60);
  arrived(fine, 0.003); arrived(coarse, 0.04);
  assert.ok(store.error(next) > store.error(now));
  assert.equal(store.replaces(next, now), true);
});

test("an ordinary mesh can do without clusters", () => {
  const addon = MeshletDrawingPipeline.prototype as unknown as Record<"_isMeshlet", () => boolean>, was = addon._isMeshlet;
  addon._isMeshlet = () => true;
  try {
    const store = new VirtualStore(renderer(), { memoryMiB: 8 }), mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial()), asked = (o: THREE.Mesh) => store.pipeline._isMeshlet(o, o.geometry, o.material as THREE.Material, null);
    assert.equal(asked(mesh), true);
    mesh.userData.threeRTMeshlets = false;
    assert.equal(asked(mesh), false);
    const virtual = new THREE.Mesh(store.geometry(record([[1, 8]]), () => new Promise<Uint8Array>(() => {}), proxy()), mesh.material);
    virtual.userData.threeRTMeshlets = false;
    assert.equal(asked(virtual), true, "a virtual one has no other way to be drawn");
  } finally { addon._isMeshlet = was; }
});

test("large meshes have a draw of their own size, and too large ones say so",()=>{
  for (const [limit] of BUCKETS) { assert.ok(BUCKETS[bucketOf(limit)][0] === limit); if (limit < MAX_CLUSTERS) assert.ok(BUCKETS[bucketOf(limit + 1)][0] > limit); }
  assert.ok(MAX_CLUSTERS >= 100000);
  // The visibility of a draw, 4 bytes for each cluster of each object, starts small however large its meshes are.
  for (const [limit, objects] of BUCKETS) assert.ok(limit * objects * 4 <= 2 ** 23);
  assert.throws(()=>bucketOf(MAX_CLUSTERS + 1),RangeError);
});

test("a culling that is resized keeps the large buffers as long as they are large enough", () => {
  const disposed: object[] = [], capacity = (visibility: number, queue: number) => ({ batches: 1, objects: 1, data: 1, queue, clusters: 1, visibility, visibilityFits: true, chunks: 1, geometries: 1 });
  const c = { attributes: [] as THREE.BufferAttribute[], bufferNodes: [] as [{ value: object; bufferCount: number }, string][] } as unknown as Parameters<typeof resizeKeeping>[0] & Record<string, unknown>;
  // As the addon does it.
  const allocate = (to: ReturnType<typeof capacity>) => {
    disposed.push(...c.attributes); c.capacity = to;
    c.visibilityAttribute = new THREE.BufferAttribute(new Uint32Array(to.visibility), 1); c.queueAttribute = new THREE.BufferAttribute(new Uint32Array(to.queue * 4), 4);
    c.attributes = [c.visibilityAttribute, c.queueAttribute];
    for (const [node, key] of c.bufferNodes) { node.value = c[key] as object; node.bufferCount = (c[key] as THREE.BufferAttribute).count; }
  };
  allocate(capacity(1000, 100)); c.bufferNodes = [[{ value: c.visibilityAttribute!, bufferCount: 1000 }, "visibilityAttribute"], [{ value: c.queueAttribute!, bufferCount: 100 }, "queueAttribute"]];
  const { visibilityAttribute: seen, queueAttribute: queue } = c;
  resizeKeeping(c, capacity(1040, 200), allocate);
  assert.equal(c.visibilityAttribute, seen); assert.equal(c.bufferNodes[0][0].value, seen); assert.equal(c.bufferNodes[0][0].bufferCount, 1000); assert.equal(c.capacity.visibility, 1000);
  assert.notEqual(c.queueAttribute, queue); assert.equal(c.bufferNodes[1][0].value, c.queueAttribute); assert.equal(c.capacity.queue, 200);
  assert.deepEqual(disposed, [queue]); assert.deepEqual(c.attributes, [seen, c.queueAttribute]);
  resizeKeeping(c, capacity(3000, 200), allocate);
  assert.equal(c.visibilityAttribute!.count, 3000); assert.ok(disposed.includes(seen!));
});

test("after a leap what is needed there comes first, and what was on its way for the old place is let go", async () => {
  const side = 120, position = new Float32Array(side * side * 3), normal = new Float32Array(side * side * 3), index: number[] = [];
  for (let z = 0; z < side; z++) for (let x = 0; x < side; x++) {
    const i = z * side + x; position.set([x, Math.sin(x * 0.7) * Math.cos(z * 0.9), z], i * 3); normal[i * 3 + 1] = 1;
    if (x && z) index.push(i, i - side, i - 1, i - side, i - side - 1, i - 1);
  }
  const built = buildVirtualMesh({ position, normal, index: Uint32Array.from(index) }), all = built.record.steps.length, answers: (() => void)[] = [];
  const store = new VirtualStore(renderer(), { memoryMiB: 128, uploadMiB: 0.5, budgetMs: 1e9 });
  const slow = (at: number, n: number) => new Promise<Uint8Array>(done => answers.push(() => done(built.bytes.subarray(at, at + n)))), pool = store.pool.vertices.free;
  const g = Array.from({ length: 8 }, () => store.geometry(built.record, slow, proxy())); let here = 0;
  g.forEach((q, i) => store.add(new THREE.Mesh(q), () => i < 4 === (here === 0) ? 0.05 : 1e6));
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1e5), frame = async () => { store.update(camera, 1000, 1 / 60); for (const a of answers.splice(0)) a(); await null; await null; };
  for (let k = 0; k < 200 && g.slice(0, 4).every(q => (q.resident?.steps ?? 0) < 3); k++) await frame();
  assert.ok(g.slice(0, 4).some(q => q.resident!.steps < all), "the old place is not done yet");
  here = 1; camera.position.x = 1e4; await frame(); const was = g.slice(0, 4).map(q => q.resident?.steps ?? 0);
  for (let k = 0; k < 400 && g.slice(4).some(q => (q.resident?.steps ?? 0) < all); k++) await frame();
  assert.ok(g.slice(4).every(q => q.resident?.steps === all), "the new one is");
  assert.deepEqual(g.slice(0, 4).map(q => q.resident?.steps ?? 0), was.map((n, i) => Math.max(n, 1)), "nothing more came for the old one");
  for (let k = 0; k < 5; k++) await frame();
  assert.equal(store.stats.loading, 0);
  const held = g.reduce((n, q) => n + built.record.steps[q.resident!.steps - 1].vertices, 0);
  assert.ok(pool - store.pool.vertices.free >= held && pool - store.pool.vertices.free < held * 1.02 + 8192, "what was let go holds no memory");
});
