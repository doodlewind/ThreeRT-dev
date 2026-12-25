import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { Wireframe } from "three/examples/jsm/lines/Wireframe.js";
import { WireframeGeometry2 } from "three/examples/jsm/lines/WireframeGeometry2.js";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import {
  PMREMGenerator,
  PathTracedRenderer,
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
  /** A particles object's data as it was last given: the rows a particle has and all of them. */
  particleRows = new Map<number, { rows: number; data: number[] }>();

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

  particleFunction(name: string, code: string, helpers: string): void {
    this.calls.push({ op: "particleFunction", args: [name, code, helpers] });
  }

  particleData(id: number, rows: number, data: Float32Array): void {
    this.calls.push({ op: "particleData", args: [id, rows, data.length] });
    this.particleRows.set(id, { rows, data: Array.from(data) });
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
  const renderer = new PathTracedRenderer({ engine });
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

test("a lamp keeps the falloff of three.js, and a light without a size gets that of a bulb or the sun", () => {
  const engine = new RecordingPathEngine();
  const renderer = new PathTracedRenderer({ engine });
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50);
  const point = new THREE.PointLight(0xffffff, 3, Infinity, 1), spot = new THREE.SpotLight(0xffffff, 5, 8, 0.4, 0.25, 0);
  const sun = new THREE.DirectionalLight();
  scene.add(point, spot, sun);
  renderer.render(scene, camera);
  const sent = () => Object.fromEntries([...engine.lights.values()].map(l => [l.type, l as unknown as Record<string, unknown>]));
  const { point: a, spot: b, directional: c } = sent();
  assert.deepEqual([a!.decay, a!.range, a!.radius], [1, 0, 0.025]);
  assert.deepEqual([b!.decay, b!.range, b!.radius, b!.angle, b!.penumbra], [0, 8, 0.025, 0.4, 0.25]);
  assert.equal(c!.angularDiameter, 0.5357);
  point.decay = 2;
  point.userData.radius = 0;
  spot.userData.radius = -1;
  sun.userData.angularDiameter = 4;
  renderer.render(scene, camera);
  const next = sent();
  assert.deepEqual([next.point!.decay, next.point!.radius, next.spot!.radius, next.directional!.angularDiameter], [2, 0, 0.025, 4]);
});

test("sheared hierarchy dispatches explicit 4x4 engine.matrix without decomposition error", () => {
  const engine = new RecordingPathEngine();
  const renderer = new PathTracedRenderer({ engine });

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
  const renderer = new PathTracedRenderer({ engine });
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
  const renderer = new PathTracedRenderer({ engine });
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

test("the sprites of a material are one particle system, a row each that the sprite keeps", () => {
  const engine = new RecordingPathEngine();
  const renderer = new PathTracedRenderer({ engine });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
  camera.position.set(0, 0, 5);
  const material = new THREE.SpriteMaterial({ color: 0x3366ff, rotation: 0.25 });
  const group = new THREE.Group();
  group.position.set(1, 2, 3);
  group.scale.setScalar(2);
  scene.add(group);
  const a = new THREE.Sprite(material);
  a.position.set(0.5, 0, 0);
  a.scale.set(0.5, 0.25, 1);
  a.center.set(0.5, 0);
  group.add(a);
  const b = new THREE.Sprite(material);
  b.position.set(-1, 0, 0);
  scene.add(b);
  renderer.render(scene, camera);

  const systems = () => [...engine.objects].filter(([, o]) => o.kind === "particles");
  assert.equal(systems().length, 1, "two sprites of one material: one system");
  const [id, system] = systems()[0]!;
  assert.ok(system.kind === "particles" && system.count === 16 && system.castShadow === false);
  assert.deepEqual(system.kind === "particles" && system.emitter, { id: "three_sprite", params: [0] });
  const sent = engine.calls.filter((c) => c.op === "particleFunction");
  assert.ok(sent.length === 1 && sent[0]!.args[0] === "three_sprite" && String(sent[0]!.args[1]).startsWith("fn pf_three_sprite(i: PIn, p: array<vec4<f32>, 8>) -> POut {"));
  // A sprite's material shows its colour, lit by nothing, and is blended as three.js's is by default.
  const m = engine.materials.get(system.kind === "particles" ? system.material : -1)!;
  assert.ok(m.unlit === true && m.transparent === true, JSON.stringify(m));
  // Its rows: the world position and the material's rotation, the world scale and where the sprite is held.
  const rows = () => engine.particleRows.get(id)!;
  const row = (k: number) => rows().data.slice(k * 8, k * 8 + 8).map((v) => Math.round(v * 1e5) / 1e5);
  assert.ok(rows().rows === 2 && rows().data.length === 16 * 8);
  assert.deepEqual(row(0), [2, 2, 3, 0.25, 1, 0.5, 0.5, 0]);
  assert.deepEqual(row(1), [-1, 0, 0, 0.25, 1, 1, 0.5, 0.5]);
  assert.deepEqual(row(2), [0, 0, 0, 0, 0, 0, 0, 0], "a row no sprite has");

  // A frame in which nothing changed sends nothing; a sprite that moved sends its system's rows, in place.
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.equal(engine.calls.length, 0);
  b.position.x = -2;
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.deepEqual(engine.calls.filter((c) => c.op !== "transform").map((c) => c.op), ["particleData"]);
  assert.deepEqual(row(1), [-2, 0, 0, 0.25, 1, 1, 0.5, 0.5]);

  // A sprite that goes gives its row back, and the others keep theirs; one that comes takes a free row.
  group.remove(a);
  renderer.render(scene, camera);
  assert.deepEqual([row(0), row(1)], [[0, 0, 0, 0, 0, 0, 0, 0], [-2, 0, 0, 0.25, 1, 1, 0.5, 0.5]]);
  const c = new THREE.Sprite(material);
  c.position.set(0, 4, 0);
  scene.add(c);
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.deepEqual([row(0), row(1)], [[0, 4, 0, 0.25, 1, 1, 0.5, 0.5], [-2, 0, 0, 0.25, 1, 1, 0.5, 0.5]]);
  assert.ok(!engine.calls.some((c) => c.op === "object" && (c.args[1] as ObjectDesc).kind === "particles"), "no system made again");

  // None drawn: the system is hidden (it runs nothing), and shown again with the next sprite.
  b.visible = false;
  c.visible = false;
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.ok(engine.calls.some((x) => x.op === "visible" && x.args[0] === id && x.args[1] === false));
  b.visible = true;
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.ok(engine.calls.some((x) => x.op === "visible" && x.args[0] === id && x.args[1] === true));
  // (A sprite that was not drawn has a row again, whichever is free.)
  const held = () => Array.from({ length: rows().data.length / 8 }, (_, k) => k).filter((k) => row(k)[4] !== 0);
  assert.ok(held().length === 1 && String(row(held()[0]!)) === "-2,0,0,0.25,1,1,0.5,0.5", String(held()));
  const kept = held()[0]!;

  // More sprites than the system has room for: it is made again with twice the room, the rows as they were.
  for (let k = 0; k < 16; k++) scene.add(new THREE.Sprite(material));
  engine.clearCalls();
  renderer.render(scene, camera);
  const again = engine.calls.filter((x) => x.op === "object" && (x.args[1] as ObjectDesc).kind === "particles");
  assert.ok(again.length === 1 && again[0]!.args[0] === id && (again[0]!.args[1] as { count: number }).count === 32);
  assert.ok(rows().data.length === 32 * 8 && engine.calls.filter((x) => x.op === "particleFunction").length === 0);
  assert.ok(held().length === 17 && String(row(kept)) === "-2,0,0,0.25,1,1,0.5,0.5", "the sprite that was there keeps its row");

  // A size on screen (`sizeAttenuation: false`) is another system's: the function is told by its parameter.
  const fixed = new THREE.Sprite(new THREE.SpriteMaterial({ sizeAttenuation: false }));
  scene.add(fixed);
  renderer.render(scene, camera);
  const second = systems().find(([k]) => k !== id)!;
  assert.deepEqual(second[1].kind === "particles" && second[1].emitter.params, [1]);
  assert.equal(systems().length, 2);

  // Another scene: the systems go with the first.
  engine.clearCalls();
  renderer.render(new THREE.Scene(), camera);
  assert.equal(systems().length, 0);
  renderer.dispose();
});

test("a THREE.Points is one particle system: a quad a point of three.js's size, where the points are and which are drawn in place", () => {
  const engine = new RecordingPathEngine();
  const renderer = new PathTracedRenderer({ engine });
  renderer.setSize(800, 400, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 2, 0.1, 100);
  camera.position.set(0, 0, 5);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3]), 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0.5, 0.5, 0.5]), 3));
  const material = new THREE.PointsMaterial({ color: 0x808080, size: 12, sizeAttenuation: false, vertexColors: true });
  const cloud = new THREE.Points(geometry, material);
  cloud.position.set(0, 1, 0);
  scene.add(cloud);
  renderer.render(scene, camera);

  const systems = () => [...engine.objects].filter(([, o]) => o.kind === "particles") as [number, Extract<ObjectDesc, { kind: "particles" }>][];
  assert.equal(systems().length, 1);
  const [id, system] = systems()[0]!;
  assert.ok(system.count === 4 && system.castShadow === false && system.emitter.id === "three_points");
  assert.equal(engine.calls.filter((c) => c.op === "geometry").length, 0, "no mesh is made of the points");
  // The function's parameters: the size in pixels and whether it is attenuated, half the renderer's size in
  // three.js's logical units, the camera's projection (a perspective), and the points drawn.
  const e = camera.projectionMatrix.elements;
  assert.deepEqual(system.emitter.params.slice(0, 10), [12, 0, 400, 200, e[0], e[5], 1, 0, 0, 4]);
  const sent = engine.calls.filter((c) => c.op === "particleFunction");
  assert.ok(sent.length === 1 && sent[0]!.args[0] === "three_points");
  const code = String(sent[0]!.args[1]).replace(/\s+/g, " ");
  assert.ok(code.startsWith("fn pf_three_points(i: PIn, p: array<vec4<f32>, 8>) -> POut {"));
  assert.match(code, /let q_at = \(i\.matrix \* vec4<f32>\(pdata\(i, 0u\)\.xyz, 1\.0\)\)\.xyz;/);
  assert.match(code, /o\.visible = q_number >= p\[2\]\.x && q_number < p\[2\]\.y && p\[0\]\.x > 0\.0;/);
  assert.match(code, /var q_size: vec2<f32> = vec2<f32>\(p\[0\]\.x\) \* select\(1\.0, mix\(1\.0, p\[0\]\.zw\.y, p\[1\]\.z\), p\[0\]\.y > 0\.5\) \/ \(p\[0\]\.zw \* p\[1\]\.xy\); if \(!\(p\[0\]\.y > 0\.5\) && p\[1\]\.z > 0\.5\) \{ q_size \*= dot\(q_at - i\.cam, i\.fwd\); \}/);
  assert.match(code, /if \(i\.rows > 1u\) \{ o\.custom = pdata\(i, 1u\); \}/);
  // The material shows its colour, lit by nothing, times each point's own: a function that reads what the points
  // function carries (the engine's vertex colours are a mesh's).
  const m = engine.materials.get(system.material)!;
  assert.ok(m.unlit === true && m.vertexColors === undefined && m.shader?.id === "three_point_colors", JSON.stringify(m));
  const shaders = engine.calls.filter((c) => c.op === "shader");
  assert.ok(shaders.length === 1 && shaders[0]!.args[0] === "three_point_colors" && /o\.emissive = base\.emissive \* i\.custom\.rgb;/.test(String(shaders[0]!.args[1])));
  // Its rows: where a point is in the object's space, and its colour.
  const rows = () => engine.particleRows.get(id)!;
  assert.equal(rows().rows, 2);
  assert.deepEqual(rows().data, [0, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 1, 0, 2, 0, 0, 0, 0, 1, 1, 0, 0, 3, 0, 0.5, 0.5, 0.5, 1]);

  // Nothing changed: nothing sent. A point moved: the rows alone.
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.equal(engine.calls.length, 0);
  (geometry.getAttribute("position") as THREE.BufferAttribute).setXYZ(1, 4, 5, 6).needsUpdate = true;
  renderer.render(scene, camera);
  assert.deepEqual(engine.calls.map((c) => c.op), ["particleData"]);
  assert.deepEqual(rows().data.slice(8, 12), [4, 5, 6, 0]);
  // Fewer drawn, another size, another size of the renderer: the object again with its parameters alone, which
  // the engine takes in place.
  engine.clearCalls();
  geometry.setDrawRange(1, 2);
  material.size = 3;
  material.sizeAttenuation = true;
  renderer.setSize(640, 360, false);
  renderer.render(scene, camera);
  const again = engine.calls.filter((c) => c.op === "object");
  assert.ok(again.length === 1 && again[0]!.args[0] === id);
  assert.deepEqual((again[0]!.args[1] as typeof system).emitter.params.slice(0, 4), [3, 1, 320, 180]);
  assert.deepEqual((again[0]!.args[1] as typeof system).emitter.params.slice(8, 10), [1, 3]);
  assert.equal((again[0]!.args[1] as typeof system).count, 4);
  assert.deepEqual(engine.calls.filter((c) => ["particleData", "particleFunction", "remove", "material"].includes(c.op)), []);

  // Without `vertexColors` a point has its place alone, and the material no function. Through an index the points
  // are its entries, in its order; a cloud that casts a shadow says so.
  const indexed = new THREE.BufferGeometry();
  indexed.setAttribute("position", geometry.getAttribute("position"));
  indexed.setAttribute("color", geometry.getAttribute("color"));
  indexed.setIndex([3, 0]);
  const plain = new THREE.Points(indexed, new THREE.PointsMaterial({ size: 0.5 }));
  plain.castShadow = true;
  scene.add(plain);
  engine.clearCalls();
  renderer.render(scene, camera);
  const second = systems().find(([k]) => k !== id)!;
  assert.ok(second[1].count === 2 && second[1].castShadow === true && second[1].emitter.id === "three_points");
  assert.deepEqual(second[1].emitter.params.slice(0, 2), [0.5, 1]);
  assert.equal(engine.materials.get(second[1].material)!.shader, undefined);
  assert.deepEqual(engine.particleRows.get(second[0]), { rows: 1, data: [0, 0, 3, 0, 0, 0, 0, 0] });
  assert.equal(engine.calls.filter((c) => c.op === "particleFunction").length, 0, "the one function");

  // A material that is not a points material has no size: a pixel, as three.js draws it.
  const bare = new THREE.Points(indexed, new THREE.MeshBasicMaterial() as unknown as THREE.PointsMaterial);
  scene.add(bare);
  renderer.render(scene, camera);
  assert.deepEqual(systems().find(([k]) => k !== id && k !== second[0])![1].emitter.params.slice(0, 2), [1, 0]);
  scene.remove(bare);
  renderer.render(scene, camera);

  // A cloud of no points is nothing drawn; with points given later it is a system.
  const none = new THREE.Points(new THREE.BufferGeometry(), material);
  scene.add(none);
  renderer.render(scene, camera);
  assert.equal(systems().length, 2);
  none.geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([7, 8, 9]), 3));
  renderer.render(scene, camera);
  assert.equal(systems().length, 3);
  renderer.dispose();
});

