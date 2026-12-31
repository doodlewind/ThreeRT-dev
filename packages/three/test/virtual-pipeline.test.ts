import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three/webgpu";
import { MeshletDrawingPipeline } from "three/addons/pipelines/MeshletDrawingPipeline.js";
import { VirtualBatch } from "../src/virtual/batch.ts";
import { VirtualGeometry, type Resident } from "../src/virtual/geometry.ts";
import type { MeshRecord } from "../src/virtual/format.ts";
import { MeshletBatch, VirtualGeometryPipeline, relied, reliedOfBatch, resizeKeeping } from "../src/virtual/pipeline.ts";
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
  for (const name of reliedOfBatch) assert.equal(typeof MeshletBatch.prototype[name], "function", name);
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

/** A batch of the addon without its GPU: its own code writes to these arrays, and `sent` is what a GPU would have of them. */
function drawn(pipeline: VirtualGeometryPipeline, places: number, rows: Map<object, number>) {
  const stride = 2, buffer = (n: number, itemSize: number) => new THREE.BufferAttribute(new Float32Array(n), itemSize), instances = buffer(places * (32 + stride * 4), 4), records = new THREE.BufferAttribute(new Uint32Array(places * 4), 4);
  const array = instances.array as Float32Array, culling = { recordArray: records.array, recordAttribute: records, levelArray: new Float32Array(places * 8), levelAttribute: buffer(places * 8, 8), getGeometry: (c: object) => rows.get(c) ?? 0 };
  const batch = Object.assign(Object.create(MeshletBatch.prototype), {
    culling, index: 3, capacity: places, added: true, objectOffset: 0, dataOffset: 0, gpuTransform: true, instanceColor: false, deformed: false, geometryStates: [], objectStates: [], clusters: { instancedAttributes: [{ name: "tint", itemSize: 4 }] },
    instanceDataStride: stride, objectWorldArray: array.subarray(0, places * 16), instanceLocalArray: array.subarray(places * 16, places * 32), instanceDataArray: array.subarray(places * 32), instanceAttribute: instances, instanceLayout: { local: places * 16, data: places * 32 },
  });
  const p = pipeline as unknown as { makeBatch: () => object; createBatch(...a: unknown[]): { writeGeometries(o: object[], rows: number[]): void; write(o: object[], levels: null): { transform: [number, number][] } } };
  p.makeBatch = () => batch;
  const made = p.createBatch({ clusters: { virtual: true, maxChunks: 64 }, objects: [], count: places }, places, null, culling), sent = [records, instances].map(a => ({ a, copy: a.array.slice() }));
  return {
    batch, records, array, places,
    /** A frame. Returns how many numbers went to the GPU. */
    frame(objects: THREE.Object3D[]) {
      made.writeGeometries(objects, objects.map(() => 0));
      const { transform } = made.write(objects, null);
      let n = 0;
      for (const { a, copy } of sent) { for (const { start, count } of a.updateRanges) { copy.set(a.array.subarray(start, start + count), start); n += count; } a.clearUpdateRanges(); assert.deepEqual(copy, a.array, "all that has changed is on the GPU"); }
      return { n, transform };
    },
  };
}

