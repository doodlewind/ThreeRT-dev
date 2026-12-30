import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three/webgpu";
import { contentOf } from "../src/hybrid/scene/geometry-content.ts";
import { InstanceTracker } from "../src/hybrid/scene/instances.ts";
import { RayChunks, type Traced } from "../src/hybrid/tables/rays/chunks.ts";
import type { Placed } from "../src/hybrid/tables/rays/reader.ts";
import { VisibleTriangles } from "../src/hybrid/view/draws/visible.ts";
import type { RayScene } from "../src/three-compat.ts";

test("a geometry has other numbers after each change, and no two have the same", () => {
  const g = new THREE.BoxGeometry(), content = contentOf(g).look(), { DynamicDrawUsage, StaticDrawUsage } = THREE;
  const now = () => { const { revision, topology, attributes } = content.look(); return { revision, topology, attributes }; };
  /** Which of the numbers are others after an edit. */
  const after = (edit: () => void) => {
    const before = now();
    edit();
    const changed = now();
    assert.deepEqual(now(), changed, "nothing has happened since");
    return (["revision", "topology", "attributes"] as const).filter(name => before[name] !== changed[name]);
  };
  assert.equal(contentOf(g), content);
  assert.deepEqual(after(() => {}), []);
  assert.deepEqual(after(() => { g.getAttribute("position").needsUpdate = true; }), ["revision"]);
  assert.deepEqual(after(() => { g.setAttribute("position", g.getAttribute("position").clone()); }), ["revision", "attributes"]);
  assert.deepEqual(after(() => { g.index!.needsUpdate = true; }), ["revision", "topology"]);
  assert.deepEqual(after(() => { g.setIndex(g.index!.clone()); }), ["revision", "topology", "attributes"]);
  assert.deepEqual(after(() => { g.setIndex(null); }), ["revision", "topology", "attributes"]);
  // Without an index the vertices are the corners.
  assert.deepEqual(after(() => { g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(27), 3)); }), ["revision", "topology", "attributes"]);
  // It holds no other attribute.
  assert.deepEqual(after(() => { g.getAttribute("uv").needsUpdate = true; }), []);

  const position = g.getAttribute("position") as THREE.BufferAttribute;
  position.setUsage(DynamicDrawUsage);
  const dynamic = now();
  assert.equal(content.dynamic, true);
  assert.notEqual(now().revision, dynamic.revision);
  assert.equal(now().topology, dynamic.topology);
  position.setUsage(StaticDrawUsage);
  now();
  assert.equal(content.dynamic, false);

  const other = contentOf(new THREE.BoxGeometry().copy(g)).look(), mine = Object.values(now());
  for (const n of [other.revision, other.topology, other.attributes]) assert.ok(!mine.includes(n));
});

test("a mesh has another number for every place, and knows where it was in the last frame that had it", () => {
  const mesh = new THREE.Mesh(), tracker = new InstanceTracker(), record = tracker.of(mesh);
  assert.equal(tracker.of(mesh), record);
  const at = (frame: number, x: number) => {
    const { pose } = record;
    mesh.matrixWorld.makeTranslation(x, 0, 0);
    record.look(frame);
    return [record.pose !== pose, record.last.elements[12]];
  };
  // There is nothing before the first frame.
  assert.deepEqual(at(1, 3), [true, 3]);
  assert.deepEqual(at(2, 3), [false, 3]);
  assert.deepEqual(at(3, 4), [true, 3]);
  // One frame has one look, however many draws a mesh has.
  assert.deepEqual(at(3, 9), [false, 3]);
  assert.deepEqual(at(4, 5), [true, 4]);
  assert.deepEqual(at(5, 5), [false, 5]);
  // It has been away.
  assert.deepEqual(at(9, 5), [false, 5]);
  assert.deepEqual(at(20, 6), [true, 5]);
  // Whoever still has a number of the old record sees that this is another one.
  const { pose } = record;
  tracker.clear();
  const next = tracker.of(mesh);
  next.look(1);
  assert.notEqual(next, record);
  assert.ok(next.pose > pose);
});

