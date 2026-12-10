import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import {
  PMREMGenerator,
  ThreeRTRenderer,
  ThreeRTSkyAtmosphere,
  ThreeRTVolume,
  attachMaterialFunction,
  type CameraDesc,
  type EnvironmentDesc,
  type LightDesc,
  type MaterialDesc,
  type ObjectDesc,
  type PathEngine,
  type SettingsDesc,
  type TextureDesc,
} from "../src/index.ts";

class RecordingPathEngine implements PathEngine {
  calls: { op: string; args: unknown[] }[] = [];
  geometries = new Map<number, { positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint32Array; groups: Uint32Array | null; colors: Float32Array | null }>();
  textures = new Map<number, { desc: TextureDesc; bytes: number }>();
  materials = new Map<number, MaterialDesc>();
  objects = new Map<number, ObjectDesc>();
  transforms = new Map<number, number[]>();
  matrices = new Map<number, number[]>();
  lights = new Map<number, LightDesc>();
  cameras = new Map<number, CameraDesc>();
  lastEnvironment: EnvironmentDesc | null = null;
  lastSettings: SettingsDesc | null = null;
  renderedFrames = 0;

  clearCalls(): void {
    this.calls.length = 0;
  }

  geometry(
    id: number,
    positions: Float32Array,
    normals: Float32Array,
    uvs: Float32Array,
    indices: Uint32Array,
    groups?: Uint32Array | null,
    colors?: Float32Array | null,
  ): void {
    this.calls.push({ op: "geometry", args: [id, positions.length, indices.length] });
    this.geometries.set(id, {
      positions: new Float32Array(positions),
      normals: new Float32Array(normals),
      uvs: new Float32Array(uvs),
      indices: new Uint32Array(indices),
      groups: groups ? new Uint32Array(groups) : null,
      colors: colors ? new Float32Array(colors) : null,
    });
  }

  texture(id: number, desc: TextureDesc, data: Uint8Array | null): void {
    this.calls.push({ op: "texture", args: [id, desc] });
    this.textures.set(id, { desc, bytes: data?.byteLength ?? 0 });
  }

  shader(name: string, code: string, helpers: string): void {
    this.calls.push({ op: "shader", args: [name, code, helpers] });
  }

  volumeFunction(name: string, code: string, helpers: string): void {
    this.calls.push({ op: "volumeFunction", args: [name, code, helpers] });
  }

  material(id: number, desc: MaterialDesc): void {
    this.calls.push({ op: "material", args: [id, desc] });
    this.materials.set(id, desc);
  }

  object(id: number, desc: ObjectDesc): void {
    this.calls.push({ op: "object", args: [id, desc] });
    this.objects.set(id, desc);
    if (desc.kind === "light") this.lights.set(id, desc.light);
    if (desc.kind === "camera") this.cameras.set(id, desc.camera);
  }

  transform(id: number, trs: Float32Array): void {
    const copy = Array.from(trs);
    this.calls.push({ op: "transform", args: [id, copy] });
    this.transforms.set(id, copy);
  }

  matrix(id: number, elements: Float32Array): void {
    const copy = Array.from(elements);
    this.calls.push({ op: "matrix", args: [id, copy] });
    this.matrices.set(id, copy);
  }

  instances(
    id: number,
    count: number,
    matrices: Float32Array | null,
    colors: Float32Array | null,
    customData: Float32Array | null,
  ): void {
    this.calls.push({
      op: "instances",
      args: [id, count, Boolean(matrices), Boolean(colors), Boolean(customData)],
    });
  }

  visible(id: number, visible: boolean): void {
    this.calls.push({ op: "visible", args: [id, visible] });
  }

  power(id: number, power: number): void {
    this.calls.push({ op: "power", args: [id, power] });
  }

  customData(id: number, v: [number, number, number, number]): void {
    this.calls.push({ op: "customData", args: [id, v] });
  }

  light(id: number, desc: LightDesc): void {
    this.calls.push({ op: "light", args: [id, desc] });
    this.lights.set(id, desc);
  }

  camera(id: number, desc: CameraDesc): void {
    this.calls.push({ op: "camera", args: [id, desc] });
    this.cameras.set(id, desc);
  }

  remove(id: number): void {
    this.calls.push({ op: "remove", args: [id] });
    this.objects.delete(id);
  }

  environment(desc: EnvironmentDesc): void {
    this.calls.push({ op: "environment", args: [desc] });
    this.lastEnvironment = desc;
  }

  settings(desc: SettingsDesc): void {
    this.calls.push({ op: "settings", args: [desc] });
    this.lastSettings = desc;
  }

