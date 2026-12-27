// The objects of a BatchedMesh look like meshes of their own: in a mirror, in their shadows and in the light they leave,
// through every edit a batch can take, and with a history that follows them while they move.
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
const shot = (name: string) => __native.sys.shot(`${__THREERT_SHOT_DIR__}/batched-${name}.png`);

type Lit = T.Material & { color: T.Color };
type Place = [x: number, y: number, z: number, turn?: number];
const matrix = ([x, y, z, turn = 0]: Place) => new T.Matrix4().makeRotationY(turn).setPosition(x, y, z);

/** The same objects, as meshes or in a batch. An object goes by the number that `add` returns. */
interface Objects {
  root: T.Object3D;
  add(shape: number, at: Place, color?: number): number;
  move(id: number, at: Place): void;
  tint(id: number, color: number, opacity?: number): void;
  show(id: number, shown: boolean): void;
  reshape(id: number, shape: number): void;
  remove(id: number): void;
  /** Another geometry for a shape, or for one more. */
  define(shape: number, geometry: T.BufferGeometry): void;
  /** A shape without objects goes, and the others move together in larger buffers. */
  drop(shape: number): void;
}

function meshes(material: Lit): Objects {
  const root = new T.Group(), shapes: T.BufferGeometry[] = [], all: (T.Mesh<T.BufferGeometry, Lit> | undefined)[] = [];
  return {
    root,
    add(shape, at, color = 0xffffff) {
      const mesh = new T.Mesh(shapes[shape], material.clone()), free = all.indexOf(undefined), id = free < 0 ? all.length : free;
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      all[id] = mesh;
      root.add(mesh);
      this.move(id, at);
      this.tint(id, color);
      return id;
    },
    move(id, at) { all[id]!.matrix.copy(matrix(at)); all[id]!.matrixWorldNeedsUpdate = true; },
    tint(id, color, opacity = 1) { all[id]!.material.color.set(color); all[id]!.material.opacity = opacity; },
    show(id, shown) { all[id]!.visible = shown; },
    reshape(id, shape) { all[id]!.geometry = shapes[shape]!; },
    remove(id) { root.remove(all[id]!); all[id] = undefined; },
    define(shape, geometry) {
      for (const mesh of all) if (mesh && mesh.geometry === shapes[shape]) mesh.geometry = geometry;
      shapes[shape] = geometry;
    },
    drop() {},
  };
}

function batch(material: Lit, vertices: number, indices: number): Objects {
  const root = new T.BatchedMesh(12, vertices, indices, material), shapes: number[] = [];
  root.castShadow = root.receiveShadow = true;
  return {
    root,
    add(shape, at, color = 0xffffff) {
      const id = root.addInstance(shapes[shape]!);
      this.move(id, at);
      this.tint(id, color);
      return id;
    },
    move(id, at) { root.setMatrixAt(id, matrix(at)); },
    tint(id, color, opacity) {
      const { r, g, b } = new T.Color(color);
      root.setColorAt(id, opacity === undefined ? new T.Color(r, g, b) : new T.Vector4(r, g, b, opacity));
    },
    show(id, shown) { root.setVisibleAt(id, shown); },
    reshape(id, shape) { root.setGeometryIdAt(id, shapes[shape]!); },
    remove(id) { root.deleteInstance(id); },
    define(shape, geometry) {
      if (shapes[shape] === undefined) shapes[shape] = root.addGeometry(geometry, 300, 900);
      else root.setGeometryAt(shapes[shape]!, geometry);
    },
    drop(shape) {
      root.deleteGeometry(shapes[shape]!);
      root.optimize();
      root.setGeometrySize(vertices + 300, indices + 900);
    },
  };
}
const ways = { meshes, batch };

