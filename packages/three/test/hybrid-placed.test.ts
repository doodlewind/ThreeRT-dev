import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import * as T from "three/webgpu";
import { float } from "three/tsl";
import { DeformationInputs } from "../src/hybrid/passes/prepare/deform-inputs.ts";
import { BatchedObjects } from "../src/hybrid/scene/batched.ts";
import { InstanceVertices, ObjectVertices, trianglesPerCopy } from "../src/hybrid/scene/instance-vertices.ts";
import { MotionTable } from "../src/hybrid/tables/motion.ts";

function buffers(t: TestContext) {
  if (!("GPUBufferUsage" in globalThis)) {
    Object.defineProperty(globalThis, "GPUBufferUsage", { value: { STORAGE: 1, COPY_DST: 2 }, configurable: true });
    t.after(() => {
      Reflect.deleteProperty(globalThis, "GPUBufferUsage");
    });
  }
  const words = new Float32Array(2048);
  const device = {
    limits: { maxStorageBufferBindingSize: words.byteLength },
    createBuffer: ({ size }: { size: number }) => ({ size, destroy() {} }),
    queue: {
      writeBuffer(_buffer: GPUBuffer, offset: number, data: Float32Array, start = 0, length = data.length - start) {
        words.set(data.subarray(start, start + length), offset / 4);
      },
    },
  } as unknown as GPUDevice;
  return { device, words };
}

test("vertices and placements are uploaded as they are", t => {
  const { device, words } = buffers(t);
  const g = new T.PlaneGeometry();
  const inputs = new DeformationInputs();
  t.after(() => inputs.dispose());
  inputs.begin(1);
  const rest = inputs.rest(device, g, []);
  assert.equal(words[0], g.attributes.position.getX(0));
  assert.equal(inputs.bytes, rest.buffer.size);
  const mesh = new T.InstancedMesh(g, new T.MeshBasicMaterial(), 1);
  mesh.setMatrixAt(0, new T.Matrix4().makeTranslation(4, 0, 0));
  new InstanceVertices(1, 0).update(device, mesh, g, []);
  assert.equal(words[12], 4);
  new InstanceVertices(1, 1).update(device, mesh, g, [new T.InstancedBufferAttribute(new Float32Array([12]), 1)]);
  assert.equal(words[16], 12);
});

test("placed copies concatenate complete triangles and preserve coverage boundaries", t => {
  const { device } = buffers(t);
  const g = new T.PlaneGeometry();
  const o = new T.InstancedMesh(g, new T.MeshBasicMaterial(), 3);
  const copies = new InstanceVertices(o.count, 0);
  copies.update(device, o, g, []);
  assert.deepEqual([...copies.index!.array], [0, 2, 1, 2, 3, 1, 4, 6, 5, 6, 7, 5, 8, 10, 9, 10, 11, 9]);
  const full = copies.packet(6);
  assert.equal(full.trianglesPerCopy, 2);
  assert.equal(full.sections, undefined);
  assert.equal(copies.packet(6), full);
  const cutout = new Uint32Array([0, 6, 1]);
  const masked = copies.packet(6, cutout);
  assert.deepEqual(masked, { sections: new Uint32Array([0, 18, 1]), trianglesPerCopy: 2 });
  assert.equal(copies.packet(6, cutout.slice()), masked);
  cutout[2] = 0;
  assert.deepEqual(copies.packet(6, cutout), full);
  cutout.set([3, 3, 1]);
  assert.deepEqual(copies.packet(6, cutout), {
    sections: new Uint32Array([3, 3, 1, 9, 3, 1, 15, 3, 1]),
    trianglesPerCopy: 0,
  });
  assert.deepEqual(copies.packet(6, new Uint32Array([0, 3, 0, 3, 3, 1])), {
    sections: new Uint32Array([0, 3, 0, 3, 3, 1, 6, 3, 0, 9, 3, 1, 12, 3, 0, 15, 3, 1]),
    trianglesPerCopy: 0,
  });
  copies.update(device, o, g.toNonIndexed(), []);
  assert.equal(copies.index, undefined);
  assert.deepEqual(copies.packet(6), full);
  assert.equal(trianglesPerCopy(7), 0);
  assert.equal(trianglesPerCopy(3 * (2 ** 24 + 1)), 0);
  copies.dispose();
});