test("a fat line whose width is in pixels is one particle system: a quad a segment that the view places, cut to the segment where it is shaded", () => {
  const engine = new RecordingPathEngine();
  const renderer = new PathTracedRenderer({ engine });
  renderer.setSize(800, 400, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 2, 0.1, 100);
  camera.position.set(0, 0, 5);
  const geometry = new LineSegmentsGeometry();
  geometry.setPositions([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 2, 0]);
  geometry.setColors([1, 0, 0, 0, 1, 0, 0, 0, 1, 0.5, 0.5, 0.5]);
  const material = new LineMaterial({ color: 0x808080, linewidth: 6, vertexColors: true });
  const line = new LineSegments2(geometry, material);
  scene.add(line);
  renderer.render(scene, camera);

  type System = Extract<ObjectDesc, { kind: "particles" }>;
  const systems = () => [...engine.objects].filter(([, o]) => o.kind === "particles") as [number, System][];
  assert.equal(systems().length, 1);
  const [id, system] = systems()[0]!;
  assert.ok(system.count === 2 && system.castShadow === false && system.emitter.id === "three_lines");
  assert.equal(engine.calls.filter((c) => c.op === "geometry").length, 0, "no mesh is made of the segments");
  // The function's parameters: the width in pixels, not dashed, the segments drawn, the camera's near plane; half the
  // renderer's size in three.js's logical units, and a width that is not the world's; the camera's projection.
  const e = camera.projectionMatrix.elements;
  assert.deepEqual(system.emitter.params.slice(0, 11), [6, 0, 2, 0.1, 400, 200, 0, 0, e[0], e[5], 1]);
  const sent = engine.calls.filter((c) => c.op === "particleFunction");
  assert.ok(sent.length === 1 && sent[0]!.args[0] === "three_lines");
  const code = String(sent[0]!.args[1]).replace(/\s+/g, " ");
  assert.ok(code.startsWith("fn pf_three_lines(i: PIn, p: array<vec4<f32>, 8>) -> POut {"));
  assert.match(code, /var q_s = \(i\.matrix \* vec4<f32>\(pdata\(i, 0u\)\.xyz, 1\.0\)\)\.xyz; var q_e = \(i\.matrix \* vec4<f32>\(pdata\(i, 1u\)\.xyz, 1\.0\)\)\.xyz;/);
  assert.match(code, /var q_shown = f32\(i\.index\) >= p\[1\]\.w && f32\(i\.index\) < p\[1\]\.w \+ p\[0\]\.z && p\[0\]\.x > 0\.0;/);
  assert.match(code, /o\.custom = vec4<f32>\(q_w\.x \/ q_wide, q_w\.y \/ q_wide, q_len \/ max\(q_half, 1e-9\), q_kept\);/);
  // The material: its colour, lit by nothing, cut where its function says the segment is not (a material that does
  // not blend is tested against the function's opacity), which shows each end's colour along it.
  const m = engine.materials.get(system.material)!;
  assert.ok(m.unlit === true && m.alphaTest === 0.5 && m.transparent !== true && m.vertexColors === undefined && m.shader?.id === "three_line_shape", JSON.stringify(m));
  assert.deepEqual(m.shader!.params.slice(0, 7), [0, 1, 1, 1, 1, 0, 0]);
  const shaders = engine.calls.filter((c) => c.op === "shader");
  assert.ok(shaders.length === 1 && shaders[0]!.args[0] === "three_line_shape");
  const shape = String(shaders[0]!.args[1]).replace(/\s+/g, " ");
  assert.match(shape, /let q_c0 = particle_row\(i, 2u\)\.rgb; let q_c1 = particle_row\(i, 3u\)\.rgb;/);
  assert.match(shape, /o\.opacity = select\(0\.0, select\(1\.0, base\.opacity, m\.mp\[1\]\.z > 0\.5\), q_in\);/);
  // Its rows: a segment's start and end in the object's space (with no distances along the line: 0), and the colour
  // of each.
  const rows = (of = id) => engine.particleRows.get(of)!;
  assert.equal(rows().rows, 4);
  assert.deepEqual(rows().data, [0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 0.5, 0.5, 0.5, 0]);

  // Nothing changed: nothing sent. An end moved: the rows alone.
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.equal(engine.calls.length, 0);
  const starts = geometry.getAttribute("instanceStart") as THREE.InterleavedBufferAttribute;
  starts.setXYZ(1, 4, 5, 6);
  starts.data.needsUpdate = true;
  renderer.render(scene, camera);
  assert.deepEqual(engine.calls.map((c) => c.op), ["particleData"]);
  assert.deepEqual(rows().data.slice(16, 20), [4, 5, 6, 0]);
  // Fewer drawn, another width, another size of the renderer: the object again with its parameters alone, which
  // the engine takes in place. The particles are as many as the geometry has segments.
  engine.clearCalls();
  geometry.instanceCount = 1;
  material.linewidth = 3;
  renderer.setSize(640, 360, false);
  renderer.render(scene, camera);
  const again = engine.calls.filter((c) => c.op === "object");
  assert.ok(again.length === 1 && again[0]!.args[0] === id);
  assert.deepEqual((again[0]!.args[1] as System).emitter.params.slice(0, 6), [3, 0, 1, 0.1, 320, 180]);
  assert.equal((again[0]!.args[1] as System).count, 2);
  assert.deepEqual(engine.calls.filter((c) => ["particleData", "particleFunction", "shader", "remove", "material"].includes(c.op)), []);
  // Dashes, and dashes that move: the material's parameters (and the function is told there are no caps).
  engine.clearCalls();
  material.dashed = true;
  material.dashSize = 0.3;
  material.gapSize = 0.1;
  material.dashScale = 2;
  material.dashOffset = 0.25;
  renderer.render(scene, camera);
  assert.deepEqual(engine.materials.get(system.material)!.shader!.params.slice(0, 7), [1, 1, 0.3, 0.1, 2, 0.25, 0]);
  assert.equal((engine.objects.get(id) as System).emitter.params[1], 1);
  engine.clearCalls();
  material.dashOffset = 0.5;
  renderer.render(scene, camera);
  assert.deepEqual(engine.calls.map((c) => c.op), ["material"]);
  assert.equal(engine.materials.get(system.material)!.shader!.params[5], 0.5);
  // One that blends: its opacity where the segment is, nothing tested.
  material.transparent = true;
  material.opacity = 0.5;
  renderer.render(scene, camera);
  const blended = engine.materials.get((engine.objects.get(id) as System).material)!;
  assert.ok(blended.transparent === true && blended.opacity === 0.5 && blended.alphaTest === undefined && blended.shader!.params[6] === 1, JSON.stringify(blended));

  // A line of several segments with its distances along it, without colours: two rows a segment, the distance of
  // each end with its place; the same function places them.
  const strip = new LineGeometry();
  strip.setPositions([0, 0, 0, 3, 0, 0, 3, 4, 0]);
  const dashes = new Line2(strip, new LineMaterial({ linewidth: 2, dashed: true, dashSize: 0.5, gapSize: 0.25 }));
  dashes.computeLineDistances();
  dashes.castShadow = true;
  scene.add(dashes);
  engine.clearCalls();
  renderer.render(scene, camera);
  const second = systems().find(([k]) => k !== id)!;
  assert.ok(second[1].count === 2 && second[1].castShadow === true && second[1].emitter.id === "three_lines");
  assert.deepEqual(rows(second[0]), { rows: 2, data: [0, 0, 0, 0, 3, 0, 0, 3, 3, 0, 0, 3, 3, 4, 0, 7] });
  assert.deepEqual(engine.materials.get(second[1].material)!.shader!.params.slice(0, 7), [1, 0, 0.5, 0.25, 1, 0, 0]);
  assert.equal(engine.calls.filter((c) => c.op === "particleFunction" || c.op === "shader").length, 0, "the one function of each");

  // A `Wireframe` is the same kind of mesh: a box's triangles' edges (its twelve and a diagonal of each face).
  const box = new Wireframe(new WireframeGeometry2(new THREE.BoxGeometry(1, 1, 1)), new LineMaterial({ linewidth: 2 }));
  scene.add(box);
  renderer.render(scene, camera);
  assert.deepEqual(systems().filter(([k]) => k !== id && k !== second[0]).map(([, o]) => [o.emitter.id, o.count]), [["three_lines", 18]]);
  scene.remove(box);
  renderer.render(scene, camera);

  // A geometry of no segments is nothing drawn; with segments given later it is a system.
  const none = new LineSegments2(new LineSegmentsGeometry(), material);
  scene.add(none);
  renderer.render(scene, camera);
  assert.equal(systems().length, 2);
  none.geometry.setPositions([0, 0, 0, 0, 0, 1]);
  renderer.render(scene, camera);
  assert.equal(systems().length, 3);
  renderer.dispose();
});

