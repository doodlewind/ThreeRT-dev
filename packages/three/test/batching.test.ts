import assert from "node:assert/strict";
import { test } from "node:test";
import * as T from "three/webgpu";
import { enableBatching, type BatchingOptions } from "../src/batching/index.ts";

type Item = { object: T.Mesh; material: T.Material };
/** A renderer that only asks its pipeline what to draw. */
function world(options?: BatchingOptions) {
  const standard = new T.StandardDrawingPipeline();
  const state = { drawingPipeline: standard, sortObjects: true, shadowMap: { type: T.PCFShadowMap }, coordinateSystem: T.WebGPUCoordinateSystem,
    backend: {} as object, hook: null as unknown, mrt: null as unknown, getRenderObjectFunction() { return this.hook; }, getMRT() { return this.mrt; }, getRenderTarget: () => null };
  const renderer = state as unknown as T.WebGPURenderer, batching = enableBatching(renderer, { stillShadows: false, ...options });
  (batching as unknown as { renderer: unknown }).renderer = renderer;
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(60, 1, 0.1, 100);
  camera.coordinateSystem = T.WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  camera.position.z = 20;
  const draw = (shadow = false) => {
    const items: Item[] = [], lights: T.Light[] = [];
    const list = { push: (object: T.Mesh, _g: unknown, material: T.Material) => items.push({ object, material }), pushLight: (l: T.Light) => lights.push(l) };
    scene.updateMatrixWorld(); camera.updateMatrixWorld();
    batching.begin(camera, {} as never);
    batching.project(scene, camera, 0, list as never, { shadowPass: shadow } as never);
    return { items, lights, count: (i: Item) => (i.object.geometry as T.InstancedBufferGeometry).instanceCount };
  };
  return { renderer, state, standard, batching, scene, camera, draw };
}
const box = new T.BoxGeometry(), ball = new T.SphereGeometry();
function fill(scene: T.Scene, n: number, geometry: T.BufferGeometry = box) {
  return Array.from({ length: n }, (_, i): T.Mesh => {
    const mesh = new T.Mesh(geometry, new T.MeshStandardMaterial({ color: i * 1000, roughness: i / n }));
    mesh.position.x = (i - n / 2) * 0.1;
    scene.add(mesh);
    return mesh;
  });
}

test("objects that differ in place, color and roughness are one draw", () => {
  const { scene, draw, batching } = world();
  fill(scene, 20); fill(scene, 10, ball);
  scene.add(new T.DirectionalLight());
  const { items, lights, count } = draw();
  assert.deepEqual(items.map(count).sort(), [10, 20]);
  assert.equal(lights.length, 1);
  assert.deepEqual([batching.stats.objects, batching.stats.draws, batching.stats.batched], [30, 2, 30]);
});

test("a row has the matrix, the color and the roughness of its object, also after these change", () => {
  const { scene, draw, batching } = world(), meshes = fill(scene, 6);
  draw();
  meshes[2].position.set(1, 2, 3);
  (meshes[3].material as T.MeshStandardMaterial).color.setRGB(0.25, 0.5, 0.75);
  (meshes[3].material as T.MeshStandardMaterial).roughness = 0.125;
  assert.equal(draw().items.length, 1);
  const [batch] = (batching as unknown as { batches: Map<string, { attribute: { array: Float32Array } }> }).batches.values(), rows = batch.attribute.array;
  assert.deepEqual([rows[2 * 20 + 3], rows[2 * 20 + 7], rows[2 * 20 + 11]], [1, 2, 3]);
  assert.deepEqual([...rows.slice(3 * 20 + 12, 3 * 20 + 16)], [0.25, 0.5, 0.75, 0.125]);
});

test("only what a view can see is in its draw", () => {
  const { scene, camera, draw } = world(), meshes = fill(scene, 8);
  meshes[0].position.x = 500;
  const first = draw();
  assert.equal(first.count(first.items[0]), 7);
  camera.position.x = 500;
  const second = draw();
  assert.equal(second.count(second.items[0]), 1);
});

test("what cannot be in a batch keeps its own draw, and says why", () => {
  const { scene, draw, batching } = world(), meshes = fill(scene, 12);
  const glass = meshes[0].material as T.MeshStandardMaterial;
  glass.transparent = true;
  (meshes[1] as T.Mesh).material = new T.MeshStandardNodeMaterial();
  meshes[2].onBeforeRender = () => {};
  meshes[3].userData.threeRTBatch = false;
  meshes[4].scale.x = -1;
  scene.add(new T.InstancedMesh(box, new T.MeshStandardMaterial(), 3));
  const { items } = draw(), { stats } = batching;
  assert.equal(items.length, 1 + 6);
  assert.deepEqual(stats.alone, { transparent: 1, nodes: 1, callbacks: 1, off: 1, instanced: 1, "moved by a shear": 1 });
  glass.transparent = false;
  glass.needsUpdate = true;
  draw();
  assert.equal(stats.batched, 8);
});

test("fewer than `min` are drawn as they are, and are still there after a long time", () => {
  const { scene, draw } = world();
  const [one] = fill(scene, 1);
  for (let i = 0; i < 700; i++) assert.equal(draw().items[0]?.object, one);
});