test("copies come, go and change, and only what has changed is written", () => {
  const rows = new Map<object, number>(), batch = new VirtualBatch(new THREE.MeshBasicMaterial(), { instanced: { tint: 4 } });
  batch.material.userData.threeRTRoom = () => 5000;
  const meshes = Array.from({ length: 5 }, (_, i) => new VirtualGeometry(record([[0.1, 8 + i]]), proxy())), kinds = meshes.map(g => batch.copies(g));
  const comes = (i: number, row: number) => { arrived(meshes[i]); rows.set(meshes[i].resident!, row); };
  const mesh = batch.children[0] as THREE.InstancedMesh, gpu = drawn(new VirtualGeometryPipeline({ clusters: { size: 1 } } as never), 5000, rows);
  assert.equal(batch.children.length, 1);
  assert.equal(mesh.visible, true);
  assert.equal(mesh.count, 1024, "no more is drawn than has ever been needed");
  assert.equal(kinds[0].left, 5000);
  meshes.forEach((_, i) => comes(i, i + 1));
  type Copy = { kind: number; slot: number; x: number; tint: number };
  let copies: Copy[] = [], seed = 1, next = 6;
  const random = (n: number) => (seed = seed * 48271 % 2147483647) % n, gone = new Set<number>();
  const place = () => { const kind = random(5), x = random(1e6) + 1, slot = kinds[kind].place(at(x).elements); assert.ok(!gone.has(slot), "a place is not another's in the same frame"); kinds[kind].value(slot, "tint", [x, 0, 0, 1]); copies.push({ kind, slot, x, tint: x }); };
  const check = () => {
    const of = new Map(copies.map(c => [c.slot, c])), { records, array, places } = gpu;
    assert.equal(of.size, copies.length);
    for (let i = 0; i < mesh.count; i++) {
      const c = of.get(i);
      if (records.array[i * 4 + 3] !== ((3 | ((c ? rows.get(meshes[c.kind].resident!)! : 0) << 16)) >>> 0)) assert.fail(`the mesh of ${i}`);
      if (array[places * 16 + i * 16 + 12] !== (c?.x ?? 0) || array[places * 16 + i * 16] !== (c ? 1 : 0)) assert.fail(`the place of ${i}`);
      if (array[places * 32 + i * 8] !== i || (c && array[places * 32 + i * 8 + 4] !== Math.fround(c.tint))) assert.fail(`the values of ${i}`);
    }
    for (const [i, k] of kinds.entries()) assert.deepEqual([...k.slots].sort((a, b) => a - b), copies.filter(c => c.kind === i).map(c => c.slot).sort((a, b) => a - b));
  };
  const frame = () => { batch.update(); gone.clear(); const sent = gpu.frame([mesh]); check(); return sent; };
  for (let i = 0; i < 900; i++) place();
  frame();
  const { version } = mesh.instanceMatrix;
  assert.equal(frame().n, 0, "nothing has changed");
  assert.equal(mesh.instanceMatrix.version, version);
  // One of them, in a crowd: its matrix, its values, its record, and what lies close by.
  kinds[copies[500].kind].value(copies[500].slot, "tint", [7, 0, 0, 1]); copies[500].tint = 7;
  const one = frame();
  assert.ok(one.n < 100, `${one.n} numbers`);
  assert.equal(one.transform.length, 1);
  assert.equal(mesh.instanceMatrix.version, version + 1, "one change to those who follow versions");
  assert.deepEqual(mesh.instanceMatrix.updateRanges, [{ start: copies[500].slot * 16, count: 16 }]);
  for (let round = 0; round < 120; round++) {
    for (let i = random(40); i > 0 && copies.length; i--) { const [c] = copies.splice(random(copies.length), 1); kinds[c.kind].withdraw(c.slot); gone.add(c.slot); }
    for (let i = random(75); i > 0; i--) place();
    // A mesh gets finer: it has another row. Now and then one that is free again.
    if (round % 3 === 0) { const i = random(5), free = [...Array(next).keys()].slice(1).find(r => ![...rows.values()].includes(r)); rows.delete(meshes[i].resident!); comes(i, free ?? next++); }
    if (round % 40 === 39) { gpu.batch.geometryStates.length = gpu.batch.objectStates.length = 0; gpu.batch.objectOffset = 0; }
    if (round % 7 === 0) mesh.position.x = round, mesh.updateMatrixWorld();
    frame();
  }
  assert.ok(mesh.count > 1024 && mesh.count < 5000, `${mesh.count}`);
  assert.equal(kinds[0].left, 5000 - copies.length);
});

test("a shelf of copies that is full has places for more", () => {
  const batch = new VirtualBatch(new THREE.MeshBasicMaterial(), { instanced: { tint: 4 } }), copies = batch.copies(new VirtualGeometry(record([[0.1, 8]]), proxy())), mesh = batch.children[0] as THREE.InstancedMesh;
  for (let i = 0; i < 100; i++) copies.value(copies.place(at(i).elements), "tint", [i, 0, 0, 0]);
  assert.equal(copies.count, 100); assert.equal(mesh.instanceMatrix.count, 128); assert.ok(mesh.count >= 100);
  for (const slot of copies.slots) { assert.equal(copies.matrices[slot * 16 + 12], slot); assert.equal((mesh.geometry.getAttribute("tint") as THREE.InstancedBufferAttribute).array[slot * 4], slot); }
  assert.equal(copies.matrices[127 * 16 + 13], -1e9, "nothing stands where nothing was placed");
});

