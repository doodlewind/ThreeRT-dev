// Levels of detail that are parts of one long geometry look in a mirror and in the light like geometries of their own: with
// textures, colors, cutouts, wires, groups, further UVs, vertex programs and morph targets, and as the drawn part changes.
import * as T from "three/webgpu";
import { normalLocal, positionLocal, sin, uniform } from "three/tsl";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

type Extras = { colors?: boolean; uv1?: boolean; morph?: boolean; groups?: boolean; plain?: boolean };
/** Three shapes that have nothing in common, from many triangles to a few. */
function levels({ colors, uv1, morph, groups }: Extras) {
  return [new T.SphereGeometry(0.42, 64, 40), new T.TorusKnotGeometry(0.27, 0.1, 48, 8), new T.ConeGeometry(0.4, 0.8, 7, 2)].map((g: T.BufferGeometry) => {
    const p = g.getAttribute("position"), n = p.count, uv = g.getAttribute("uv");
    const of = (size: number, f: (i: number, k: number) => number) =>
      new T.Float32BufferAttribute(Float32Array.from({ length: n * size }, (_, i) => f(Math.floor(i / size), i % size)), size);
    if (colors) g.setAttribute("color", of(3, (i, k) => 0.5 + 0.5 * Math.sin(9 * p.getComponent(i, k) + 2 * k)));
    if (uv1) g.setAttribute("uv1", of(2, (i, k) => 1.7 * uv.getComponent(i, 1 - k) + 0.2));
    if (morph) {
      g.morphAttributes.position = [of(3, (i, k) => k === 1 ? 0.6 * p.getX(i) : 0.25 * p.getComponent(i, k))];
      g.morphTargetsRelative = true;
    }
    g.clearGroups();
    const half = 3 * Math.floor(g.index!.count / 6);
    if (groups) {
      g.addGroup(0, half, 0);
      g.addGroup(half, g.index!.count - half, 1);
    }
    return g;
  });
}
/** The shapes one after another in one geometry, and where each begins. */
function joined(shapes: T.BufferGeometry[], { plain }: Extras) {
  const all = mergeGeometries(shapes)!, starts: number[] = [];
  let at = 0;
  for (const { index, groups } of shapes) {
    starts.push(at);
    for (const { start, count, materialIndex } of groups) all.addGroup(at + start, count, materialIndex);
    at += index!.count;
  }
  return { geometry: plain ? all.toNonIndexed() : all, starts };
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const scene = new T.Scene();
  scene.background = new T.Color(0x232836);
  const camera = new T.PerspectiveCamera(42, innerWidth / innerHeight, 0.1, 40);
  camera.position.set(0, 1.7, 5.4);
  camera.lookAt(0, 0.35, 0);
  const floor = new T.Mesh(new T.PlaneGeometry(30, 30), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.05, color: 0xe8e5ff }));
  floor.rotation.x = -Math.PI / 2;
  const sun = new T.DirectionalLight(0xffffee, 3);
  sun.position.set(2, 5, 4);
  sun.castShadow = floor.receiveShadow = true;
  scene.add(floor, sun, new T.HemisphereLight(0xaac8ff, 0x956784, 1.2));

  const size = 16, texels = new Uint8Array(4 * size * size);
  for (let i = 0; i < size * size; i++) {
    const x = i % size, y = Math.floor(i / size);
    texels.set([255 * x / size, 255 * y / size, (x + y) % 2 ? 230 : 40, (x >> 2) + (y >> 2) & 1 ? 255 : 0], 4 * i);
  }
  const map = new T.DataTexture(texels, size, size);
  map.colorSpace = T.SRGBColorSpace;
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.needsUpdate = true;
  const second = map.clone();
  second.channel = 1;
  second.needsUpdate = true;
  const relief = map.clone();
  relief.colorSpace = T.NoColorSpace;
  relief.needsUpdate = true;
  const phase = uniform(0), wave = new T.MeshStandardNodeMaterial({ map, normalMap: relief });
  wave.positionNode = positionLocal.add(normalLocal.mul(sin(positionLocal.y.mul(11).add(phase)).mul(0.06)));
  const looks: { extras: Extras; material: T.Material | T.Material[] }[] = [
    { extras: { colors: true }, material: new T.MeshStandardMaterial({ vertexColors: true, normalMap: relief }) },
    { extras: { uv1: true }, material: new T.MeshStandardMaterial({ map: second }) },
    { extras: {}, material: wave },
    { extras: { morph: true, colors: true }, material: new T.MeshStandardMaterial({ map, vertexColors: true }) },
    { extras: {}, material: new T.MeshStandardMaterial({ map, alphaTest: 0.5, side: T.DoubleSide }) },
    { extras: { plain: true, uv1: true }, material: new T.MeshStandardMaterial({ map: second, emissiveMap: map, emissive: 0x404040 }) },
    { extras: { groups: true }, material: [new T.MeshStandardMaterial({ map }), new T.MeshStandardMaterial({ color: 0xff8030, flatShading: true })] },
    { extras: { colors: true }, material: new T.MeshBasicMaterial({ vertexColors: true, wireframe: true }) },
  ];
  const parts = new T.Group(), apart = new T.Group();
  let triangles = 0;
  const items = looks.map(({ extras, material }, i) => {
    const shapes = levels(extras), { geometry, starts } = joined(shapes, extras);
    if (extras.plain) shapes.forEach((shape, k) => { shapes[k] = shape.toNonIndexed(); });
    triangles += shapes.reduce((sum, g) => sum + (g.index ?? g.getAttribute("position")).count / 3, 0);
    const [one, own] = [geometry, shapes[0]!].map((g, k) => {
      const mesh = new T.Mesh(g, material);
      mesh.position.set((i % 4 - 1.5) * 1.15, 0.62, i < 4 ? 0.2 : -1.3);
      if (i >= 4) mesh.position.y = 0.95;
      mesh.castShadow = mesh.receiveShadow = true;
      if (extras.morph) mesh.morphTargetInfluences = [0.8];
      (k ? apart : parts).add(mesh);
      return mesh;
    });
    /** Draws the first `share` of a shape. */
    return (level: number, share: number, bend: number) => {
      const shape = shapes[level]!, all = (shape.index ?? shape.getAttribute("position")).count, count = 3 * Math.floor(all * share / 3);
      own!.geometry = shape;
      shape.setDrawRange(0, count);
      geometry.setDrawRange(starts[level]!, count);
      if (extras.morph) for (const mesh of [one!, own!]) mesh.morphTargetInfluences![0] = bend;
    };
  });
  scene.add(parts, apart);

  const passes = [parts, apart].map(root => ({ root, pass: createHybridPass(renderer, {
    denoiser: "off", lightRadius: 0, reflectionSamples: 4, aoSamples: 0, radianceCache: false }) }));
  const uploads: number[][] = [];
  async function show(name: string, level: number, share = 1, bend = 0.8) {
    for (const item of items) item(level, share, bend);
    phase.value = 2 * bend;
    uploads.push([]);
    for (const { root, pass } of passes) {
      parts.visible = root === parts;
      apart.visible = root === apart;
      await next();
      pass.render(scene, camera);
      const { stats } = pass;
      check(stats.active && !stats.skippedMeshes && !stats.partialMaterials, name + " " + JSON.stringify(stats));
      uploads.at(-1)!.push(stats.normalUploadBytes);
      __native.sys.shot(`${__THREERT_SHOT_DIR__}/draw-ranges-${name}${root === parts ? "" : "-apart"}.png`);
    }
  }
  await show("fine", 0);
  await show("middle", 1);
  await show("moved", 1, 1, 0.3);
  await show("cut", 1, 0.3, 0.3);
  // It needs new records for more triangles than there were.
  await show("less", 1, 0.3, 0.6);
  await show("more", 1, 0.55, 0.6);
  await show("coarse", 2);
  await show("again", 0);
  // Each of these triangles has at least 16 bytes in a table.
  console.log("draw ranges", triangles, JSON.stringify(uploads));
  check(uploads[6]![0]! < 4 * triangles, "a coarse level has uploaded more than it draws");
  for (const { pass } of passes) pass.dispose();
  console.log("draw range checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(error); __native.sys.exit(1); });
