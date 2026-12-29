import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { SkyMesh } from "three/addons/objects/SkyMesh.js";
import { compileNodeMaterial } from "../src/tsl.ts";
import { DeformationPass } from "../src/hybrid/passes/prepare/deform.ts";
import { NormalMaterials } from "../src/hybrid/passes/surfaces/prepass.ts";
import { resolver } from "../src/hybrid/scene/attributes.ts";
import { blendLayer, materialIssue } from "../src/hybrid/scene/sections.ts";
import type { NodeMaterialFrame } from "../src/types.ts";

// (Half of these are not in the declarations of three.js, or not with the types they are used with here.)
const { Fn, cameraProjectionMatrix, cameraViewMatrix, modelViewMatrix, modelViewProjection, modelWorldMatrix, positionGeometry, positionLocal,
  positionView, positionWorld, normalView, varyingProperty, vec3, vec4 } = TSL as any;

const compact = (code: string) => code.replace(/\s+/g, " ").trim();
const projected = (local: unknown) => cameraProjectionMatrix.mul(modelViewMatrix).mul(local);
const material = (vertexNode: unknown, more: object = {}) => Object.assign(new T.MeshStandardNodeMaterial(), { vertexNode }, more);
const compile = (m: T.Material, options: object = {}) =>
  compileNodeMaterial(m, { hybrid: { attribute: resolver(new T.PlaneGeometry(), 1, []), ...options } });

const mesh = new T.Mesh();
mesh.position.set(40, -3, 7);
mesh.rotation.set(0.3, 1.1, -0.4);
mesh.scale.set(2, -0.5, 1.5);
mesh.updateMatrixWorld();
const lens = new T.PerspectiveCamera(50, 1.5, 0.1, 2000), flat = new T.OrthographicCamera(-40, 60, 30, -20, 0.5, 900);
for (const camera of [lens, flat]) {
  camera.position.set(3, 40, 90);
  camera.lookAt(mesh.position);
  camera.updateMatrixWorld();
}
const frame = (camera: T.Camera) => ({ renderer: null, scene: null, material: null, object: mesh, time: 0, camera }) as unknown as NodeMaterialFrame;

test("what a vertexNode shows is taken from the screen back to the space of the object", () => {
  const { vertex, dropped, used } = compile(material(cameraProjectionMatrix.mul(cameraViewMatrix).mul(modelWorldMatrix).mul(positionLocal)));
  assert.deepEqual(dropped, []);
  assert.ok(used.includes("vertexNode"));
  assert.equal(vertex!.perObject, true);
  assert.match(compact(vertex!.code), /if \( \( motion\.params\[16\]\.x != 0\.0 \) \) \{ (\w+) = (\w+)\.w; \} else \{ \1 = \2\.z; \}/);
  for (const camera of [lens, flat]) {
    // The parameters: the projection, the view, the place of the object, the way back and the kind of the camera.
    const params = Float32Array.from(vertex!.params(frame(camera))), matrix = (k: number) => new T.Matrix4().fromArray(params, 16 * k);
    assert.equal(params[64] !== 0, camera === lens);
    for (const p of [new T.Vector3(0.5, -2, 3), new T.Vector3(-30, 12, 200)]) {
      const clip = new T.Vector4(p.x, p.y, p.z, 1).applyMatrix4(matrix(2)).applyMatrix4(matrix(1)).applyMatrix4(matrix(0));
      const back = new T.Vector3(clip.x, clip.y, camera === lens ? clip.w : clip.z).applyMatrix4(matrix(3));
      assert.ok(back.distanceTo(p) < 1e-3, `${camera.type} ${back.toArray()}`);
    }
  }
});

test("the jitter of the pixels moves no vertex", () => {
  const { vertex } = compile(material(projected(positionLocal)));
  const camera = lens.clone(), still = vertex!.params(frame(camera));
  camera.projectionMatrix.elements[8]! += 0.003;
  camera.projectionMatrix.elements[9]! -= 0.002;
  assert.deepEqual(vertex!.params(frame(camera)), still);
});

test("a program can use what the vertex stage of Three.js has", () => {
  const cases: [string, unknown][] = [
    ["all in one", modelViewProjection],
    ["the depth is written", Fn(() => { const at = modelViewProjection; at.z.assign(at.w); return at; })()],
    ["view space", cameraProjectionMatrix.mul(vec4(positionView.add(normalView.mul(0.1)), 1))],
    ["the position is written", Fn(() => { positionLocal.y.addAssign(1); return modelViewProjection; })()],
  ];
  for (const [name, node] of cases) {
    const { vertex, dropped } = compile(material(node));
    assert.deepEqual(dropped, [], name);
    assert.ok(vertex!.params(frame(lens)).every(Number.isFinite), name);
    assert.match(vertex!.code, /var vert = i;/, name);
  }
});

test("a program that draws straight to the screen has no place in the world", () => {
  const { vertex, dropped } = compile(material(vec4(positionGeometry.xy, 0, 1), { positionNode: positionLocal.mul(2) }));
  assert.equal(vertex, null, "the positionNode alone is not where the mesh is");
  assert.deepEqual(dropped.map(d => d.slot), ["vertexNode"]);
  assert.match(dropped[0]!.needs.join(), /projection of the camera/);
});