const box = (size: number) => new T.BoxGeometry(size, size, size);
const holes = () => {
  const data = new Uint8Array(16 * 16 * 4).fill(255);
  for (let i = 0; i < 256; i++) data[4 * i + 3] = (i % 16 >> 2) + (i >> 6) & 1 ? 255 : 0;
  const t = new T.DataTexture(data, 16, 16);
  t.needsUpdate = true;
  return t;
};
/** The last two sizes are no multiples of a triangle. */
const materials = (): [T.MeshStandardMaterial, number, number][] => [
  [new T.MeshPhysicalMaterial({ roughness: 0.5, clearcoat: 1, clearcoatRoughness: 0.05 }), 1200, 3600],
  [new T.MeshStandardMaterial({ roughness: 0.7 }), 1201, 3601],
  [new T.MeshStandardMaterial({ roughness: 0.7, map: holes(), alphaTest: 0.5, side: T.DoubleSide }), 1202, 3602],
];

function room() {
  const scene = new T.Scene(), sun = new T.DirectionalLight(0xffffff, 3);
  scene.background = new T.Color(0x8fa8c0);
  const floor = new T.Mesh(new T.PlaneGeometry(16, 14), new T.MeshStandardMaterial({ color: 0xb8b8b8, roughness: 1 }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  const mirror = new T.Mesh(new T.BoxGeometry(8, 3.4, 0.1), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.02 }));
  mirror.position.set(0, 1.8, -3.4);
  sun.position.set(3, 6, 4);
  sun.castShadow = true;
  scene.add(floor, mirror, sun, new T.AmbientLight(0xffffff, 0.4));
  return scene;
}

async function edits(renderer: T.WebGPURenderer, camera: T.Camera) {
  const seen: Record<string, string[]> = {};
  for (const [way, make] of Object.entries(ways)) {
    const scene = room(), kinds = materials().map(([material, ...size]) => make(material, ...size));
    kinds.forEach((objects, k) => {
      const x = 2 * k - 2;
      scene.add(objects.root);
      [box(0.8), new T.SphereGeometry(0.45, 16, 10), new T.ConeGeometry(0.45, 0.9, 16)].forEach((g, i) => objects.define(i, g));
      objects.add(k % 3, [x, 0.5, 0.6, 0.4], 0xd84040);
      objects.add((k + 1) % 3, [x - 0.3, 0.5, -0.8], 0x40b050);
      objects.add((k + 2) % 3, [x + 0.3, 0.5, -2], 0x4060d8);
      objects.add(1, [x, 2.4, 7], 0xffc040); // behind the camera, in the mirror
    });
    const pass = createHybridPass(renderer, { rayScale: 1, reflectionSamples: 1, diffuseSamples: 1, aoSamples: 4, denoiser: "off" });
    const steps: ((objects: Objects, x: number) => void)[] = [
      () => {},
      (objects, x) => { objects.move(1, [x - 0.3, 1.4, -0.8, 1]); objects.tint(0, 0xffe040); },
      objects => { objects.show(2, false); objects.reshape(0, 2); },
      (objects, x) => {
        objects.show(2, true);
        objects.remove(1);
        check(objects.add(0, [x - 0.3, 1.4, -0.8, 1], 0x30b0b0) === 1, "another object has the number");
      },
      objects => { objects.define(1, new T.TorusGeometry(0.3, 0.12, 8, 16)); objects.define(3, box(0.5)); objects.reshape(2, 3); },
      objects => { for (const id of [0, 2]) objects.reshape(id, 1); objects.drop(2); },
    ];
    seen[way] = [];
    for (const [step, edit] of steps.entries()) {
      kinds.forEach((objects, k) => edit(objects, 2 * k - 2));
      await next();
      pass.render(scene, camera);
      const { stats } = pass;
      check(stats.active && !stats.skippedMeshes, `${way} ${step}: ${stats.rasterReason} ${stats.skippedMeshes}`);
      // Until its geometry is written, a batch builds the shapes that meshes would.
      seen[way]!.push(`${stats.instances} objects, ${stats.triangles} triangles, ${step < 4 ? stats.blasBuilds : "?"} built`);
      shot(`${way}-${step}`);
      await next();
      pass.render(scene, camera);
      check(!pass.stats.tlasBuilt && !pass.stats.blasBuilds, `${way} ${step}: built again without an edit`);
    }
    if (way === "batch") {
      for (const { root } of kinds) root.userData.threeRTTraced = false;
      await next();
      pass.render(scene, camera);
      shot("untraced");
      await next();
    }
    pass.dispose();
  }
  check(seen.meshes!.join() === seen.batch!.join(), JSON.stringify(seen));
}

