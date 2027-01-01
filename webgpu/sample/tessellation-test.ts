// Displaced meshes, and one whose stones are only in its normal map, with and without adaptive tessellation: the surface has
// no holes, rays meet what the camera sees, the budget holds, and nothing is left of it once it is off.
/// <reference types="@webgpu/types" />
import * as T from "three/webgpu";
import { createHybridPass } from "@threert/three/hybrid";
import { attribute, float, vec3 } from "three/tsl";
import { applySurface, bakeSurface, enableAdaptiveTessellation } from "@threert/three/tessellation";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { shot(path: string): void; exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, reason: string): asserts ok { if (!ok) throw Error(reason); }
const shot = async (name: string) => { __native.sys.shot(`${__THREERT_SHOT_DIR__}/tessellation-${name}.png`); await next(); };

/** Rounded stones in rows that are half a stone apart, with the joints between them: heights from 0 to 1. */
const side = 256;
function stone(x: number, y: number) {
  const row = Math.floor(y * 8), u = (x * 4 + (row % 2) / 2) % 1, v = (y * 8) % 1;
  const edge = Math.min(u, 1 - u) * 2, end = Math.min(v, 1 - v);
  const lift = (d: number) => Math.min(1, Math.max(0, d - 0.05) / 0.2);
  return Math.sqrt(1 - (1 - lift(edge)) ** 2) * Math.sqrt(1 - (1 - lift(end)) ** 2);
}
const heights = Float32Array.from({ length: side * side }, (_, i) => stone((i % side + 0.5) / side, (Math.floor(i / side) + 0.5) / side));
function map(texel: (x: number, y: number) => number[]) {
  const t = new T.DataTexture(Uint8Array.from({ length: side * side * 4 }, (_, i) => texel((i >> 2) % side, (i >> 2) / side | 0)[i & 3]!), side, side);
  t.wrapS = t.wrapT = T.RepeatWrapping;
  t.magFilter = T.LinearFilter; t.minFilter = T.LinearMipmapLinearFilter; t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}