test("a vertexNode runs after the positionNode, and shadows can have the latter alone", () => {
  const positionNode = positionLocal.add(vec3(0, 3, 0));
  const { vertex, shadowVertex, used } = compile(material(projected(positionLocal.mul(5)), { positionNode, castShadowPositionNode: positionNode }));
  assert.deepEqual(used, ["positionNode", "vertexNode"]);
  assert.match(compact(vertex!.code), /(\w+) = \( vert\.p \+ vec3<f32>\( 0\.0, 3\.0, 0\.0 \) \);.*\( \1 \* vec3<f32>\( 5\.0 \) \)/);
  assert.match(compact(shadowVertex!.code), /p = \( vert\.p \+ vec3<f32>\( 0\.0, 3\.0, 0\.0 \) \);$/);
});

test("the values of a hit are those from before the vertexNode, as they are for the camera", () => {
  const code = (more: object, options?: object) => compact(compile(material(projected(positionLocal.mul(5)), more), options).code);
  assert.match(code({ colorNode: positionLocal }), /o\.base = \(vec4<f32>\( hitAttribute\(hit, 0u\)\.xyz, 1\.0 \)\)/);
  assert.match(code({ colorNode: positionWorld }), /object_matrix\(hit\) \* vec4<f32>\( hitAttribute\(hit, 0u\)\.xyz, 1\.0 \)/);
  assert.match(code({ colorNode: positionLocal, positionNode: positionLocal.mul(3) }), /hitAttribute\(hit, 0u\)\.xyz \* vec3<f32>\( 3\.0 \)/);
  // With a pose the hit only knows where the vertices are now.
  assert.match(code({ colorNode: positionLocal }, { mesh: () => true }), /hit\.wp/);
});

test("a hit computes what the program writes for the fragments", () => {
  const place = varyingProperty("vec3", "vPlace"), view = varyingProperty("vec3", "vView");
  const vertexNode = Fn(() => {
    const at = modelWorldMatrix.mul(vec4(positionLocal, 1)).xyz.toVar();
    at.y.addAssign(1);
    place.assign(at);
    view.assign(cameraViewMatrix.mul(vec4(at, 1)).xyz);
    return cameraProjectionMatrix.mul(vec4(view, 1));
  })();
  const { code, dropped, params } = compile(material(vertexNode, { colorNode: place, emissiveNode: view }));
  assert.deepEqual(dropped, []);
  assert.match(compact(code), /object_matrix\(hit\) \* vec4<f32>\( hitAttribute\(hit, 0u\)\.xyz, 1\.0 \)/);
  // Of the camera only its position: the axes are those of the world.
  assert.deepEqual(params(frame(lens)).filter(v => v !== 0), lens.position.toArray());
});

test("the camera draws with the program itself, in the prepass too", () => {
  const m = material(projected(positionLocal), { positionNode: positionLocal.mul(2) }), other = material(projected(positionLocal.mul(3)));
  const pass = new DeformationPass({ limits: {}, features: new Set() } as unknown as GPUDevice, {} as T.WebGPURenderer, undefined!, undefined!);
  Object.assign(pass, { lookup: () => ({ track: false, views: new Map() }) });
  assert.equal(pass.material(mesh, m, m), m);
  Object.assign(pass, { draws: new Map([[mesh, {}]]) });
  assert.equal(pass.prepass(mesh, m)!.position, undefined);

  const normals = new NormalMaterials(), g = new T.PlaneGeometry(), get = (source: T.Material) => normals.get(source, g, false) as T.NodeMaterial;
  normals.begin();
  const drawn = get(m);
  assert.ok(drawn.vertexNode && drawn.positionNode);
  assert.notEqual(get(other), drawn);
  assert.equal(get(m), drawn);
  const { vertexNode } = drawn, { version } = drawn;
  m.vertexNode = projected(positionLocal.mul(4));
  m.positionNode = null;
  assert.equal(get(m), drawn);
  assert.ok(drawn.vertexNode !== vertexNode && drawn.positionNode === null && drawn.version > version);
  normals.dispose();
});

test("back faces are the outline of another mesh or a sky, which only the camera sees", () => {
  const m = material(projected(positionLocal));
  assert.equal(materialIssue(m, true, undefined, true), undefined);
  m.side = T.BackSide;
  assert.equal(materialIssue(m, true, undefined, true), "vertexNode");
  assert.equal(materialIssue(new SkyMesh().material as T.Material, true, undefined, true), "vertexNode");
});

test("blended copies are particles, which are in rays on request", () => {
  const m = material(projected(positionLocal), { transparent: true, depthWrite: false }), g = new T.PlaneGeometry();
  const cloud = new T.InstancedMesh(g, m, 1000);
  assert.equal(blendLayer(new T.Mesh(g, m), m), "normal");
  assert.equal(blendLayer(cloud, m), undefined);
  assert.equal(materialIssue(m, true, undefined, true, blendLayer(cloud, m)), "transparent");
  cloud.userData.threeRTEffect = true;
  assert.equal(blendLayer(cloud, m), "normal");
});