test("hidden, removed and added objects", () => {
  const { scene, draw } = world(), meshes = fill(scene, 10);
  const n = () => { const d = draw(); return d.items.reduce((sum, i) => sum + d.count(i), 0); };
  assert.equal(n(), 10);
  meshes[0].visible = false; scene.remove(meshes[1]);
  assert.equal(n(), 8);
  meshes[0].visible = true; fill(scene, 30);
  assert.equal(n(), 39);
});

test("a mesh that hangs on a bone is found, and bones alone are not searched", () => {
  const { scene, draw } = world(), root = new T.Bone(), hand = new T.Bone();
  root.add(hand); scene.add(root);
  assert.equal(draw().items.length, 0);
  let asked = 0;
  Object.defineProperty(hand, "visible", { get() { asked++; return true; } });
  draw();
  assert.equal(asked, 0);
  hand.add(new T.Mesh(box, new T.MeshStandardMaterial()));
  assert.equal(draw().items.length, 1);
});

/** A figure of one bone. */
function figure(scene: T.Scene, geometry: T.BufferGeometry, x = 0) {
  const mesh = new T.SkinnedMesh(geometry, new T.MeshStandardMaterial()), bone = new T.Bone();
  mesh.add(bone);
  mesh.bind(new T.Skeleton([bone]));
  bone.position.x = x;
  scene.add(mesh);
  return mesh;
}
function skin() {
  const geometry = new T.BoxGeometry(), n = geometry.attributes.position.count;
  geometry.setAttribute("skinIndex", new T.Uint16BufferAttribute(new Uint16Array(n * 4), 4));
  return geometry.setAttribute("skinWeight", new T.Float32BufferAttribute(Float32Array.from({ length: n * 4 }, (_, i) => i % 4 ? 0 : 1), 4));
}
type Inside = { poses: { attribute: { array: Float32Array } }; members: WeakMap<T.Mesh, { pose: { first: number } }> };
/** Where the bone of a figure is, as its shader finds it. */
const bone = (batching: unknown, mesh: T.Mesh) => {
  const { poses, members } = batching as Inside;
  return poses.attribute.array[members.get(mesh)!.pose.first * 4 + 3];
};

test("figures come and go, and the buffer of their bones stays as large as they need", () => {
  const { scene, draw, batching } = world(), geometry = skin(), stay = Array.from({ length: 4 }, (_, i) => figure(scene, geometry, i));
  let size = 0;
  for (let round = 0; round < 12; round++) {
    const guests = Array.from({ length: 10 }, (_, i) => figure(scene, geometry, 100 + i));
    for (let i = 0; i < 300; i++) draw();
    assert.deepEqual([...stay, ...guests].map((m) => bone(batching, m)), [0, 1, 2, 3, ...guests.map((_, i) => 100 + i)]);
    scene.remove(...guests);
    if (round === 3) size = (batching as unknown as Inside).poses.attribute.array.length;
  }
  assert.equal((batching as unknown as Inside).poses.attribute.array.length, size);
});

test("figures that were too few for a batch keep their bones until there are more", () => {
  const { scene, draw, batching } = world(), geometry = skin(), first = [figure(scene, geometry, 1), figure(scene, geometry, 2)];
  for (let i = 0; i < 700; i++) assert.equal(draw().items.length, 2);
  const all = [...first, figure(scene, geometry, 3), figure(scene, geometry, 4)];
  assert.equal(draw().items.length, 1);
  assert.deepEqual(all.map((m) => bone(batching, m)), [1, 2, 3, 4]);
});

test("a figure that is bound to another skeleton has the bones of that one", () => {
  const { scene, draw, batching } = world(), geometry = skin(), all = [1, 2, 3, 4].map((x) => figure(scene, geometry, x));
  draw();
  const other = new T.Bone();
  scene.add(other);
  all[2].bind(new T.Skeleton([other]), new T.Matrix4());
  other.position.x = 9;
  draw();
  assert.deepEqual(all.map((m) => bone(batching, m)), [1, 2, 9, 4]);
});

test("a view in which each draw is asked for has the objects of the application", () => {
  const { scene, state, draw } = world(), meshes = fill(scene, 9);
  state.hook = () => {};
  assert.deepEqual(new Set(draw().items.map((i) => i.object)), new Set(meshes));
  for (const mesh of meshes) mesh.castShadow = true;
  assert.equal(draw(true).items.length, 1);
  meshes[0].position.y = 1;
  state.hook = null;
  assert.equal(draw().items.length, 1);
});

test("without storage buffers for vertices each object has its own draw", () => {
  const { scene, state, draw } = world();
  fill(scene, 5);
  state.backend = { isWebGLBackend: true };
  assert.equal(draw().items.length, 5);
  state.backend = { device: { limits: { maxStorageBuffersInVertexStage: 0 } } };
  assert.equal(draw().items.length, 5);
  state.backend = { device: { limits: { maxStorageBuffersInVertexStage: 8 } } };
  assert.equal(draw().items.length, 1);
});

test("switched off and disposed, the renderer draws as before", () => {
  const { scene, batching, renderer, standard, draw } = world();
  fill(scene, 5);
  batching.enabled = false;
  assert.equal(draw().items.length, 5);
  batching.enabled = true;
  assert.equal(draw().items.length, 1);
  batching.dispose();
  assert.equal(renderer.drawingPipeline, standard);
});
