// A Pixi 3D scene against an engine that writes down what it is told.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { BatchedMesh3D, CubeGeometry, Material3D, Matrix4, Mesh3D, PointLight, updateView3DTransforms, View3D } from "@pixi/3d";
import { RenderTexture } from "pixi.js";
import type { PixiPathEngine } from "../src/engine.ts";
import { type PathOptions, SceneSync } from "../src/scene.ts";

type Call = [name: string, ...args: any[]];
let calls: Call[] = [];
const engine = new Proxy({}, { get: (_, name: string) => (...args: unknown[]) => (calls.push([name, ...args]), true) }) as PixiPathEngine;
const named = (name: string) => calls.filter(([n]) => n === name);
let view: View3D;
let scene: SceneSync;
const frame = (options: PathOptions = {}): Call[] => {
  calls = [];
  updateView3DTransforms(view);
  scene.sync(view, options, 320, 200);
  return calls;
};

beforeEach(() => {
  view = new View3D({ width: 320, height: 200 });
  scene = new SceneSync(engine);
});

test("a still scene is told once", () => {
  view.root.addChild(new Mesh3D({ geometry: new CubeGeometry(), material: new Material3D() }));
  frame();
  assert.equal(named("geometry").length, 1);
  assert.equal(named("material").length, 1);
  assert.deepEqual(named("object").map(([, , desc]) => desc.kind).sort(), ["camera", "mesh"]);
  assert.deepEqual(frame(), []);
});

test("a moved mesh is a matrix, a removed one is gone, a hidden one keeps its place", () => {
  const mesh = view.root.addChild(new Mesh3D({ geometry: new CubeGeometry(), material: new Material3D() }));
  frame();
  mesh.position.x = 3;
  const moved = frame();
  assert.deepEqual(moved.map(([name]) => name), ["matrix"]);
  assert.equal(moved[0]![2][12], 3);
  mesh.visible = false;
  assert.deepEqual(frame().map(([name, , shown]) => [name, shown]), [["visible", false]]);
  mesh.visible = true;
  assert.deepEqual(named("remove"), []);
  frame();
  view.root.removeChild(mesh);
  assert.equal(frame().filter(([name]) => name === "remove").length, 1);
});

test("meshes share a geometry and a material; an edit of the material is one call", () => {
  const [geometry, material] = [new CubeGeometry(), new Material3D({ roughness: 0.5 })];
  for (let i = 0; i < 3; i++) view.root.addChild(new Mesh3D({ geometry, material }));
  frame();
  assert.equal(named("geometry").length, 1);
  assert.equal(named("material").length, 1);
  material.roughness = 0.25;
  const edit = frame();
  assert.deepEqual(edit.map(([name]) => name), ["material"]);
  assert.equal(edit[0]![2].roughness, 0.25);
});

test("a light is changed in place, and casts shadows unless the scene's flags are asked for", () => {
  const light = view.root.addChild(new PointLight({ intensity: 2, castShadow: false }));
  frame();
  const made = named("object").find(([, , desc]) => desc.kind === "light")!;
  assert.equal(made[2].light.castShadow, true);
  light.intensity = 5;
  assert.deepEqual(frame().map(([name, id, desc]) => [name, id, desc.intensity]), [["light", made[1], 5]]);
  assert.equal(frame({ shadows: "authored" })[0]![2].castShadow, false);
});

test("a render texture in an emissive slot goes to two textures in turn, while Pixi draws it", () => {
  const picture = RenderTexture.create({ width: 8, height: 8 });
  view.root.addChild(new Mesh3D({ geometry: new CubeGeometry(), material: new Material3D({ emissive: { texture: picture, strength: 2 } }) }));
  const first = frame({ pictureLight: 4 });
  assert.equal(first.filter(([name]) => name === "texture").length, 2);
  assert.equal(first.filter(([name]) => name === "shader").length, 1);
  const written: string[] = [];
  const renderer = { texture: { getGpuSource: () => ({}) } } as never;
  const write = () => {
    calls = [];
    scene.writeLive(renderer);
    written.push(...named("writeStreamTexture").map(([, name]) => name));
  };
  write();
  scene.drawn(picture.source);
  const [, , desc] = frame({ pictureLight: 4 }).find(([name]) => name === "material")!;
  write();
  assert.notEqual(written[0], written[1]);
  assert.deepEqual(desc.shader.params.slice(8), [1, 1, 4, 1], "the other texture, the light's gain, changing");
  // Pixi has not drawn it since: the same texture, and a surface that keeps its history.
  const still = frame({ pictureLight: 4 }).find(([name]) => name === "material")!;
  assert.deepEqual(still[2].shader.params.slice(8), [1, 1, 4, 0]);
  write();
  assert.equal(written[1], written[2]);
  assert.deepEqual(frame({ pictureLight: 4 }), []);
});

test("a batch is an instanced object for each geometry and material", () => {
  const batch = view.root.addChild(new BatchedMesh3D({ size: 4 }));
  const [geometry, material] = [new CubeGeometry(), new Material3D()];
  for (let i = 0; i < 4; i++) {
    batch.setGeometryAt(i, geometry);
    batch.setMaterialAt(i, material);
    const matrix = new Matrix4();
    matrix.elements[12] = i;
    batch.setMatrixAt(i, matrix);
  }
  frame();
  const [, , count, matrices] = named("instances")[0]!;
  assert.equal(count, 4);
  assert.deepEqual([0, 1, 2, 3].map((i) => matrices[i * 16 + 12]), [0, 1, 2, 3]);
  assert.deepEqual(frame(), []);
});
