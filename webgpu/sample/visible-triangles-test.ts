// The passes that draw only what a camera ray has met give the picture of those that draw all of it, whichever side of
// a mesh shows, mirrored or not, and with the static meshes traced as chunks. And so do those that draw only the triangles
// that get a sample of the picture, of meshes that no ray meets.
import * as T from "three/webgpu";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const scene = new T.Scene();
  scene.background = new T.Color(0x8fa8c0);
  const wall = new T.Mesh(new T.PlaneGeometry(12, 8, 24, 16), new T.MeshStandardMaterial({ color: 0xb8b8b8 }));
  wall.position.z = -1.5;
  const sun = new T.DirectionalLight(0xffffff, 3);
  sun.position.set(2, 3, 5);
  sun.castShadow = wall.receiveShadow = true;
  scene.add(wall, sun, new T.AmbientLight(0xffffff, 0.6));

  // Above as they are and below mirrored: the outside of a knot, the inside of a bowl, a bowl with both sides, and two meshes
  // in one place, which a chunk can hold.
  const knot = new T.TorusKnotGeometry(0.5, 0.18, 160, 24), bowl = new T.SphereGeometry(0.8, 48, 24, Math.PI, Math.PI);
  const meshes: T.Mesh[] = [];
  const add = (geometry: T.BufferGeometry, color: number, side: T.Side, x: number, mirrored: boolean) => {
    const mesh = new T.Mesh(geometry, new T.MeshStandardMaterial({ color, side }));
    mesh.position.set(x, mirrored ? -1.1 : 1.1, 0);
    mesh.rotation.y = 0.4;
    if (mirrored) mesh.scale.x = -1;
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    meshes.push(mesh);
  };
  for (const mirrored of [false, true]) {
    add(knot, 0xd84040, T.FrontSide, -3.2, mirrored);
    add(bowl, 0x40a050, T.BackSide, -1, mirrored);
    add(bowl, 0x3060d0, T.DoubleSide, 1.1, mirrored);
    add(knot, 0xe0a030, T.FrontSide, 3.2, mirrored);
    add(new T.TorusGeometry(0.85, 0.08, 24, 96), 0xa050c0, T.FrontSide, 3.2, mirrored);
  }
  const camera = new T.PerspectiveCamera(40, innerWidth / innerHeight, 0.1, 100);
  camera.position.set(0, 0, 8);

  for (const [name, options] of Object.entries({
    all: {}, seen: { visibleTriangles: true }, chunks: { visibleTriangles: true, rayChunks: true },
    raster: {}, covered: { visibleTriangles: "covered" },
  } as const)) {
    // The last two draw meshes of their own, since only buffers that come after the pass can be asked for their triangles.
    if (name === "raster" || name === "covered") for (const mesh of meshes) {
      mesh.userData.threeRTTraced = false;
      mesh.geometry = mesh.geometry.clone();
      mesh.geometry.setIndex(new T.Uint32BufferAttribute(mesh.geometry.index!.array, 1));
    }
    const pass = createHybridPass(renderer, options);
    for (let i = 0; i < 24; i++) { await next(); pass.render(scene, camera); }
    const { active, visibleTriangles, rayChunks } = pass.stats;
    check(active && visibleTriangles === "visibleTriangles" in options && rayChunks > 0 === (name === "chunks"),
      `${name} ${JSON.stringify({ active, visibleTriangles, rayChunks })}`);
    __native.sys.shot(`${__THREERT_SHOT_DIR__}/visible-${name}.png`);
    await next();
    await next();
    pass.dispose();
  }
  console.log("visible triangles checks passed");
  __native.sys.exit(0);
}

main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