  renderFrame(_width: number, _height: number, _dt: number): void {
    this.renderedFrames++;
  }

  pick(_u: number, _v: number): string | null {
    const first = [...this.objects.values()].find((o) => o.kind === "mesh");
    if (!first) return null;
    return JSON.stringify({
      target: first.name,
      point: [0, 1, 0],
      ray: { origin: [0, 2, 5], direction: [0, -0.2, -0.98] },
    });
  }
}

test("incremental THREE.Scene sync sends zero updates on stationary second frame", () => {
  const engine = new RecordingPathEngine();
  const renderer = new ThreeRTRenderer({ engine });
  renderer.setSize(800, 600);
  renderer.toneMappingExposure = 1.25;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x102030);

  const camera = new THREE.PerspectiveCamera(45, 800 / 600, 0.1, 100);
  camera.position.set(0, 2, 5);
  camera.lookAt(0, 0, 0);

  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshPhysicalMaterial({
      color: 0xff6633,
      metalness: 0.2,
      roughness: 0.15,
      transmission: 0.8,
      ior: 1.5,
      clearcoat: 0.5,
    }),
  );
  mesh.name = "hero_box";
  scene.add(mesh);

  const sun = new THREE.DirectionalLight(0xffffff, 3.5);
  sun.position.set(3, 6, 4);
  sun.target.position.set(1, 0, -1); // target NOT added to scene — must still aim properly!
  scene.add(sun);

  renderer.render(scene, camera);
  assert.equal(renderer.lastSyncStats.created, 3); // mesh, sun, camera
  assert.equal(engine.renderedFrames, 1);

  // Verify hardware pick resolves back to the authentic THREE.Mesh instance
  const hit = renderer.pick(0.5, 0.5);
  assert.ok(hit);
  assert.equal(hit.object, mesh);

  // Second stationary frame: zero scene-graph mutations sent to engine!
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.equal(engine.calls.length, 0);
  assert.equal(renderer.lastSyncStats.created, 0);
  assert.equal(renderer.lastSyncStats.updated, 0);
  assert.equal(renderer.lastSyncStats.removed, 0);

  // Move only `mesh`: only 1 `transform` call should be emitted
  mesh.position.set(2, 1, -3);
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.equal(engine.calls.length, 1);
  assert.equal(engine.calls[0]!.op, "transform");

  // Remove `mesh`: 1 `remove` call should be emitted
  scene.remove(mesh);
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.equal(engine.calls.filter((c) => c.op === "remove").length, 1);
  assert.equal(renderer.lastSyncStats.removed, 1);
});

test("sheared hierarchy dispatches explicit 4x4 engine.matrix without decomposition error", () => {
  const engine = new RecordingPathEngine();
  const renderer = new ThreeRTRenderer({ engine });

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50);

  const parent = new THREE.Group();
  parent.scale.set(3, 1, 0.5);
  const child = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  child.rotation.z = Math.PI / 4;
  // Combine non-uniform scale and rotation directly into a manual local matrix with shear:
  child.matrixAutoUpdate = false;
  child.matrix.set(
    1, 0.65, 0, 2,
    0, 1, 0, 1,
    0, 0, 1, 0,
    0, 0, 0, 1,
  );
  parent.add(child);
  scene.add(parent);

  renderer.render(scene, camera);
  const matrixCalls = engine.calls.filter((c) => c.op === "matrix");
  assert.equal(matrixCalls.length, 1);
});