test("the store finds the nearest of the copies of a mesh, wherever they are among those of others", () => {
  const store = new VirtualStore(renderer(), { memoryMiB: 8, pixelError: 1 }), never = () => new Promise<Uint8Array>(() => {});
  const steps: [number, number][] = [[1, 8], [0.1, 32], [0.01, 60]], near = store.geometry(record(steps), never, proxy()), far = store.geometry(record(steps), never, proxy());
  const batch = new VirtualBatch(new THREE.MeshBasicMaterial()), a = batch.copies(near), b = batch.copies(far);
  for (let i = 0; i < 20; i++) { a.place(at(3 + i).elements); b.place(at(3000 + i).elements); }
  store.add(a); store.add(b);
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1e4);
  arrived(near, 1); arrived(far, 1);
  store.update(camera, 1000, 1 / 60);
  assert.ok(store.error(a) > store.error(b) * 100);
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

test("a batch may have a few draws where the sizes of its meshes are many", () => {
  const asked: number[] = [], material = new THREE.MeshBasicMaterial(); material.userData.threeRTRoom = (clusters: number) => { asked.push(clusters); return 4; };
  const batch = new VirtualBatch(material, { sizes: [512, 4096] }), geometry = (clusters: number) => new VirtualGeometry(record([[0.1, clusters]]), proxy()), at = new THREE.Matrix4();
  const small = batch.place(geometry(8), at); batch.place(geometry(300), at); batch.place(geometry(513), at); batch.place(geometry(4096), at);
  assert.equal(batch.children.length, 2);
  // What none of them holds has a draw as in a batch without `sizes`.
  batch.place(geometry(5000), at);
  assert.equal(batch.children.length, 3);
  assert.deepEqual(asked, [512, 4096, 8192]);
  batch.show(small, geometry(512));
  assert.throws(() => batch.show(small, geometry(513)));
});

test("large meshes have a draw of their own size, and too large ones say so",()=>{
  for (const [limit] of BUCKETS) { assert.ok(BUCKETS[bucketOf(limit)][0] === limit); if (limit < MAX_CLUSTERS) assert.ok(BUCKETS[bucketOf(limit + 1)][0] > limit); }
  assert.ok(MAX_CLUSTERS >= 100000);
  // The visibility of a draw, 4 bytes for each cluster of each object, starts small however large its meshes are.
  for (const [limit, objects] of BUCKETS) assert.ok(limit * objects * 4 <= 2 ** 23);
  assert.throws(()=>bucketOf(MAX_CLUSTERS + 1),RangeError);
});

test("a virtual draw fits all the way up to the device's binding limit", () => {
  const pipeline = new VirtualGeometryPipeline({ clusters: { size: 1 } } as never);
  const p = pipeline as unknown as {
    _getMaxBindingSize(): number;
    _getCullingCapacity(e: object[], c: number[], o: boolean, s: boolean): { visibility: number; visibilityFits: boolean };
  };
  // 256 MiB holds 65,536 objects of 1,024 chunks. The addon clips its growth margin above ~43,690.
  p._getMaxBindingSize = () => 256 * 2 ** 20;
  const capacity = (count: number, occlusion = true, kept = false) => {
    const entry = { clusters: { virtual: true, maxChunks: 1024 }, objects: [new THREE.Mesh()], objectClusters: [], count,
      queueBudget: 1 << 20, queueMeasured: false, maxChunks: kept ? 512 : 1024, maxPairChunks: 1024,
      batch: kept ? { maxChunks: 1024, maxPairChunks: 1024 } : null, farMaterial: null, source: null };
    return p._getCullingCapacity([entry], [count], occlusion, false);
  };
  assert.equal(capacity(8192).visibility, Math.ceil(8192 * 1024 * 1.06));
  assert.equal(capacity(50000).visibility, Math.ceil(50000 * 1024 * 1.06));
  assert.equal(capacity(50000, true, true).visibility, capacity(50000).visibility);
  assert.equal(capacity(65536).visibility, 65536 * 1024);
  assert.equal(capacity(65536).visibilityFits, true);
  assert.equal(capacity(65537).visibilityFits, false);
  assert.equal(capacity(65537, false).visibility, 0);
});

test("the queue of a draw of many meshes is for what a view sees, not for many of the largest", () => {
  const p = new VirtualGeometryPipeline({ clusters: { size: 1 } } as never) as unknown as { _getCullingCapacity(e: object[], c: number[], o: boolean, s: boolean): { queue: number }; manage(c: object): void };
  const entry = (virtual: boolean, maxChunks: number, count = 1) => ({ clusters: { virtual, maxChunks }, objects: [new THREE.Mesh()], objectClusters: [], count, queueBudget: 1 << 20, queueMeasured: false, maxChunks, maxPairChunks: maxChunks, batch: null, farMaterial: null });
  const queue = (...entries: object[]) => p._getCullingCapacity(entries, entries.map(() => 1), true, false).queue, few = (n: number) => Math.ceil(n * 1.06);
  // Many small ones, and a few with very many clusters.
  assert.equal(queue(entry(true, 64)), few(65536)); assert.equal(queue(entry(true, 65536)), few(65536));
  assert.equal(queue(entry(true, 512, 40000)), few(160000));
  // As the addon does it: it asks for room, and writes a row for each batch.
  const words = new Uint32Array(64), base = { capacity: { queue: 100000, chunks: 1, geometries: 1 }, queueEnd: 0, tableBits: words, batches: 0, resize() {}, addGeometry() {}, add(b: { index: number; queueOffset: number; queueCapacity: number }) {
    const own = 1 << 22; if (this.queueEnd + own > this.capacity.queue) return false;
    b.index = this.batches++; b.queueOffset = this.queueEnd; b.queueCapacity = own; words.set([1, 0, this.queueEnd, own], b.index * 16); this.queueEnd += own; return true;
  } };
  const batch = (queueBudget = 0, virtual = true) => ({ clusters: { virtual }, capacity: 100, maxPairChunks: 65536, queueBudget, farMaterial: null, index: 0, queueOffset: 0, queueCapacity: 0 }), first = batch(), more = batch(30000), full = batch(70000);
  p.manage(base);
  assert.equal(base.add(first), true); assert.equal(base.capacity.queue, 100000); assert.equal(base.add(full), false, "there is no room for so many");
  assert.equal(base.add(more), false); base.capacity.queue = 2 ** 18; assert.equal(base.add(more), true); assert.equal(base.add(full), true);
  assert.deepEqual([first, more, full].map(b => [b.index, b.queueOffset, b.queueCapacity]), [[0, 0, 65536], [1, 65536, 65536], [2, 131072, 70000]]);
  assert.deepEqual([...words.subarray(32, 36)], [1, 0, 131072, 70000]); assert.equal(base.queueEnd, 201072);
  base.capacity.queue = 2 ** 23; const own = batch(0, false); assert.equal(base.add(own), true); assert.equal(own.queueCapacity, 1 << 22, "ordinary ones are the addon's");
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
  resizeKeeping(c, { ...capacity(1040, 200), required: { visibility: 990, queue: 190 } }, allocate);
  assert.equal(c.visibilityAttribute, seen); assert.equal(c.bufferNodes[0][0].value, seen); assert.equal(c.bufferNodes[0][0].bufferCount, 1000); assert.equal(c.capacity.visibility, 1000);
  assert.notEqual(c.queueAttribute, queue); assert.equal(c.bufferNodes[1][0].value, c.queueAttribute); assert.equal(c.capacity.queue, 200);
  assert.deepEqual(disposed, [queue]); assert.deepEqual(c.attributes, [seen, c.queueAttribute]);
  // Same capped allocation, but this time every requested word is in use.
  resizeKeeping(c, { ...capacity(1040, 200), required: { visibility: 1040, queue: 200 } }, allocate);
  assert.notEqual(c.visibilityAttribute, seen);
  assert.equal(c.visibilityAttribute!.count, 1040);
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

test("material attributes have the same shape on a virtual mesh, its proxy and its shelf", () => {
  const g = new VirtualGeometry(record([[0.1, 8]]), { ...proxy(), surf: new Uint8Array(12).fill(255), paint: new Uint8Array(12).fill(126) });
  const batch = new VirtualBatch(new THREE.MeshBasicMaterial());
  batch.copies(g);
  for (const geometry of [g, (batch.children[0] as THREE.InstancedMesh).geometry]) {
    for (const name of ["surf", "paint"]) {
      const data = geometry.getAttribute(name);
      assert.equal(data.itemSize, 4);
      assert.equal(data.normalized, true);
      assert.equal(data.count, geometry.getAttribute("position").count);
    }
  }
  assert.equal(g.getAttribute("surf").getX(0), 1);
  assert.equal(g.getAttribute("paint").getX(0), 126 / 255);
});
