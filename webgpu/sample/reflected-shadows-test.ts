// Shapes on which the light and the shadow side do not follow the triangles, drawn and in a mirror. Both must show the
// same: with and without shadows, on every side of a surface, and on a mesh that receives none.
import * as T from "three/webgpu";
import { instanceIndex, positionLocal, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const failures: string[] = [];

const texture = (size: number, texel: (x: number, y: number) => number[]) => {
  const bytes = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) bytes.set([...texel(x / size, y / size), 255], (y * size + x) * 4);
  const map = new T.DataTexture(bytes, size, size);
  map.minFilter = map.magFilter = T.LinearFilter;
  map.needsUpdate = true;
  return map;
};
const waves = texture(128, (x, y) => Array(3).fill(255 * (0.5 + 0.5 * Math.sin(x * Math.PI * 12) * Math.cos(y * Math.PI * 4))));
// Leans so far to one side that it points away from the camera where the sheet is turned.
const leaning = texture(2, () => [250, 128, 160]);

const relief = (side: T.Side) => {
  const mesh = new T.Mesh(new T.PlaneGeometry(2, 2, 128, 128),
    new T.MeshStandardMaterial({ roughness: 0.9, displacementMap: waves, displacementScale: 0.35, side }));
  mesh.rotation.x = -0.9;
  return mesh;
};
const ball = (columns: number, rows: number, side: T.Side = T.FrontSide) => {
  const mesh = new T.Mesh(new T.SphereGeometry(1, columns, rows), new T.MeshStandardMaterial({ roughness: 0.9, side }));
  mesh.rotation.x = 0.3;
  return mesh;
};
const sheet = (turn: number) => {
  const mesh = new T.Mesh(new T.PlaneGeometry(2, 2), new T.MeshStandardMaterial({ roughness: 0.9, side: T.DoubleSide,
    normalMap: leaning, normalMapType: T.ObjectSpaceNormalMap }));
  mesh.rotation.y = turn;
  return mesh;
};
const roofed = (mesh: T.Mesh, receives: boolean) => {
  const roof = new T.Mesh(new T.PlaneGeometry(1, 1), new T.MeshStandardMaterial({ side: T.DoubleSide }));
  roof.position.set(1, 1.1, 0.7);
  roof.lookAt(3, 3.3, 2.1);
  mesh.add(roof);
  mesh.userData.receives = receives;
  return mesh;
};
/** Copies that the vertex stage places. */
const copies = () => {
  const mesh = new T.Mesh(new T.SphereGeometry(0.5, 32, 24), new T.MeshStandardNodeMaterial({ roughness: 0.9 }));
  mesh.material.positionNode = positionLocal.add(vec3(instanceIndex.toFloat().sub(0.5), 0, 0));
  mesh.count = 2;
  mesh.frustumCulled = false;
  return mesh;
};
const things: Record<string, () => T.Mesh> = {
  relief: () => relief(T.FrontSide),
  "relief, two sides": () => relief(T.DoubleSide),
  "coarse ball": () => ball(10, 7),
  "coarse ball, inside": () => ball(10, 7, T.BackSide),
  "fine ball": () => ball(128, 96),
  "leaning normals": () => sheet(1),
  "leaning, behind": () => sheet(1 + Math.PI),
  "leaning, other way": () => sheet(-1),
  roof: () => roofed(ball(64, 48), true),
  "roof, not received": () => roofed(ball(64, 48), false),
  "roof on copies": () => roofed(copies(), true),
  "copies, not received": () => roofed(copies(), false),
};

const test = async () => {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const n = 256, target = new T.RenderTarget(n, n, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(n, n) });
  const camera = new T.OrthographicCamera(-1.2, 1.2, 1.2, -1.2, 0.1, 30);
  camera.position.z = 3;

  /** How bright each pixel is. A thing before the mirror is itself mirrored, so that both pictures show the same. */
  const show = async (make: () => T.Mesh, mirrored: boolean, shadow: number) => {
    const scene = new T.Scene(), group = new T.Group(), mesh = make(), sun = new T.DirectionalLight(0xffffff, 2);
    sun.position.set(2, 2.2, 1.4);
    sun.castShadow = shadow > 0;
    sun.shadow.intensity = shadow;
    mesh.traverse(o => { o.castShadow = shadow > 0; });
    mesh.receiveShadow = shadow > 0 && mesh.userData.receives !== false;
    group.add(mesh, sun, sun.target);
    if (mirrored) {
      group.position.z = 7;
      group.scale.z = -1;
      scene.add(new T.Mesh(new T.PlaneGeometry(12, 12), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 })));
    }
    scene.add(group);
    // Three.js alone draws what is without shadows.
    const pass = mirrored || shadow > 0 ? createHybridPass(renderer, { shadows: shadow > 0, aoSamples: 0, diffuseSamples: 0,
      reflectionSamples: mirrored ? 1 : 0, lightRadius: 0, denoiser: "off", upscaler: "off", rayScale: 1 }) : undefined;
    renderer.setRenderTarget(target);
    for (let i = 0; i < 4; i++) {
      await next();
      if (pass) pass.render(scene, camera);
      else renderer.render(scene, camera);
    }
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, n, n) as Uint16Array, stride = pixels.length / n / 4;
    renderer.setRenderTarget(null);
    if (pass && !pass.stats.active) failures.push("no rays: " + pass.stats.rasterReason);
    pass?.dispose();
    return Float32Array.from({ length: n * n }, (_, i) =>
      T.DataUtils.fromHalfFloat(pixels[(Math.floor(i / n) * stride + i % n) * 4 + 1]!));
  };
  for (const [name, make] of Object.entries(things)) for (const shadow of [0, 1, 0.5]) {
    const drawn = await show(make, false, shadow), seen = await show(make, true, shadow);
    let dark = 0, bright = 0, all = 0;
    for (let y = 1; y < n - 1; y++) for (let x = 1; x < n - 1; x++) {
      const at = y * n + x;
      if (Math.max(drawn[at]!, seen[at]!) < 0.01) continue;
      all++;
      // Edges may lie one pixel apart.
      const around = [-1, 0, 1].flatMap(i => [-1, 0, 1].map(j => drawn[at + i * n + j]!));
      if (seen[at]! < Math.min(...around) - 0.04) dark++;
      if (seen[at]! > Math.max(...around) + 0.04) bright++;
    }
    // (With its shadow the inside of a ball is black.)
    const wrong = (!shadow && all < 1000) || dark + bright > all * 0.003;
    console.log("mirrored", name.padEnd(20), "shadow", String(shadow).padEnd(3), "pixels", String(all).padStart(5),
      "too dark", (100 * dark / Math.max(all, 1)).toFixed(2).padStart(5) + "%", "too bright", (100 * bright / Math.max(all, 1)).toFixed(2).padStart(5) + "%", wrong ? "WRONG" : "");
    if (wrong) failures.push(`${name} with a shadow of ${shadow}`);
  }
  if (failures.length) throw new Error(failures.length + " wrong: " + failures.join("; "));
  console.log("reflected shadow checks passed");
  __native.sys.exit(0);
};

test().catch(error => {
  console.error(String(error));
  __native.sys.exit(1);
});