const at = (x: number, y: number) => heights[(y + side) % side * side + (x + side) % side]!;
const heightMap = () => map((x, y) => [at(x, y) * 255, 0, 0, 255]);
/** The normals of the same stones, as deep in units of uv as `deep`. */
const normalMap = (deep: number) => map((x, y) => {
  const n = new T.Vector3((at(x - 1, y) - at(x + 1, y)) * deep * side / 2, (at(x, y - 1) - at(x, y + 1)) * deep * side / 2, 1).normalize();
  return [n.x, n.y, n.z].map(v => Math.round((v * 0.5 + 0.5) * 255)).concat(255);
});

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const camera = new T.PerspectiveCamera(50, innerWidth / innerHeight, 0.05, 200), scene = new T.Scene();
  scene.background = new T.Color(0x8fa8c8);
  const sun = new T.DirectionalLight(0xffe0b8, 5);
  sun.position.set(-6, 2.2, 2);
  sun.castShadow = true;
  scene.add(sun, new T.AmbientLight(0x8fa8c8, 0.6));
  const ground = new T.Mesh(new T.PlaneGeometry(24, 24), new T.MeshStandardMaterial({ color: 0x9a9690, roughness: 0.8, normalMap: normalMap(0.05) }));
  ground.geometry.setAttribute("uv", new T.BufferAttribute((ground.geometry.getAttribute("uv").array as Float32Array).map(v => v * 16), 2));
  ground.rotation.x = -Math.PI / 2;
  const ball = new T.Mesh(new T.SphereGeometry(1, 24, 16), new T.MeshStandardMaterial({ color: 0xc08a60, roughness: 0.6, displacementMap: heightMap(), displacementScale: 0.12 }));
  ball.position.set(-1.1, 1.05, 0);
  const box = new T.Mesh(new T.BoxGeometry(1.4, 1.4, 1.4), new T.MeshStandardMaterial({ color: 0x8c95a0, normalMap: normalMap(0.06) }));
  box.position.set(1.4, 0.72, -0.4);
  box.rotation.y = 0.5;
  const mirror = new T.Mesh(new T.PlaneGeometry(6, 3), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.02 }));
  mirror.position.set(0, 1.5, -2.4);
  for (const o of [ground, ball, box, mirror]) { o.castShadow = o.receiveShadow = true; scene.add(o); }
  camera.position.set(0.3, 1.5, 4);
  camera.lookAt(0, 0.7, 0);

  const pass = createHybridPass(renderer, { shadowSamples: 1, reflectionSamples: 1, denoiser: "temporal", aoRadius: 0, reflectionRoughness: 0.3 });
  const traced = renderer.render;
  let rays = true, inside = false;
  renderer.render = function (s: T.Object3D, c: T.Camera) {
    if (inside || !rays) return traced.call(renderer, s, c);
    inside = true;
    try { pass.render(s as T.Scene, c as T.PerspectiveCamera); } finally { inside = false; }
  } as typeof renderer.render;
  const frames = async (n: number) => { for (let i = 0; i < n; i++) { await next(); renderer.render(scene, camera); } };

  // Its colour comes from an attribute of its own, which rays could not read any more: it stays as it is.
  const flag = new T.Mesh(new T.PlaneGeometry(0.8, 0.8, 4, 4), new T.MeshStandardNodeMaterial({ normalMap: normalMap(0.05), side: T.DoubleSide }));
  flag.geometry.setAttribute("shade", new T.BufferAttribute(Float32Array.from({ length: 25 }, (_, i) => (i % 5) / 4), 1));
  flag.material.colorNode = vec3((attribute as (name: string, type: string) => any)("shade", "float"), 0.1, 0.1);
  flag.material.userData.threeRTTessellation = {};
  flag.position.set(-2.6, 0.5, 0.6);
  scene.add(flag);

  rays = false;
  await frames(4);
  await shot("raster-before");
  rays = true;
  await frames(24);
  await shot("before");
  const tessellation = enableAdaptiveTessellation(renderer, { normalMaps: true });
  await tessellation.prepare(scene, camera);
  const geometry = ball.geometry, material = ball.material;
  // Whatever changes from frame to frame is none of the meshlet pipeline's business: it would leave out other things meanwhile.
  const drawn = new Set<T.BufferGeometry>();
  ground.onBeforeRender = (_, __, ___, g) => { drawn.add(g); };
  await frames(24);
  check(drawn.size > 1 && [...drawn].every(g => Number.isFinite(g.drawRange.count)), "A part of the ground would be cut into meshlets");
  ground.onBeforeRender = () => {};
  console.log("tessellation", JSON.stringify(tessellation.stats), JSON.stringify({ active: pass.stats.active, reason: pass.stats.rasterReason, skipped: pass.stats.skippedMeshes, triangles: pass.stats.triangles }));
  await shot("on");
  check(tessellation.stats.skipped["node-attributes"] === 1 && tessellation.stats.active === 3, "Expected three raised meshes, and one that says why not");
  check(ball.geometry === geometry && ball.material === material && scene.children.length === 7, "The scene is not as it was");
  tessellation.wireframe = true;
  await frames(12);
  await shot("wires");
  tessellation.wireframe = false;
  rays = false;
  await frames(4);
  await shot("raster");
  tessellation.enabled = false;
  await frames(4);
  await shot("raster-off");
  tessellation.enabled = true;

  // From within a displaced ball there is nothing but the ball to see. A hole would show what is behind it.
  const room = new T.Scene();
  room.background = new T.Color(1, 0, 0);
  const wall = new T.Mesh(new T.SphereGeometry(3, 16, 10), new T.MeshBasicMaterial({ color: 0x000000, side: T.DoubleSide }));
  wall.material.userData.threeRTTessellation = { map: heightMap(), scale: 0.3, seam: 0.05 };
  room.add(wall);
  camera.position.set(0.9, 0.7, 0.4);
  camera.fov = 120;
  camera.updateProjectionMatrix();
  for (const [k, y] of [0, 2.1, 4.2].entries()) {
    camera.rotation.set(k === 1 ? 0.9 : -0.3, y, 0);
    for (let i = 0; i < 6; i++) { await next(); renderer.render(room, camera); }
    await shot("room-" + k);
  }
  console.log("room", JSON.stringify(tessellation.stats));
  check(tessellation.stats.triangles > 10000 && tessellation.stats.triangles <= 1e6, "Expected triangles within the budget");
  tessellation.dispose();

  // A surface from nodes: a slope that rises with v by 0.1 of its width, on which the colour goes with u.
  const { map: tint, normalMap: bent, roughnessMap: rough, relief } = await bakeSurface(renderer, uv => ({ height: uv.y.mul(0.1), color: vec3(uv.x, 0, 1), roughness: float(0.25) }), { size: 64, width: 1, depth: 0.2, level: 0.5 });
  const of = (t: T.DataTexture, x: number, y: number) => (t.image.data as Uint8Array).subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 4), high = (y: number) => T.DataUtils.fromHalfFloat(((relief.map as T.DataTexture).image.data as unknown as Uint16Array)[y * 64 + 9]);
  check(Math.abs(high(0) - 0.004) < 0.001 && Math.abs(high(63) - 0.496) < 0.001 && relief.scale === 0.2 && relief.bias === -0.1, "The heights of the nodes are others");
  const down = Math.atan(0.1), [nx, ny, nz] = of(bent, 20, 30);
  check(Math.abs(nx - 127.5) < 2 && Math.abs(ny - (0.5 - Math.sin(down) / 2) * 255) < 2 && Math.abs(nz - (0.5 + Math.cos(down) / 2) * 255) < 2, "The normals do not fit the heights: " + [nx, ny, nz]);
  check(of(tint, 2, 5)[0] < of(tint, 60, 5)[0] && of(tint, 2, 5)[2] === 255 && Math.abs(of(rough, 3, 3)[1] - 64) < 2, "Colour or roughness is another");
  check(applySurface(new T.MeshStandardMaterial(), { map: tint, normalMap: bent, roughnessMap: rough, relief }).userData.threeRTTessellation.scale === 0.2, "The material has no relief");
  check(!Object.hasOwn(renderer, "compileAsync"), "The renderer is not as it was");
  console.log("tessellation checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.log("FAILED", error?.stack ?? error); __native.sys.exit(1); });