/** Meshes at one place, as the rays and the camera get them. */
function crowd(count: number) {
  Object.assign(globalThis, { GPUBufferUsage: { VERTEX: 1, COPY_DST: 2, STORAGE: 4 } });
  const added: number[][] = [], retained: number[] = [], sizes: number[] = [];
  const rays = {
    chunks: {
      add(p: Float32Array, index: Uint16Array | null) { sizes.push((index?.length ?? p.length / 3) / 3); return true; },
      sort: () => 1, size: () => sizes.reduce((sum, n) => sum + n), take: () => true, end() { sizes.length = 0; },
    },
    add(...args: Parameters<RayScene["add"]>) { added.push(Array.from(args[9]).slice(12, 15)); return 0; },
    retain(slot: number) { retained.push(slot); },
  } as unknown as RayScene;
  const device = { createBuffer: ({ size }: { size: number }) => ({ size, getMappedRange: () => new ArrayBuffer(size), unmap() {}, destroy() {} }) } as unknown as GPUDevice;
  const tracker = new InstanceTracker(), chunks = new RayChunks(device, rays), visible = new VisibleTriangles(device, rays);
  const material = new THREE.MeshStandardMaterial(), camera = new THREE.PerspectiveCamera();
  const meshes = Array.from({ length: count }, () => new THREE.Mesh(new THREE.SphereGeometry(1, 64, 40), material));
  let frame = 0;
  return {
    meshes,
    /** The meshes whose triangles are in chunks, the places that the chunks came to, and the meshes that move to the camera. */
    frame(drawn = meshes) {
      frame++;
      added.length = retained.length = 0;
      visible.begin();
      const traced = drawn.map((o): Traced => {
        const seen = { record: tracker.of(o), content: contentOf(o.geometry).look() };
        seen.record.look(frame);
        return { o, ...seen, geometry: o.geometry, owner: o, mask: 7, solid: true, parts: [{}] };
      });
      chunks.arrange(traced, () => 7);
      chunks.submit(() => {});
      chunks.built();
      for (const [chunk, draw] of traced.entries()) visible.open({ draw: { ...draw, parts: [{ material }] }, camera, current: true, chunk } as unknown as Placed);
      const { members: kinds } = visible as unknown as { members: (number | { flags: number })[] };
      return {
        members: drawn.map(o => chunks.member(o) !== undefined),
        added: added.map(place => place[0]), kept: retained.length,
        moving: kinds.map(kind => typeof kind !== "number" && (kind.flags & 8) !== 0),
      };
    },
  };
}

test("a chunk goes with the meshes that it stands for, and is given up when one of them goes its own way", context => {
  context.after(() => { Reflect.deleteProperty(globalThis, "GPUBufferUsage"); });
  const all = [true, true, true], none = [false, false, false];
  const move = (meshes: THREE.Mesh[], x: number) => { for (const o of meshes) o.matrixWorld.makeTranslation(x, 0, 0); };
  const make = () => {
    const f = crowd(3);
    assert.deepEqual(f.frame(), { members: all, added: [0], kept: 0, moving: none });
    assert.deepEqual(f.frame(), { members: all, added: [], kept: 1, moving: none });
    move(f.meshes, 2);
    assert.deepEqual(f.frame(), { members: all, added: [2], kept: 0, moving: all });
    assert.deepEqual(f.frame(), { members: all, added: [], kept: 1, moving: none });
    return f;
  };
  let f = make();
  move(f.meshes.slice(0, 1), 3);
  assert.deepEqual(f.frame(), { members: none, added: [], kept: 0, moving: [true, false, false] });
  f = make();
  move(f.meshes.slice(1, 2), 3);
  assert.deepEqual(f.frame(), { members: none, added: [], kept: 0, moving: [false, true, false] });
  f = make();
  f.meshes[2].geometry.getAttribute("position").needsUpdate = true;
  assert.deepEqual(f.frame().members, none);
  f = make();
  assert.deepEqual(f.frame(f.meshes.slice(0, 2)).members, [false, false]);
});