test("a changing live prefix reuses rebased indices but never exposes unused triangles", t => {
  const { device } = buffers(t);
  const g = new T.PlaneGeometry();
  const field = new T.Mesh(g);
  const copies = new InstanceVertices(5, 0);
  const mask = new Uint32Array([0, 6, 1]);
  assert.equal(copies.update(device, field, g, [], 3), 0);
  assert.equal(copies.buffer, undefined);
  const index = copies.index!;
  const version = index.version;
  for (const count of [3, 1, 5, 2]) {
    assert.equal(copies.update(device, field, g, [], count), 0);
    assert.equal(copies.count, count);
    assert.equal(copies.indexCount, count * 6);
    assert.equal(copies.index, index);
    assert.equal(index.version, version);
    assert.deepEqual(copies.packet(6, mask).sections, new Uint32Array([0, 6 * count, 1]));
    assert.equal(copies.packet(6, new Uint32Array([3, 3, 0])).sections!.length, 3 * count);
  }
  assert.throws(() => copies.update(device, field, g, [], 6), RangeError);
  copies.update(device, field, g.toNonIndexed(), [], 4);
  assert.equal(copies.indexCount, 0);
  assert.equal(copies.index, undefined);
  copies.dispose();
});

test("the objects of a batch have vertices and corners of their own", t => {
  const { device, words } = buffers(t);
  const plane = new T.PlaneGeometry(), circle = new T.CircleGeometry(1, 3);
  const batch = new T.BatchedMesh(6, 24, 48, new T.MeshBasicMaterial());
  const shapes = [batch.addGeometry(plane, 6, 9), batch.addGeometry(circle, 8, 12)];
  const objects = new BatchedObjects(batch), { layout } = objects.mesh;
  for (const [i, shape] of [1, 0, 1].entries()) batch.setMatrixAt(batch.addInstance(shapes[shape]), new T.Matrix4().makeTranslation(i + 1, 0, 0));
  const section = { material: batch.material as T.Material, group: 0, start: 0, count: Infinity };
  const vertices = new ObjectVertices(6, 0, layout);
  t.after(() => vertices.dispose());
  /** The corners of each object, by the vertices it has for itself. */
  function look() {
    const mesh = objects.begin();
    objects.ranges();
    objects.place(section, false, false);
    objects.arrange();
    vertices.update(device, mesh, batch.geometry, [], mesh.count);
    const packets = vertices.packets(objects.shapes, objects.edits);
    const each = Array.from(packets.objects, i => {
      const start = layout.starts[i], { count } = objects.shapes[i]!;
      return { own: [...vertices.corners.own.subarray(start, start + count)], shared: [...(vertices.corners.array as Uint32Array).subarray(start, start + count)] };
    });
    return { packets, each, version: layout.version, blocks: [...layout.blocks.subarray(0, 2 * mesh.count)] };
  }
  const at = (g: T.BufferGeometry, first: number) => [...g.index!.array].map(i => i + first);
  const first = look();
  assert.deepEqual([layout.vertices, layout.corners], [5 + 4 + 5, 9 + 6 + 9]);
  // Where each object begins, and which vertex of the batch that is.
  assert.deepEqual(first.blocks, [0, 6, 5, 0, 9, 6]);
  assert.deepEqual(first.each, [
    { own: at(circle, 0), shared: at(circle, 6) },
    { own: at(circle, 9), shared: at(circle, 6) },
    { own: at(plane, 5), shared: at(plane, 0) },
  ]);
  // The two circles lie next to each other and are one section, with three triangles for each.
  assert.deepEqual([...first.packets.sections], [0, 18, 0, 18, 6, 0]);
  assert.deepEqual([...first.packets.runs], [0, 3, 2, 2]);
  assert.deepEqual([...first.packets.objects], [0, 2, 1]);
  assert.equal(vertices.index!.array, vertices.corners.own);
  assert.equal(words[16 + 12], 2);
  assert.equal(look().packets, first.packets);

  // A move and a hidden object leave all of them where they are.
  batch.setMatrixAt(0, new T.Matrix4());
  assert.equal(look().packets, first.packets);
  batch.setVisibleAt(1, false);
  const hidden = look();
  assert.equal(hidden.version, first.version);
  assert.deepEqual(hidden.each, first.each.slice(0, 2));
  batch.setVisibleAt(1, true);
  assert.equal(look().version, first.version);

  // Other vertices of the same shape do not change the corners, and other corners do.
  batch.setGeometryAt(shapes[0], new T.PlaneGeometry(2, 2));
  assert.equal(look().version, first.version + 1);
  const position = batch.geometry.getAttribute("position") as T.BufferAttribute;
  position.addUpdateRange(0, 3);
  position.needsUpdate = true;
  assert.equal(look().version, first.version + 1);

  batch.deleteInstance(0);
  const less = look();
  assert.deepEqual(less.blocks, [0, 0, 0, 0, 4, 6]);
  assert.deepEqual(less.each.map(e => e.own), [at(plane, 0), at(circle, 4)]);
  assert.deepEqual([...vertices.corners.own.subarray(layout.corners)], new Array(vertices.corners.count - layout.corners).fill(0));

  // One that is hidden between others with as many triangles parts them.
  for (let i = 0; i < 2; i++) batch.addInstance(shapes[1]);
  assert.deepEqual([...look().packets.sections], [0, 27, 0, 27, 6, 0]);
  batch.setVisibleAt(2, false);
  const parted = look().packets;
  assert.deepEqual([...parted.sections], [0, 9, 0, 18, 9, 0, 27, 6, 0]);
  assert.deepEqual([...parted.runs], [0, 3, 1, 3, 2, 2]);
  assert.deepEqual([...parted.objects], [0, 3, 1]);
});