test("a THREE.Line, a LineSegments and a LineLoop are particle systems of the lines' function: a quad a segment between its vertices, one pixel of the picture wide", () => {
  const engine = new RecordingPathEngine();
  const renderer = new PathTracedRenderer({ engine });
  renderer.setPixelRatio(2);
  renderer.setSize(800, 400, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 2, 0.1, 100);
  camera.position.set(0, 0, 5);
  type System = Extract<ObjectDesc, { kind: "particles" }>;
  const systems = () => [...engine.objects].filter(([, o]) => o.kind === "particles") as [number, System][];
  const rows = (of: number) => engine.particleRows.get(of)!;
  const positions = (...p: number[]) => new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(p, 3));

  // A `THREE.Line`: each vertex to the next.
  const geometry = positions(0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0);
  const material = new THREE.LineBasicMaterial({ color: 0xff0000, linewidth: 5 });
  const line = new THREE.Line(geometry, material);
  scene.add(line);
  renderer.render(scene, camera);
  assert.equal(systems().length, 1);
  const [id, system] = systems()[0]!;
  assert.ok(system.count === 3 && system.castShadow === false && system.emitter.id === "three_lines");
  assert.equal(engine.calls.filter((c) => c.op === "geometry").length, 0, "no mesh is made of the segments");
  // The function's parameters: a pixel of the picture in logical ones (the pixel ratio is 2; the material's
  // `linewidth` is not read, as three.js does not), not dashed, the segments drawn, the near plane; half the
  // renderer's size, not the world's units, the first segment drawn; the camera's projection.
  const e = camera.projectionMatrix.elements;
  assert.deepEqual(system.emitter.params.slice(0, 11), [0.5, 0, 3, 0.1, 400, 200, 0, 0, e[0], e[5], 1]);
  // The material: its colour, lit by nothing, cut to the segment by the lines' function; no colours, no dashes (a
  // `LineDashedMaterial`'s defaults for their sizes).
  const m = engine.materials.get(system.material)!;
  assert.ok(m.unlit === true && m.alphaTest === 0.5 && m.transparent !== true && m.shader?.id === "three_line_shape", JSON.stringify(m));
  assert.deepEqual(m.color, [1, 0, 0]);
  assert.deepEqual(m.shader!.params.slice(0, 7), [0, 0, 3, 1, 1, 0, 0]);
  assert.deepEqual(rows(id), { rows: 2, data: [0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 0, 1, 0, 0] });

  // Nothing changed: nothing sent. A vertex moved: the rows alone (both segments it is an end of).
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.equal(engine.calls.length, 0);
  const position = geometry.getAttribute("position") as THREE.BufferAttribute;
  position.setXYZ(1, 2, 0, 0);
  position.needsUpdate = true;
  renderer.render(scene, camera);
  assert.deepEqual(engine.calls.map((c) => c.op), ["particleData"]);
  assert.deepEqual(rows(id).data.slice(4, 12), [2, 0, 0, 0, 2, 0, 0, 0]);
  // A range of it drawn (vertices 1 to 3: the second and the third segment), and another pixel ratio: the
  // function's parameters, in place.
  engine.clearCalls();
  geometry.setDrawRange(1, 3);
  renderer.setPixelRatio(1);
  renderer.render(scene, camera);
  const again = engine.calls.filter((c) => c.op === "object");
  assert.ok(again.length === 1 && again[0]!.args[0] === id);
  assert.deepEqual((again[0]!.args[1] as System).emitter.params.slice(0, 8), [1, 0, 2, 0.1, 400, 200, 0, 1]);
  assert.equal((again[0]!.args[1] as System).count, 3);
  assert.deepEqual(engine.calls.filter((c) => ["particleData", "particleFunction", "shader", "remove", "material"].includes(c.op)), []);
  // One that blends: its opacity where the segment is, nothing tested. One that casts a shadow says so.
  material.transparent = true;
  material.opacity = 0.5;
  line.castShadow = true;
  renderer.render(scene, camera);
  const blended = engine.materials.get((engine.objects.get(id) as System).material)!;
  assert.ok(blended.transparent === true && blended.opacity === 0.5 && blended.alphaTest === undefined && blended.shader!.params[6] === 1, JSON.stringify(blended));
  assert.equal((engine.objects.get(id) as System).castShadow, true);
  scene.remove(line);
  renderer.render(scene, camera);
  assert.equal(systems().length, 0);

  // A `LineSegments`: the entries of its index two by two. A range that starts at an odd entry pairs them from
  // there (three.js draws entries 1 and 2, then 3 and 4): other segments, so the rows again.
  const pairs = positions(0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0);
  pairs.setIndex([0, 1, 2, 3, 0, 2]);
  const segments = new THREE.LineSegments(pairs, new THREE.LineBasicMaterial());
  scene.add(segments);
  renderer.render(scene, camera);
  const [sid, s] = systems()[0]!;
  assert.ok(s.count === 3 && s.emitter.id === "three_lines");
  assert.deepEqual(s.emitter.params.slice(0, 8), [1, 0, 3, 0.1, 400, 200, 0, 0]);
  assert.deepEqual(rows(sid).data, [0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0]);
  pairs.setDrawRange(1, 4);
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.deepEqual(engine.calls.map((c) => c.op).sort(), ["object", "particleData"], "in place: as many particles, of which the last has no second end");
  const odd = engine.objects.get(sid) as System;
  assert.ok(odd.count === 3 && odd.emitter.params[2] === 2 && odd.emitter.params[7] === 0, JSON.stringify(odd));
  assert.deepEqual(rows(sid).data, [1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  // An even range: the pairs as they were, and which of them are drawn.
  pairs.setDrawRange(2, 2);
  renderer.render(scene, camera);
  const even = engine.objects.get(sid) as System;
  assert.ok(even.count === 3 && even.emitter.params[2] === 1 && even.emitter.params[7] === 1, JSON.stringify(even));
  assert.deepEqual(rows(sid).data.slice(8, 16), [2, 0, 0, 0, 3, 0, 0, 0]);
  // The range alone, of the same pairs: parameters alone.
  pairs.setDrawRange(0, 4);
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.deepEqual(engine.calls.map((c) => c.op), ["object"]);
  assert.deepEqual((engine.objects.get(sid) as System).emitter.params.slice(2, 8), [2, 0.1, 400, 200, 0, 0]);
  scene.remove(segments);
  renderer.render(scene, camera);

  // A `LineLoop`: each to the next, and the last to the first. Of a range of it, that range's last to its first.
  const ring = positions(0, 0, 0, 1, 0, 0, 1, 1, 0);
  const loop = new THREE.LineLoop(ring, new THREE.LineBasicMaterial());
  scene.add(loop);
  renderer.render(scene, camera);
  const [lid, l] = systems()[0]!;
  assert.ok(l.count === 3 && l.emitter.params[2] === 3 && l.emitter.params[7] === 0);
  assert.deepEqual(rows(lid).data, [0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0]);
  ring.setDrawRange(1, 2);
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.deepEqual(engine.calls.map((c) => c.op).sort(), ["object", "particleData"]);
  assert.ok((engine.objects.get(lid) as System).count === 3 && (engine.objects.get(lid) as System).emitter.params[2] === 2);
  assert.deepEqual(rows(lid).data.slice(0, 16), [1, 0, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0]);
  scene.remove(loop);
  renderer.render(scene, camera);

  // A `LineDashedMaterial` with the geometry's colours: dashes by the vertices' `lineDistance` (the material's
  // `scale`, `dashSize`, `gapSize`), each end's colour along the segment; four rows a segment.
  const path = positions(0, 0, 0, 3, 0, 0, 3, 4, 0);
  path.setAttribute("color", new THREE.Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1], 3));
  const dashed = new THREE.Line(path, new THREE.LineDashedMaterial({ vertexColors: true, scale: 2, dashSize: 0.5, gapSize: 0.25 }));
  dashed.computeLineDistances();
  scene.add(dashed);
  renderer.render(scene, camera);
  const [did, d] = systems()[0]!;
  assert.ok(d.count === 2 && d.emitter.params[1] === 1, "dashed: the function is told there are no caps");
  const dm = engine.materials.get(d.material)!;
  assert.ok(dm.unlit === true && dm.alphaTest === 0.5 && dm.vertexColors === undefined, JSON.stringify(dm));
  assert.deepEqual(dm.shader!.params.slice(0, 7), [1, 1, 0.5, 0.25, 2, 0, 0]);
  assert.deepEqual(rows(did), { rows: 4, data: [0, 0, 0, 0, 3, 0, 0, 3, 1, 0, 0, 0, 0, 1, 0, 0, 3, 0, 0, 3, 3, 4, 0, 7, 0, 1, 0, 0, 0, 0, 1, 0] });
  scene.remove(dashed);
  renderer.render(scene, camera);

  // three.js's helpers are such lines: a grid of four divisions is ten segments with a colour at each end.
  const grid = new THREE.GridHelper(4, 4);
  scene.add(grid);
  renderer.render(scene, camera);
  const [gid, g] = systems()[0]!;
  assert.ok(g.count === 10 && g.emitter.params[2] === 10 && rows(gid).rows === 4);
  assert.equal(engine.materials.get(g.material)!.shader!.params[1], 1);
  scene.remove(grid);

  // A geometry of no vertices, and one of a single vertex, are nothing drawn; with vertices given later, a system.
  const none = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial());
  const one = new THREE.Line(positions(0, 0, 0), new THREE.LineBasicMaterial());
  scene.add(none, one);
  renderer.render(scene, camera);
  assert.equal(systems().length, 0);
  none.geometry = positions(0, 0, 0, 0, 0, 1);
  renderer.render(scene, camera);
  assert.deepEqual(systems().map(([, o]) => o.count), [1]);
  assert.equal(engine.calls.filter((c) => c.op === "geometry").length, 0);
  renderer.dispose();
});

