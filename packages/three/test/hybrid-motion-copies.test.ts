import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three/webgpu";
import { MotionTable } from "../src/hybrid/tables/motion.ts";
import { CHANGED } from "../src/hybrid/scene/instances.ts";

const COUNT = 40;

function crowd() {
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshStandardNodeMaterial(), COUNT);
  mesh.updateMatrixWorld(true);
  return mesh;
}

function rows(table: MotionTable, offset: number) {
  const { data } = table.rows as unknown as { data: Float32Array };
  return Array.from({ length: COUNT }, (_, i) => Array.from(data.subarray((offset + i) * 16, (offset + i + 1) * 16)));
}

// The same frames through both paths: every copy by itself, and the batch as a whole.
test("a batch of copies gets the motion that each copy would get", () => {
  const mesh = crowd(), one = new MotionTable(), all = new MotionTable(), slots = new Int32Array(COUNT).fill(CHANGED);
  let seed = 1;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647, place = new THREE.Object3D(), local = new THREE.Matrix4();
  const at = Array.from({ length: COUNT }, () => [random() * 90 - 45, random() * 4, random() * 90 - 45, random() * 6, 0.4 + random()]);
  for (let frame = 0; frame < 9; frame++) {
    const changed = new Set<number>();
    for (let i = 0; i < COUNT; i++) {
      // Some always move, some now and then, some never; one goes away and comes back.
      const moves = frame === 0 || i % 3 === 0 || (i % 3 === 1 && (frame + i) % 4 === 0), gone = i === 7 && frame > 2 && frame < 6;
      if (moves) { at[i][0] += random() - 0.5; at[i][2] += random() - 0.5; at[i][3] += 0.1; }
      if (!moves && !(i === 7 && (frame === 3 || frame === 6))) continue;
      changed.add(i);
      const [x, y, z, turn, size] = at[i];
      place.position.set(x, y, z);
      place.rotation.set(0.1, turn, 0.05);
      place.scale.set(size, size * 1.2, size * 0.9);
      place.updateMatrix();
      mesh.setMatrixAt(i, gone ? local.makeScale(0, 0, 0) : place.matrix);
    }
    const histories = [one, all].map(table => { table.begin(frame === 0); return table.register(mesh, COUNT); });
    for (let i = 0; i < COUNT; i++) {
      if (!changed.has(i)) { if (slots[i] >= 0) one.retain(histories[0], i); continue; }
      slots[i] = CHANGED;
      mesh.getMatrixAt(i, local);
      if (local.determinant() !== 0) one.add(mesh, histories[0], i, local);
    }
    assert.equal(all.addCopies(mesh, histories[1], slots, COUNT), true);
    assert.equal(all.moving, one.moving);
    const [a, b] = [rows(one, histories[0].offset), rows(all, histories[1].offset)];
    for (let i = 0; i < COUNT; i++) {
      if (slots[i] === -1) continue;
      for (let k = 0; k < 16; k++) assert.ok(Math.abs(a[i][k] - b[i][k]) < 2e-4, `frame ${frame} copy ${i} number ${k}: ${a[i][k]} and ${b[i][k]}`);
    }
  }
});

test("a mesh keeps its rows whatever comes, goes or grows before it", () => {
  const table = new MotionTable(), [first, grows, last, late] = [crowd(), crowd(), crowd(), crowd()], place = new THREE.Matrix4();
  const frame = (...meshes: [THREE.InstancedMesh, number][]) => {
    table.begin();
    return meshes.map(([mesh, count]) => {
      const batch = table.register(mesh, count);
      for (let i = 0; i < count; i++) table.add(mesh, batch, i, place.makeTranslation(i, 0, 0));
      return batch;
    });
  };
  /** Nobody has the same rows, and all have enough. */
  const apart = (batches: { offset: number; room: number }[]) => {
    let end = 0;
    for (const { offset, room } of [...batches].sort((a, b) => a.offset - b.offset)) {
      assert.ok(offset >= end);
      end = offset + room;
    }
    return end;
  };
  const before = frame([first, 40], [grows, 10], [last, 40]), at = before[2].offset;
  assert.deepEqual(before.map(b => b.offset), [0, 40, 50]);
  const more = frame([late, 5], [first, 40], [grows, 11], [last, 40]);
  assert.equal(more[3].offset, at);
  assert.equal(more[3].rewrite, false);
  assert.equal(more[2].rewrite, true, "it has grown, and is somewhere else");
  assert.equal(more[2].room, 16);
  apart(more);
  // Those that have left give their rows to others a frame later.
  assert.equal(frame([last, 40])[0].rewrite, false);
  const again = frame([last, 40], [first, 40], [late, 40]);
  assert.equal(again[0].rewrite, false);
  assert.ok(again[1].rewrite && again[2].rewrite);
  assert.ok(apart(again) <= 130);
  assert.ok(table.fits);
});

test("rows that are left in pieces are handed out again", () => {
  const table = new MotionTable(), small = Array.from({ length: 8 }, crowd), large = crowd(), eighth = 2 ** 19;
  let batches: ReturnType<MotionTable["register"]>[] = [];
  const frame = (meshes: THREE.InstancedMesh[], more?: number) => {
    table.begin();
    batches = meshes.map(mesh => table.register(mesh, eighth));
    if (more) batches.push(table.register(large, more));
    return table.fits;
  };
  assert.ok(frame(small));
  const some = small.filter((_, i) => i % 2);
  assert.ok(frame(some));
  assert.ok(frame(some));
  assert.equal(frame(some, 4 * eighth), false, "half of the rows are free, but no two pieces are next to each other");
  assert.ok(frame(some, 4 * eighth));
  assert.ok(batches.every(batch => batch.rewrite), "nothing is left of the frame that did not fit");
  assert.equal(frame(small, 1), false, "there are not that many");
});

test("a mesh that gets a row for each copy after all has as many as it needs", () => {
  const table = new MotionTable(), many = crowd(), placed = crowd();
  for (let i = 0; i < 2; i++) {
    table.begin();
    // Behind so many rows there is no number left for copies that share theirs.
    table.register(many, 2 ** 16);
    const { span, room, offset } = table.register(placed, 100, undefined, true);
    assert.deepEqual([span, room, offset], [1, 100, 2 ** 16]);
  }
});

test("a crowd at rest keeps its rows, and one that is placed by its parent is added copy by copy", () => {
  const mesh = crowd(), table = new MotionTable(), slots = new Int32Array(COUNT).fill(CHANGED), m = new THREE.Matrix4();
  for (let i = 0; i < COUNT; i++) mesh.setMatrixAt(i, m.makeTranslation(i, 0, 0));
  table.begin(true);
  let history = table.register(mesh, COUNT);
  assert.equal(table.addCopies(mesh, history, slots, COUNT), true);
  const first = rows(table, history.offset);
  for (let i = 0; i < COUNT; i++) { mesh.setMatrixAt(i, m.makeTranslation(i, 1, 0)); slots[i] = CHANGED; }
  table.begin();
  history = table.register(mesh, COUNT);
  table.addCopies(mesh, history, slots, COUNT);
  assert.equal(table.moving, COUNT);
  assert.equal(rows(table, history.offset)[3][7], -1, "one metre back down");
  // They have stopped: retained, and their rows say so.
  table.begin();
  history = table.register(mesh, COUNT);
  table.retainRange(history, 0, COUNT);
  assert.deepEqual(rows(table, history.offset), first);
  mesh.position.x = 2;
  mesh.updateMatrixWorld(true);
  assert.equal(table.addCopies(mesh, history, slots, COUNT), false);
});