test("shared placement keeps one world transform and distinct motion IDs through movement and reordering", t => {
  const { device, words } = buffers(t);
  const motion = new MotionTable();
  const mesh = new T.InstancedMesh(new T.PlaneGeometry(), new T.MeshStandardMaterial(), 3);
  const other = new T.Mesh(new T.PlaneGeometry());
  function frame(x: number, prefix = false, revision = 1) {
    motion.begin();
    const first = prefix ? motion.register(other, 1) : undefined;
    if (first) motion.add(other, first, 0, other.matrixWorld);
    mesh.matrixWorld.makeTranslation(x, 0, 0);
    const batch = motion.register(mesh, mesh.count, undefined, true);
    assert.equal(batch.instances.length, 1);
    motion.add(mesh, batch, 0, mesh.matrixWorld, undefined, undefined, undefined, revision);
    assert.equal(motion.rows.bytes, Math.max(batch.offset + mesh.count, (first?.offset ?? 0) + 1) * 64);
    const uploaded = motion.rows.upload(device);
    const field = (n: number) => Array.from({ length: mesh.count }, (_, i) => words[16 * (batch.offset + i) + n]);
    return { ids: field(12), dx: field(3), roughness: field(13), uploaded, other: first && words[16 * first.offset + 12] };
  }
  const initial = frame(0);
  assert.equal(new Set(initial.ids).size, 3);
  assert.ok(initial.ids.every(id => id > 0));
  assert.equal(frame(0).uploaded, 0);
  assert.deepEqual(frame(2).dx, [-2, -2, -2]);
  assert.equal(motion.moving, 3);
  assert.deepEqual(frame(2).dx, [0, 0, 0]);
  assert.equal(motion.moving, 0);
  assert.equal(frame(2).uploaded, 0);
  const reordered = frame(2, true);
  assert.deepEqual(reordered.ids, initial.ids);
  assert.equal(reordered.uploaded, 64);
  assert.ok(reordered.other! > 0 && !initial.ids.includes(reordered.other!));
  mesh.material.roughness = 0.25;
  assert.deepEqual(frame(2, true).roughness, [0.25, 0.25, 0.25]);
  assert.deepEqual(frame(2).ids, initial.ids);
  const edited = frame(2, false, 2);
  assert.ok(edited.ids.every(id => !initial.ids.includes(id)));
  motion.begin();
  assert.ok(frame(2, false, 2).ids.every(id => !edited.ids.includes(id)));
  mesh.count = 2;
  assert.equal(new Set(frame(2).ids).size, 2);
  motion.begin();
  const regular = motion.register(mesh, mesh.count);
  for (let i = 0; i < mesh.count; i++) motion.add(mesh, regular, i, mesh.matrixWorld);
  assert.equal(new Set(regular.instances.map(p => p.id)).size, mesh.count);
  motion.dispose();
});

