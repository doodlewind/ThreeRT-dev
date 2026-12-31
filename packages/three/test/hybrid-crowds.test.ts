import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three/webgpu";
import { Crowds, MAX_INSTANCES } from "../src/hybrid/passes/prepare/crowds.ts";
import type { Drawn } from "../src/hybrid/passes/prepare/drawn.ts";
import { contentOf } from "../src/hybrid/scene/geometry-content.ts";
import { checkHybridOptions } from "../src/hybrid/settings/options.ts";
import { MotionTable, numberOutside } from "../src/hybrid/tables/motion.ts";
import type { Placing } from "../src/hybrid/tables/rays/placing.ts";
import type { Crowds as Host, RayScene } from "../src/three-compat.ts";

function crowd(count: number, tinted = false) {
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshStandardNodeMaterial(), count), place = new THREE.Matrix4();
  for (let i = 0; i < count; i++) mesh.setMatrixAt(i, place.makeTranslation(i, 0, 0));
  if (tinted) for (let i = 0; i < count; i++) mesh.setColorAt(i, new THREE.Color(i / count, 0, 0));
  mesh.updateMatrixWorld(true);
  return mesh;
}
const draw = (o: THREE.Mesh) => ({ o, owner: o, geometry: o.geometry, mask: 1, parts: [] }) as unknown as Drawn;

/** A host for which the first copies of the first crowd look largest. */
class FirstComeFirst implements Host {
  readonly alive = new Set<number>();
  readonly looks: { crowd: number; count: number; written?: number[] }[] = [];
  private readonly counts = new Map<number, number>();
  private readonly chosen = new Map<number, number>();
  private readonly used = new Map<number, number>();
  private next = 0;
  takes = 0;
  add() { this.alive.add(++this.next); return this.next; }
  remove(crowd: number) { assert.ok(this.alive.delete(crowd)); }
  look(crowd: number, _: Float32Array, count: number, __: Float32Array, written?: Uint32Array) {
    this.counts.set(crowd, count);
    this.looks.push({ crowd, count, written: written && Array.from(written) });
  }
  choose(crowds: Uint32Array, _: Float64Array, room: number) {
    let all = 0;
    crowds.forEach((crowd, k) => {
      const some = Math.min(room - all, this.counts.get(crowd)!);
      this.chosen.set(crowd, some);
      all += some;
      if (some === (this.used.get(crowd) ?? 0)) crowds[k] = 0;
    });
    return all;
  }
  take(crowd: number, matrices: Float32Array, near: Float32Array, _: Float32Array | null, __: Float32Array | null, copies: Uint32Array,
    numbers: Uint32Array | null, ___: Uint32Array | undefined, ____: Uint32Array | undefined, most: number, report: Uint32Array) {
    this.takes++;
    // As the host reads it.
    most >>>= 0;
    const from = this.used.get(crowd) ?? 0, to = Math.min(this.chosen.get(crowd)!, from + most);
    for (let i = from; i < to; i++) {
      near.set(matrices.subarray(16 * i, 16 * i + 16), 16 * i);
      copies[i] = numbers![i] = i;
    }
    this.used.set(crowd, to);
    report.set(to > from ? [to, to, to - from, 1, 1, from, to, from, to] : [to, to, 0, 0, 0]);
  }
}

function budget(most: number) {
  const host = new FirstComeFirst(), rays = { crowds: host, room: MAX_INSTANCES };
  const placing = { sent: () => 0, record: (mesh: THREE.Mesh) => ({ mesh }) } as unknown as Placing;
  const crowds = new Crowds(rays as unknown as RayScene, placing, most), camera = new THREE.PerspectiveCamera();
  return { host, rays, crowds, arrange: (draws: Drawn[], met = true) => crowds.arrange(draws, camera, () => met, true) };
}

test("a scene within its budget is left alone", () => {
  const { host, arrange } = budget(1000), draws = [draw(crowd(900)), draw(crowd(100))], before = [...draws];
  assert.equal(arrange(draws), 0);
  assert.deepEqual(draws, before);
  assert.equal(host.looks.length, 0);
});

test("beyond the budget the copies that rays meet are those of another mesh", () => {
  const { host, arrange } = budget(1600), source = crowd(3000, true), small = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
  const draws = [draw(small), draw(source)];
  // One sixteenth stays free for those that come while others go, and the mesh that has no copies needs one.
  assert.equal(arrange(draws), 3000 - 1499);
  assert.equal(draws[0].o, small);
  const { o, owner, crowd: rows } = draws[1], near = o as THREE.InstancedMesh;
  assert.ok(near !== source && near === owner && near.isInstancedMesh);
  assert.equal(rows!.source, source);
  assert.equal(near.material, source.material);
  assert.equal(near.geometry, source.geometry);
  assert.equal(near.matrixWorld, source.matrixWorld);
  assert.ok(near.count >= 1499 && near.count <= 1600);
  assert.equal(near.instanceMatrix.array[16 * 7 + 12], 7);
  assert.equal(rows!.numbers.array[1498], 1498);
  assert.equal(rows!.numbers.array[1499], numberOutside(1499));
  assert.deepEqual(near.instanceMatrix.updateRanges, [{ start: 0, count: 16 * 1499 }]);
  // Nothing has been written to since, and nobody has come or gone.
  const { version } = near.instanceMatrix, again = [draw(small), draw(source)];
  assert.equal(arrange(again), 3000 - 1499);
  assert.equal(again[1].o, near);
  assert.equal(near.instanceMatrix.version, version);
  assert.deepEqual([host.looks.length, host.takes], [1, 1]);
  // Someone says which one, or that there is another.
  source.instanceMatrix.addUpdateRange(16 * 5, 16);
  source.instanceMatrix.needsUpdate = true;
  arrange([draw(small), draw(source)]);
  assert.deepEqual([host.looks.length, host.takes, host.looks[1].written], [2, 2, [5, 6]]);
  source.count--;
  arrange([draw(small), draw(source)]);
  assert.deepEqual([host.looks.length, host.takes, host.looks[2].written], [3, 2, []]);
  source.setColorAt(3, new THREE.Color(1, 1, 1));
  source.instanceColor!.needsUpdate = true;
  arrange([draw(small), draw(source)]);
  assert.deepEqual([host.looks.length, host.takes], [3, 3]);
});