/** Objects that are more or less opaque, as layers and as cutouts, with materials that keep it in different places. */
async function fades(renderer: T.WebGPURenderer, camera: T.Camera) {
  const program = new T.MeshStandardNodeMaterial({ roughness: 0.6, transparent: true });
  program.colorNode = TSL.vec4(TSL.materialColor.mul(TSL.uv().x.mul(0.5).add(0.5)), 0.9);
  const kinds = (): Lit[] => [
    new T.MeshPhysicalMaterial({ roughness: 0.1, ior: 2.2, transparent: true }), new T.MeshBasicMaterial({ transparent: true }),
    new T.MeshStandardMaterial({ roughness: 0.7, alphaTest: 0.5, side: T.DoubleSide }), program.clone() as unknown as Lit,
  ];
  for (const [way, make] of Object.entries(ways)) {
    const scene = room(), all = kinds().map(material => make(material, 1200, 3600));
    all.forEach((objects, k) => {
      scene.add(objects.root);
      objects.define(0, box(0.7));
      objects.define(1, new T.SphereGeometry(0.4, 16, 10));
      for (let i = 0; i < 3; i++) objects.add(i % 2, [1.6 * k - 2.4 + 0.2 * i, 0.5, 1 - 1.5 * i, 0.4]);
    });
    const pass = createHybridPass(renderer, {
      rayScale: 1, reflectionSamples: 1, diffuseSamples: 0, aoSamples: 0, maxTransparentLayers: 6, denoiser: "off",
    });
    // A step changes nothing but how opaque they are. Before the last one the materials stop to look at it.
    for (const [step, opacities] of [[0.3, 0.7, 1], [0.8, 0.2, 0.55], [1, 1, 1], [0.3, 0.7, 0.4], [0.3, 0.7, 0.4]].entries()) {
      for (const objects of all) opacities.forEach((opacity, i) => objects.tint(i, [0xd84040, 0x40b050, 0x4060d8][i]!, opacity));
      if (step === 4) scene.traverse(o => {
        const { material } = o as T.Mesh;
        if (material) Object.assign(material, { transparent: false, alphaTest: 0, needsUpdate: true });
      });
      await next();
      pass.render(scene, camera);
      check(pass.stats.active && !pass.stats.skippedMeshes, `${way} fade ${step}: ${pass.stats.rasterReason} ${pass.stats.skippedMeshes}`);
      shot(`fade-${way}-${step}`);
      await next();
    }
    pass.dispose();
  }
}

/** The camera draws the near objects first. They were added last. */
async function motion(renderer: T.WebGPURenderer, camera: T.Camera) {
  for (const [way, make] of Object.entries(ways)) {
    const scene = room(), objects = make(new T.MeshStandardMaterial({ roughness: 0.8 }), 1200, 3600);
    objects.define(0, box(1.1));
    objects.define(1, new T.SphereGeometry(0.6, 16, 10));
    for (let i = 0; i < 12; i++) objects.add(i % 2, [0, 0, 0]);
    scene.add(objects.root);
    const pass = createHybridPass(renderer, { rayScale: 1, reflectionSamples: 0, diffuseSamples: 1, aoSamples: 1, aoRadius: 2, denoiser: "temporal" });
    for (let frame = 0; frame < 24; frame++) {
      for (let i = 0; i < 12; i++) objects.move(i, [
        (i % 4) * 1.5 - 2.25 + (i % 2 ? 1 : -1) * (0.02 * frame - 0.24), 0.6 + 0.3 * (i >> 2), 1.4 * (i >> 2) - 1.6, 0.02 * frame,
      ]);
      await next();
      pass.render(scene, camera);
    }
    check(pass.stats.movingInstances === 12, `${way}: ${pass.stats.movingInstances} moving`);
    shot("moving-" + way);
    await next();
    pass.dispose();
  }
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const camera = new T.PerspectiveCamera(45, innerWidth / innerHeight, 0.1, 100);
  camera.position.set(0, 2.6, 6.4);
  camera.lookAt(0, 0.8, -1);
  await edits(renderer, camera);
  await fades(renderer, camera);
  await motion(renderer, camera);
  console.log("batched mesh checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