test("large placed batches pack stable IDs without aliasing a dense prefix or stale tail", t => {
  const { device, words } = buffers(t);
  const motion = new MotionTable();
  const mesh = new T.InstancedMesh(new T.PlaneGeometry(), new T.MeshStandardMaterial(), 2051);
  const other = new T.Mesh(new T.PlaneGeometry());
  function frame(count: number, prefix = true) {
    motion.begin();
    if (prefix) motion.add(other, motion.register(other, 1), 0, other.matrixWorld);
    const batch = motion.register(mesh, count, undefined, true);
    assert.equal(batch.span, count >= 64 ? 64 : 1);
    motion.add(mesh, batch, 0, mesh.matrixWorld);
    const rows = Math.ceil(count / batch.span);
    assert.equal(motion.rows.bytes, 64 * (batch.offset + rows));
    const uploaded = motion.rows.upload(device);
    const ids = Array.from({ length: rows }, (_, i) => words[(batch.offset + i) * 16 + 12]);
    assert.ok(ids.every((id, i) => id === ids[0] + i * batch.span));
    if (prefix) assert.ok(batch.offset > 0 && (words[12] < ids[0] || words[12] >= ids[0] + count));
    return { ids, uploaded, offset: batch.offset };
  }
  const full = frame(2051);
  assert.equal(full.uploaded, 34 * 64);
  assert.equal(frame(2051).uploaded, 0);
  const alone = frame(2051, false);
  assert.deepEqual(alone, { ...full, uploaded: 0 });
  mesh.matrixWorld.makeTranslation(2, 0, 0);
  assert.deepEqual(frame(2051).ids, full.ids);
  assert.equal(motion.moving, 2051);
  assert.equal(words[33 * 16 + 3], -2);
  assert.deepEqual(frame(2051).ids, full.ids);
  assert.equal(words[33 * 16 + 3], 0);
  const small = frame(63);
  assert.ok(small.ids[0] >= full.ids[0] + 2051);
  assert.ok(frame(64).ids[0] >= small.ids[0] + 63);
  motion.dispose();
});

test("motion keeps dense addresses for legacy guides, color validation and out-of-range packing", () => {
  const mesh = new T.InstancedMesh(new T.PlaneGeometry(), new T.MeshStandardMaterial(), 128);
  for (const motion of [new MotionTable(false, false), new MotionTable(true)]) {
    motion.begin();
    assert.equal(motion.register(mesh, mesh.count, undefined, true).span, 1);
    motion.dispose();
  }
  const motion = new MotionTable();
  motion.begin();
  motion.register(new T.Mesh(), 65534);
  assert.equal(motion.register(mesh, 128, undefined, true).span, 64);
  assert.equal(motion.register(new T.Mesh(), 128, undefined, true).span, 1);
  assert.equal(motion.fits, true);
  motion.register(new T.Mesh(), 2048 * 2048, undefined, true);
  assert.equal(motion.fits, false);
  motion.dispose();
});