test("SkinnedMesh and morph targets deform vertices and update in place", () => {
  const engine = new RecordingPathEngine();
  const renderer = new ThreeRTRenderer({ engine });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);

  const geo = new THREE.BoxGeometry(1, 2, 1, 1, 4, 1);
  const pos = geo.getAttribute("position");
  const skinIndices: number[] = [];
  const skinWeights: number[] = [];
  const morphTarget = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    const w1 = Math.max(0, Math.min(1, (y + 1) / 2));
    skinIndices.push(0, 1, 0, 0);
    skinWeights.push(1 - w1, w1, 0, 0);
    morphTarget[i * 3] = pos.getX(i) + 0.5;
    morphTarget[i * 3 + 1] = y;
    morphTarget[i * 3 + 2] = pos.getZ(i);
  }
  geo.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(skinIndices, 4));
  geo.setAttribute("skinWeight", new THREE.Float32BufferAttribute(skinWeights, 4));
  geo.morphAttributes.position = [new THREE.Float32BufferAttribute(morphTarget, 3)];

  const rootBone = new THREE.Bone();
  const tipBone = new THREE.Bone();
  tipBone.position.y = 1;
  rootBone.add(tipBone);

  const skinned = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial({ color: 0xdddddd }));
  skinned.add(rootBone);
  skinned.bind(new THREE.Skeleton([rootBone, tipBone]));
  skinned.morphTargetInfluences = [0];
  scene.add(skinned);

  renderer.render(scene, camera);
  const meshEntry = [...engine.objects.values()].find((o) => o.kind === "mesh");
  assert.ok(meshEntry && meshEntry.kind === "mesh");
  assert.equal(meshEntry.dynamicGeometry, true);
  const initialPositions = new Float32Array(engine.geometries.get(meshEntry.geometry)!.positions);

  // Rotate tipBone + apply morph influence -> geometry re-uploads in place with deformed vertices!
  tipBone.rotation.z = Math.PI / 3;
  skinned.morphTargetInfluences[0] = 0.5;
  engine.clearCalls();
  renderer.render(scene, camera);

  const geoCalls = engine.calls.filter((c) => c.op === "geometry");
  assert.equal(geoCalls.length, 1);
  const updatedPositions = engine.geometries.get(meshEntry.geometry)!.positions;
  let maxDiff = 0;
  for (let i = 0; i < updatedPositions.length; i++) {
    maxDiff = Math.max(maxDiff, Math.abs(updatedPositions[i]! - initialPositions[i]!));
  }
  assert.ok(maxDiff > 0.25, `expected deformed vertices to move significantly, got maxDiff=${maxDiff}`);

  // Holding the same pose on the next frame sends zero geometry re-uploads
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.equal(engine.calls.length, 0);
});

test("InstancedMesh, Points, LineSegments, HDRI PMREMGenerator, and ThreeRT addons sync cleanly", () => {
  const engine = new RecordingPathEngine();
  const renderer = new ThreeRTRenderer({ engine });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);

  // OrbitControls attaches cleanly to `renderer.domElement`
  const controls = new OrbitControls(camera, renderer.domElement as HTMLElement);
  camera.position.set(0, 2, 6);
  controls.update();

  // PMREMGenerator + RoomEnvironment -> produces FloatType HDRI Sky::Hdri
  const pmrem = new PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04, 0.1, 100, { size: 32 }).texture;
  scene.environmentIntensity = 1.2;

  // InstancedMesh
  const inst = new THREE.InstancedMesh(new THREE.SphereGeometry(0.2, 8, 6), new THREE.MeshStandardMaterial(), 4);
  const m4 = new THREE.Matrix4();
  for (let i = 0; i < 4; i++) {
    inst.setMatrixAt(i, m4.makeTranslation(i, 0, 0));
    inst.setColorAt(i, new THREE.Color(i / 4, 0.5, 1));
  }
  scene.add(inst);

  // Points & GridHelper (LineSegments with vertex colors)
  const ptsGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 1, 0), new THREE.Vector3(1, 2, 0)]);
  scene.add(new THREE.Points(ptsGeo, new THREE.PointsMaterial({ color: 0xffcc00, size: 0.2 })));
  scene.add(new THREE.GridHelper(4, 4));

  // Volume & MaterialFunction addons
  const customMat = attachMaterialFunction(new THREE.MeshStandardMaterial({ color: 0xffffff }), {
    name: "procedural_stripes",
    code: "o.base *= 0.5 + 0.5 * sin(i.wp.x * m.mp[0].x);",
    params: [8.0],
  });
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), customMat));
  scene.add(new ThreeRTVolume({ shape: "box", majorant: 0.5, homogeneous: true }));

  renderer.render(scene, camera);

  assert.ok(engine.lastEnvironment);
  assert.equal(engine.lastEnvironment.sky.type, "hdri");
  const hdriTex = engine.textures.get(engine.lastEnvironment.sky.texture);
  assert.ok(hdriTex);
  assert.equal(hdriTex.desc.format, "rgba32f");
  assert.equal(hdriTex.desc.flipY, false); // RoomEnvironment DataTexture sets `flipY = true` -> top-down rows

  assert.ok(engine.calls.some((c) => c.op === "instances"));
  assert.ok(engine.calls.some((c) => c.op === "shader"));
  assert.ok(engine.calls.some((c) => c.op === "volumeFunction"));

  // Explicit `ThreeRTSkyAtmosphere` overrides studio HDRI when added
  const sun = new THREE.DirectionalLight(0xffffff, 80000);
  sun.position.set(10, 20, 10);
  scene.add(sun);
  scene.add(new ThreeRTSkyAtmosphere({ sun, dynamic: true, aerial: 1.0 }));
  renderer.render(scene, camera);
  assert.equal(engine.lastEnvironment?.sky.type, "atmosphere");

  controls.dispose();
  renderer.dispose();
});