test("the crowd ends when there is room for its copies twice", () => {
  const { host, arrange } = budget(1600), source = crowd(3000);
  const outside = (count: number) => {
    source.count = count;
    const draws = [draw(source)], left = arrange(draws);
    return draws[0].crowd ? left : undefined;
  };
  assert.equal(outside(1600), undefined);
  assert.equal(outside(1601), 101);
  assert.equal(outside(801), 0);
  assert.equal(outside(800), undefined);
  assert.equal(host.alive.size, 0);
  assert.equal(outside(1600), undefined);
});

test("no more copies come in than the ray scene has slots for", () => {
  const { rays, arrange } = budget(1600), source = crowd(3000);
  rays.room = 400;
  assert.equal(arrange([draw(source)]), 2600);
  assert.equal(arrange([draw(source)]), 2200);
});

test("meshes that no ray meets have a budget of their own, and those that cannot be split are counted", () => {
  const { host, arrange } = budget(1000), seen = crowd(2000), draws = [draw(seen)];
  assert.equal(arrange(draws, false), 0, "none of them is missing for a ray");
  assert.equal(draws[0].crowd!.source, seen);
  assert.equal(draws[0].crowd!.numbers.array[936], 936, "as many as there is room for have a history");
  host.looks.length = 0;
  const morphed = crowd(700), split = crowd(900);
  morphed.morphTexture = new THREE.DataArrayTexture() as unknown as THREE.DataTexture;
  const mixed = [draw(morphed), draw(split)];
  assert.equal(arrange(mixed), 900 - (Math.floor(1000 * 15 / 16) - 700));
  assert.equal(mixed[0].o, morphed);
  assert.deepEqual(host.looks.map(({ count }) => count), [900]);
});

test("a mesh with other arrays starts again, and one that is gone is forgotten", () => {
  const { host, crowds, arrange } = budget(100), a = crowd(200), b = crowd(200);
  arrange([draw(a), draw(b)]);
  assert.deepEqual([...host.alive], [1, 2]);
  a.instanceMatrix = new THREE.InstancedBufferAttribute(new Float32Array(16 * 300), 16);
  arrange([draw(a), draw(b)]);
  assert.deepEqual([...host.alive].sort(), [2, 3]);
  for (let i = 0; i < 70; i++) arrange([draw(a)]);
  assert.deepEqual([...host.alive], [3]);
  crowds.clear();
  assert.equal(host.alive.size, 0);
});

test("copies without a row share one that says where all of them were", () => {
  const COUNT = 200, PLACES = 80, source = crowd(COUNT), near = crowd(PLACES), table = new MotionTable();
  const copies = Uint32Array.from({ length: PLACES }, (_, i) => 2 * i + 1), numbers = new THREE.InstancedBufferAttribute(new Uint32Array(COUNT), 1);
  for (let i = 0; i < COUNT; i++) numbers.array[i] = numberOutside(i);
  copies.forEach((copy, i) => { numbers.array[copy] = i; });
  const content = contentOf(source.geometry), last = source.matrixWorld.clone(), place = new THREE.Matrix4();
  const frame = () => {
    table.begin();
    const batch = table.register(near, PLACES);
    table.crowd(batch, { source, copies, numbers }, last, content);
    for (let i = 0; i < PLACES; i++) {
      near.getMatrixAt(i, place);
      table.add(near, batch, i, place.premultiply(source.matrixWorld), undefined, content);
    }
    last.copy(source.matrixWorld);
    return batch;
  };
  const batch = frame(), others = batch.others!.batch;
  assert.equal(table.numbersOf(source), numbers);
  assert.equal(table.offset(source), batch.offset);
  // Every 64th copy has the same number, and they stand in one row.
  assert.equal(others.span, 64);
  for (const copy of [0, 63, 130]) assert.equal(table.prepassOffsetOutside(source) + numberOutside(copy), 2 ** 22 + 64 * others.offset + copy % 64);
  // A copy that changes sides goes on with its history.
  for (const i of [0, 40, 79]) assert.equal(batch.instances[i].id, others.instances[0].id + copies[i] % 64);
  // The crowd moves as a whole: so do those without a row.
  source.position.x = 3;
  source.updateMatrixWorld(true);
  frame();
  const { data } = table.rows as unknown as { data: Float32Array };
  assert.equal(data[16 * others.offset + 3], -3, "three metres back");
  // In a view without it, its numbers are those of its copies.
  table.begin();
  assert.equal(table.numbersOf(source), undefined);
  assert.equal(table.offset(source), undefined);
  assert.equal(table.prepassOffsetOutside(source), 0);
});

test("the number of instances that rays meet is a whole one", () => {
  for (const maxRayInstances of [0, -1, 1.5, NaN, Infinity]) assert.throws(() => checkHybridOptions({ maxRayInstances }), RangeError);
  checkHybridOptions({ maxRayInstances: 250_000 });
  assert.equal(new Crowds({} as RayScene, {} as Placing, 2 ** 24).most, MAX_INSTANCES);
});