test("adaptive history packs shared appearance and switches to per-instance color tracking", t => {
  const { device, words } = buffers(t);
  const motion = new MotionTable(true, true);
  const material = new T.MeshStandardMaterial();
  const geometry = new T.PlaneGeometry();
  const mesh = new T.InstancedMesh(geometry, material, 65);
  function frame() {
    motion.begin();
    const batch = motion.register(mesh, mesh.count, undefined, true);
    for (let i = 0; i < batch.instances.length; i++) motion.add(mesh, batch, i, mesh.matrixWorld);
    motion.rows.upload(device);
    return Array.from({ length: mesh.count }, (_, i) => words[Math.floor(i / batch.span) * 16 + 12] + (i % batch.span));
  }
  const changedIndices = (before: number[], after: number[]) => after.flatMap((id, i) => (id !== before[i] ? [i] : []));
  const initial = frame();
  assert.equal(motion.rows.bytes, 2 * 64);
  assert.equal(new Set(initial).size, mesh.count);
  assert.deepEqual(frame(), initial);
  material.color.g = 0.25;
  const recolored = frame();
  assert.ok(recolored.every(id => !initial.includes(id)));
  assert.deepEqual(frame(), recolored);

  mesh.setColorAt(2, new T.Color(0xff0000));
  const dense = frame();
  assert.equal(motion.rows.bytes, mesh.count * 64);
  assert.ok(dense.every(id => !recolored.includes(id)));
  mesh.setColorAt(2, new T.Color(0x00ff00));
  const changed = frame();
  assert.deepEqual(changedIndices(dense, changed), [2]);
  assert.deepEqual(frame(), changed);
  mesh.instanceColor = null;

  geometry.morphAttributes.position = [geometry.attributes.position.clone() as T.BufferAttribute];
  geometry.morphAttributes.color = [geometry.attributes.normal.clone() as T.BufferAttribute];
  const source = new T.Mesh(geometry, material);
  mesh.setMorphAt(0, source);
  frame();
  assert.equal(motion.rows.bytes, 2 * 64);
  material.vertexColors = true;
  const morphs = frame();
  assert.equal(motion.rows.bytes, mesh.count * 64);
  source.morphTargetInfluences![0] = 0.5;
  mesh.setMorphAt(64, source);
  const moved = frame();
  assert.deepEqual(changedIndices(morphs, moved), [64]);
  assert.deepEqual(frame(), moved);
  motion.dispose();
  mesh.dispose();
  material.dispose();
  geometry.dispose();
});

test("changing the reflection flag preserves roughness and every packed copy's identity", t => {
  const { device, words } = buffers(t);
  const motion = new MotionTable(true, true);
  motion.classifyReflections = true;
  const material = new T.MeshStandardNodeMaterial();
  const mesh = new T.InstancedMesh(new T.PlaneGeometry(), material, 65);
  function frame(skip: boolean) {
    motion.begin();
    const batch = motion.register(mesh, mesh.count, undefined, true);
    motion.add(mesh, batch, 0, mesh.matrixWorld);
    const uploaded = motion.rows.upload(device);
    assert.equal(batch.skipReflection, skip);
    assert.equal(motion.rows.bytes, 128);
    const base = batch.instances[0]!.id;
    for (let row = 0; row < 2; row++) {
      assert.equal(words[16 * row + 12], (skip ? -1 : 1) * (base + row * 64));
      assert.equal(words[16 * row + 13], 1);
    }
    return { base, uploaded };
  }
  const first = frame(true);
  assert.ok(first.base > 0);
  assert.equal(first.uploaded, 128);
  assert.deepEqual(frame(true), { base: first.base, uploaded: 0 });
  // Changing a TSL input can change the budget without editing scalar roughness.
  material.roughnessNode = float(0.25);
  assert.deepEqual(frame(false), first);
  assert.deepEqual(frame(false), { base: first.base, uploaded: 0 });
  material.roughnessNode = null;
  assert.deepEqual(frame(true), first);
  motion.dispose();
  mesh.geometry.dispose();
  mesh.dispose();
  material.dispose();
});

test("hit reuse still tests tint separately for every placed copy", () => {
  const motion = new MotionTable(true);
  const mesh = new T.InstancedMesh(new T.PlaneGeometry(), new T.MeshStandardMaterial(), 3);
  mesh.setColorAt(1, new T.Color(0xff0000));
  function frame() {
    motion.begin();
    const batch = motion.register(mesh, mesh.count, undefined, true);
    assert.equal(batch.instances.length, mesh.count);
    for (let i = 0; i < mesh.count; i++) motion.add(mesh, batch, i, mesh.matrixWorld);
    return batch.instances.map(p => p.id);
  }
  const ids = frame();
  mesh.setColorAt(1, new T.Color(0xff00ff));
  const next = frame();
  assert.equal(ids[0], next[0]);
  assert.notEqual(ids[1], next[1]);
  assert.equal(ids[2], next[2]);
  assert.deepEqual(frame(), next);
  motion.dispose();
});