test("a fat line whose width is in the world's units is round tubes that stand; a dashed one is bands the view places", () => {
  const engine = new RecordingPathEngine();
  const renderer = new PathTracedRenderer({ engine });
  renderer.setSize(800, 400, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 2, 0.1, 100);
  camera.position.set(0, 0, 5);
  const geometry = new LineSegmentsGeometry();
  geometry.setPositions([0, 0, 0, 0, 2, 0, 1, 0, 0, 1, 2, 0]);
  geometry.setColors([1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1, 0]);
  const material = new LineMaterial({ color: 0xffffff, linewidth: 0.5, worldUnits: true, vertexColors: true });
  const line = new LineSegments2(geometry, material);
  // (Twice as wide as it is in its own space: the tubes are round in the world, and as wide as the material says.)
  line.scale.set(2, 1, 1);
  scene.add(line);
  renderer.render(scene, camera);

  const meshes = () => [...engine.objects].filter(([, o]) => o.kind === "mesh") as [number, Extract<ObjectDesc, { kind: "mesh" }>][];
  assert.equal([...engine.objects.values()].filter((o) => o.kind === "particles").length, 0);
  assert.equal(meshes().length, 1);
  const [id, mesh] = meshes()[0]!;
  const tubes = () => engine.geometries.get(mesh.geometry)!;
  // A segment: 12 sides around; its two ends' rings, and a cap past each of two rings and a point.
  const [sides, rings] = [12, 8];
  assert.equal(tubes().positions.length, 2 * rings * sides * 3);
  assert.equal(tubes().indices.length, 2 * (2 * sides + 2 * (2 * 2 * sides + sides)) * 3);
  // In the world (x twice the object's): no vertex further from its segment than half the width at a corner of the
  // 12 sides, the rings of the ends there, and the caps' points half a width past the ends.
  const corner = 0.25 * (Math.PI / (sides * Math.sin(Math.PI / sides)));
  const p = tubes().positions;
  let [far, low, high] = [0, Infinity, -Infinity];
  for (let k = 0; k < rings * sides; k++) {
    const [x, y, z] = [p[k * 3]! * 2, p[k * 3 + 1]!, p[k * 3 + 2]!];
    const along = Math.min(2, Math.max(0, y));
    far = Math.max(far, Math.hypot(x, y - along, z));
    [low, high] = [Math.min(low, y), Math.max(high, y)];
  }
  assert.ok(Math.abs(far - corner) < 1e-6 && Math.abs(low + corner) < 1e-6 && Math.abs(high - 2 - corner) < 1e-6, `${far} ${low} ${high} (${corner})`);
  assert.ok(corner > 0.25 && corner < 0.25 * 1.02, "as wide as the round one on average");
  // Each end's colour on its half of the rings (a segment's first four are its start's cap and ring).
  const c = tubes().colors!;
  assert.deepEqual([...c.slice(0, 3), ...c.slice((4 * sides - 1) * 3, 4 * sides * 3), ...c.slice(4 * sides * 3, 4 * sides * 3 + 3)], [1, 0, 0, 1, 0, 0, 0, 0, 1]);
  const m = engine.materials.get(mesh.material)!;
  assert.ok(m.unlit === true && m.vertexColors === true && m.shader === undefined && m.alphaTest === undefined, JSON.stringify(m));

  // Nothing changed: nothing sent. Another width, fewer drawn: the geometry again, the object as it is.
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.equal(engine.calls.length, 0);
  material.linewidth = 1;
  geometry.instanceCount = 1;
  renderer.render(scene, camera);
  assert.deepEqual(engine.calls.map((c) => c.op), ["geometry"]);
  assert.equal(tubes().positions.length, rings * sides * 3);
  // The object scaled otherwise: made again, round as it is now.
  engine.clearCalls();
  line.scale.set(1, 1, 1);
  renderer.render(scene, camera);
  assert.ok(engine.calls.some((c) => c.op === "geometry") && !engine.calls.some((c) => c.op === "remove"));
  assert.ok(Math.abs(Math.max(...Array.from(tubes().positions).filter((_, k) => k % 3 === 0)) - 2 * corner) < 1e-6);
  // None drawn: a node that shows nothing; drawn again, its tubes.
  geometry.instanceCount = 0;
  renderer.render(scene, camera);
  assert.equal(engine.objects.get(id)!.kind, "group");
  geometry.instanceCount = 2;
  renderer.render(scene, camera);
  assert.equal(engine.objects.get(id)!.kind, "mesh");

  // Dashed: three.js draws flat bands with square ends, which face the view: the lines' particle system, told its
  // width is the world's.
  material.dashed = true;
  material.dashSize = 0.4;
  material.gapSize = 0.2;
  renderer.render(scene, camera);
  const system = engine.objects.get(id) as Extract<ObjectDesc, { kind: "particles" }>;
  assert.ok(system.kind === "particles" && system.count === 2 && system.emitter.id === "three_lines");
  assert.deepEqual(system.emitter.params.slice(0, 7), [1, 1, 2, 0.1, 400, 200, 1]);
  assert.deepEqual(engine.materials.get(system.material)!.shader!.params.slice(0, 4), [1, 1, 0.4, 0.2]);
  const placed = String(engine.calls.find((c) => c.op === "particleFunction")!.args[1]).replace(/\s+/g, " ");
  assert.match(placed, /if \(p\[1\]\.z > 0\.5\) \{ let q_side = cross\(q_e - q_s, 0\.5 \* \(q_s \+ q_e\) - i\.cam\);/);
  assert.match(placed, /o\.v = q_side \* \(0\.5 \* p\[0\]\.x \/ max\(q_wide, 1e-20\)\);/);
  renderer.dispose();
});

test("an object made again as another kind keeps what the engine keeps of it: shown the frame it changes", () => {
  const engine = new RecordingPathEngine();
  const renderer = new PathTracedRenderer({ engine });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  mesh.userData.power = 2;
  scene.add(mesh);
  renderer.render(scene, camera);
  mesh.visible = false;
  renderer.render(scene, camera);
  // The engine keeps an object's visibility and power when it is made again. What the engine has of the mesh after
  // each call (the recording engine: as the engine's world does).
  const state = { visible: true, power: 1 };
  const id = [...engine.objects].find(([, o]) => o.kind === "mesh")![0];
  for (const c of engine.calls) {
    if (c.op === "visible" && c.args[0] === id) state.visible = c.args[1] as boolean;
    if (c.op === "power" && c.args[0] === id) state.power = c.args[1] as number;
  }
  assert.deepEqual(state, { visible: false, power: 2 });
  // The frame it is shown again, with another material and without its power.
  mesh.material = new THREE.MeshStandardMaterial({ color: 0xff0000 });
  mesh.visible = true;
  delete mesh.userData.power;
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.ok(engine.calls.some((c) => c.op === "object" && c.args[0] === id), "made again with the other material");
  for (const c of engine.calls) {
    if (c.op === "visible" && c.args[0] === id) state.visible = c.args[1] as boolean;
    if (c.op === "power" && c.args[0] === id) state.power = c.args[1] as number;
  }
  assert.deepEqual(state, { visible: true, power: 1 });
  renderer.dispose();
});

test("the picture's look is three.js's renderer properties unless the preset's is asked for", () => {
  const engine = new RecordingPathEngine();
  const renderer = new PathTracedRenderer({ engine });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial()));
  const post = () => (engine.lastSettings!.overrides as { post: { tonemapper: { type: string }; bloom: { intensity: number }; vignette: number } }).post;
  const ev100 = () => {
    const exposure = [...engine.cameras.values()][0]!.exposure;
    // (An exposure of 1 is an EV100 of -0: the same to the engine.)
    return exposure.mode === "manual" ? exposure.ev100 + 0 : NaN;
  };

  // three.js's defaults: no tone mapping, and with none `toneMappingExposure` does not count; no lens effects.
  assert.equal(renderer.toneMapping, THREE.NoToneMapping);
  renderer.toneMappingExposure = 2;
  renderer.render(scene, camera);
  assert.deepEqual(post(), { tonemapper: { type: "linear" }, bloom: { intensity: 0 }, vignette: 0 });
  assert.equal(ev100(), 0);

  // A tone mapping is read when it is set, and the exposure counts with it. Nothing else is sent.
  const named: [THREE.ToneMapping, string][] = [
    [THREE.LinearToneMapping, "linear"],
    [THREE.ReinhardToneMapping, "reinhard"],
    [THREE.CineonToneMapping, "cineon"],
    [THREE.ACESFilmicToneMapping, "aces-filmic"],
    [THREE.AgXToneMapping, "agx"],
    [THREE.NeutralToneMapping, "neutral"],
  ];
  for (const [mapping, operator] of named) {
    renderer.toneMapping = mapping;
    engine.clearCalls();
    renderer.render(scene, camera);
    assert.equal(post().tonemapper.type, operator);
    assert.equal(ev100(), -1);
    assert.deepEqual(engine.calls.map((c) => c.op).sort(), mapping === THREE.LinearToneMapping ? ["camera"] : ["settings"]);
  }
  engine.clearCalls();
  renderer.render(scene, camera);
  assert.equal(engine.calls.length, 0);

  // A GLSL function of the application's is not translated: drawn as none, said once.
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (m: string) => void warned.push(m);
  try {
    renderer.toneMapping = THREE.CustomToneMapping;
    renderer.render(scene, camera);
    renderer.render(scene, camera);
  } finally {
    console.warn = warn;
  }
  assert.equal(post().tonemapper.type, "linear");
  assert.equal(ev100(), 0);
  assert.equal(warned.length, 1);
  assert.match(warned[0]!, /CustomToneMapping/);
  renderer.dispose();

  // The application's own overrides are over that: a bloom it asks for, with three.js's tone mapping.
  const bloomEngine = new RecordingPathEngine();
  const bloom = new PathTracedRenderer({ engine: bloomEngine, presetOverrides: { native: { maxBounces: 6 }, post: { bloom: { intensity: 0.4 } } } });
  bloom.toneMapping = THREE.AgXToneMapping;
  bloom.render(scene, camera);
  assert.deepEqual(bloomEngine.lastSettings!.overrides, { native: { maxBounces: 6 }, post: { tonemapper: { type: "agx" }, bloom: { intensity: 0.4 }, vignette: 0 } });

  // A material that is not tone mapped says so to the engine (which keeps it out of the exposure).
  const untoned = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0xff0000, toneMapped: false }));
  untoned.material.name = "untoned";
  scene.add(untoned);
  bloom.render(scene, camera);
  const sent = [...bloomEngine.materials.values()];
  assert.equal(sent.find((m) => m.name === "untoned")!.toneMapped, false);
  assert.ok(sent.filter((m) => m.name !== "untoned").every((m) => m.toneMapped === undefined));
  scene.remove(untoned);
  bloom.dispose();

  // `look: "preset"`: the preset's post chain as it is. `toneMapping` is not read; the exposure is.
  const filmEngine = new RecordingPathEngine();
  const film = new PathTracedRenderer({ engine: filmEngine, look: "preset" });
  film.toneMapping = THREE.AgXToneMapping;
  film.toneMappingExposure = 2;
  film.render(scene, camera);
  assert.equal(filmEngine.lastSettings!.preset, "cinematic");
  assert.equal(filmEngine.lastSettings!.overrides, undefined);
  const exposure = [...filmEngine.cameras.values()][0]!.exposure;
  assert.deepEqual(exposure, { mode: "manual", ev100: -1 });
  film.toneMapping = THREE.NoToneMapping;
  filmEngine.clearCalls();
  film.render(scene, camera);
  assert.equal(filmEngine.calls.length, 0);
  film.dispose();
});
