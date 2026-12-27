// The objects of a BatchedMesh with a vertex program or a displacement map look like copies in one InstancedMesh for each
// shape: in a mirror, in their shadows and to the camera, through the edits of a batch and while they move.
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
// (Not all of these are in the declarations of three.js with the types they are used with here.)
const { attribute, batchIndirectIndex, cameraProjectionMatrix, cameraViewMatrix, modelWorldMatrix, positionLocal, uniform, uv, vec3, vec4 } = TSL as any;
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
const shot = (name: string) => __native.sys.shot(`${__THREERT_SHOT_DIR__}/batched-vertices-${name}.png`);

const phase = uniform(0), most = 12;
type Place = [x: number, y: number, z: number, turn?: number, size?: number];
type Material = T.MeshStandardNodeMaterial;
/** A material whose program is told the number of the object. */
type Look = (id: any) => Material;
interface Item { shape: number; at: Place; color: number; shown: boolean }
interface Way {
  root: T.Object3D;
  show(items: readonly (Item | undefined)[], shapes: readonly T.BufferGeometry[]): void;
}
const matrix = ([x, y, z, turn = 0, size = 1]: Place) => new T.Matrix4().makeRotationY(turn).scale(new T.Vector3(size, size * 1.2, size)).setPosition(x, y, z);

/** One InstancedMesh for each shape. */
function copies(look: Look): Way {
  const root = new T.Group(), meshes: T.InstancedMesh[] = [];
  return {
    root,
    show(items, shapes) {
      shapes.forEach((shape, k) => {
        let mesh = meshes[k];
        if (!mesh || mesh.userData.shape !== shape) {
          if (mesh) root.remove(mesh);
          const geometry = shape.clone().setAttribute("number", new T.InstancedBufferAttribute(new Float32Array(most), 1));
          mesh = meshes[k] = new T.InstancedMesh(geometry, look(attribute("number", "float")), most);
          mesh.userData.shape = shape;
          mesh.castShadow = mesh.receiveShadow = true;
          mesh.frustumCulled = false;
          mesh.setColorAt(0, new T.Color());
          root.add(mesh);
        }
        const numbers = mesh.geometry.getAttribute("number") as T.InstancedBufferAttribute;
        let n = 0;
        items.forEach((item, id) => {
          if (!item?.shown || item.shape !== k) return;
          mesh!.setMatrixAt(n, matrix(item.at));
          mesh!.setColorAt(n, new T.Color(item.color));
          numbers.setX(n++, id);
        });
        mesh.count = n;
        mesh.instanceMatrix.needsUpdate = mesh.instanceColor!.needsUpdate = numbers.needsUpdate = true;
      });
    },
  };
}

function batch(look: Look): Way {
  const root = new T.BatchedMesh(most, 2400, 7200, look(batchIndirectIndex.toFloat()));
  const known: (Item | undefined)[] = [], ids: number[] = [], shown: T.BufferGeometry[] = [];
  root.castShadow = root.receiveShadow = true;
  return {
    root,
    show(items, shapes) {
      shapes.forEach((shape, k) => {
        if (shown[k] === shape) return;
        if (shown[k]) root.setGeometryAt(ids[k]!, shape);
        else ids[k] = root.addGeometry(shape, 600, 2400);
        shown[k] = shape;
      });
      items.forEach((item, id) => {
        if (known[id] && !item) root.deleteInstance(id);
        if (item) {
          if (!known[id]) check(root.addInstance(ids[item.shape]!) === id, "another number for the object");
          root.setGeometryIdAt(id, ids[item.shape]!);
          root.setMatrixAt(id, matrix(item.at));
          root.setColorAt(id, new T.Color(item.color));
          root.setVisibleAt(id, item.shown);
        }
        known[id] = item;
      });
    },
  };
}
const ways = { copies, batch };

const texture = (size: number, at: (x: number, y: number) => number[]) => {
  const data = new Uint8Array(4 * size * size);
  for (let i = 0; i < size * size; i++) data.set(at(i % size, Math.floor(i / size)), 4 * i);
  const t = new T.DataTexture(data, size, size);
  t.wrapS = t.wrapT = T.RepeatWrapping;
  t.magFilter = t.minFilter = T.LinearFilter;
  t.needsUpdate = true;
  return t;
};
const bumps = texture(32, (x, y) => { const h = 127 + 127 * Math.sin(x * Math.PI / 8) * Math.sin(y * Math.PI / 8); return [h, h, h, 255]; });
const holes = texture(16, (x, y) => [255, 220, 180, (x >> 2) + (y >> 2) & 1 ? 255 : 0]);
const dents = texture(16, (x, y) => [127 + 60 * Math.sin(x * Math.PI / 4), 127 + 60 * Math.sin(y * Math.PI / 4), 230, 255]);
const wave = (p: any, size = 0.12) => p.add(vec3(p.y.mul(6).add(phase).sin().mul(size), 0, p.x.mul(5).add(phase).cos().mul(size)));

const looks: Record<string, Look> = {
  "a displacement map": () => new T.MeshStandardNodeMaterial({ roughness: 0.6, displacementMap: bumps, displacementScale: 0.15, displacementBias: -0.05 }),
  "a wave": () => Object.assign(new T.MeshStandardNodeMaterial({ roughness: 0.4 }), { positionNode: wave(positionLocal) }),
  "both, and the number": id => {
    const m = new T.MeshStandardNodeMaterial({ roughness: 0.7, displacementMap: bumps, displacementScale: 0.1 });
    m.positionNode = wave(positionLocal, 0.05).add(vec3(0, id.mul(0.08), 0));
    m.colorNode = vec3(0.3, id.div(most), uv().x);
    return m;
  },
  "a vertexNode": () => Object.assign(new T.MeshStandardNodeMaterial({ roughness: 0.6 }), {
    vertexNode: cameraProjectionMatrix.mul(cameraViewMatrix).mul(modelWorldMatrix).mul(vec4(wave(positionLocal), 1)),
  }),
  "holes and dents": () => Object.assign(
    new T.MeshStandardNodeMaterial({ roughness: 0.7, map: holes, normalMap: dents, alphaTest: 0.5, side: T.DoubleSide }),
    { positionNode: wave(positionLocal) }),
  "a shadow of its own": () => Object.assign(new T.MeshStandardNodeMaterial({ roughness: 0.6 }), { castShadowPositionNode: wave(positionLocal, 0.3) }),
};

function room() {
  const scene = new T.Scene(), sun = new T.DirectionalLight(0xffffff, 3);
  scene.background = new T.Color(0x8fa8c0);
  const floor = new T.Mesh(new T.PlaneGeometry(16, 14), new T.MeshStandardMaterial({ color: 0xb8b8b8, roughness: 1 }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  const mirror = new T.Mesh(new T.BoxGeometry(9, 3.8, 0.1), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.02 }));
  mirror.position.set(0, 2, -3.4);
  sun.position.set(3, 6, 4);
  sun.castShadow = true;
  scene.add(floor, mirror, sun, new T.AmbientLight(0xffffff, 0.4));
  return scene;
}

async function edits(renderer: T.WebGPURenderer, camera: T.Camera) {
  const shapes: T.BufferGeometry[] = [new T.SphereGeometry(0.38, 24, 16), new T.BoxGeometry(0.6, 0.6, 0.6, 4, 4, 4), new T.ConeGeometry(0.4, 0.8, 24, 4)];
  const seen: Record<string, string[]> = {};
  for (const [way, make] of Object.entries(ways)) {
    const scene = room(), drawn = Object.values(looks).map(make), forms = shapes.slice();
    drawn.forEach(({ root }) => scene.add(root));
    const items: (Item | undefined)[][] = drawn.map((_, k) => {
      const x = 1.35 * k - 3.4;
      return [
        { shape: k % 3, at: [x, 0.7, 1, 0.4], color: 0xd84040, shown: true }, { shape: (k + 1) % 3, at: [x - 0.2, 0.7, -0.4], color: 0x40b050, shown: true },
        { shape: (k + 2) % 3, at: [x + 0.2, 0.7, -1.8, 0, 0.8], color: 0x4060d8, shown: true }, { shape: 1, at: [x, 2.6, 7], color: 0xffc040, shown: true },
      ];
    });
    const pass = createHybridPass(renderer, { rayScale: 1, reflectionSamples: 1, diffuseSamples: 1, aoSamples: 4, denoiser: "off" });
    const steps: (() => void)[] = [
      () => {},
      () => { for (const list of items) { list[1]!.at = [list[1]!.at[0], 1.5, -0.4, 1]; list[0]!.color = 0xffe040; } },
      () => { for (const list of items) { list[2]!.shown = false; list[0]!.shape = (list[0]!.shape + 1) % 3; } },
      () => { phase.value = 1.3; for (const list of items) { list[2]!.shown = true; list[1] = undefined; } },
      () => { for (const list of items) { list[1] = { shape: 0, at: [list[0]!.at[0], 1.6, 0, 1], color: 0x30b0b0, shown: true }; list.push({ ...list[0]!, at: [list[0]!.at[0], 2.6, -2] }); } },
      () => { forms[1] = new T.TorusGeometry(0.28, 0.12, 10, 20); },
      () => { for (const { root } of drawn) { root.position.set(0.1, 0.2, 0.3); root.rotation.y = 0.1; } },
    ];
    seen[way] = [];
    phase.value = 0;
    for (const [step, edit] of steps.entries()) {
      edit();
      drawn.forEach((objects, k) => objects.show(items[k]!, forms));
      await next();
      pass.render(scene, camera);
      const { stats } = pass;
      check(stats.active && !stats.skippedMeshes, `${way} ${step}: ${stats.rasterReason} ${stats.skippedMeshes}`);
      seen[way]!.push(`${stats.triangles} triangles`);
      shot(`${way}-${step}`);
      await next();
      pass.render(scene, camera);
      const { tlasBuilt, blasBuilds, deformedVertices } = pass.stats;
      check(!tlasBuilt && !blasBuilds && !deformedVertices, `${way} ${step} without an edit: ${tlasBuilt} ${blasBuilds} ${deformedVertices}`);
    }
    if (way === "batch") {
      // Only the camera sees them, and nothing is computed for that.
      for (const { root } of drawn) root.userData.threeRTTraced = false;
      phase.value = 0;
      await next();
      pass.render(scene, camera);
      check(!pass.stats.deformedVertices, `${pass.stats.deformedVertices} vertices that no ray meets`);
      await next();
    }
    pass.dispose();
  }
  check(seen.copies!.join() === seen.batch!.join(), JSON.stringify(seen));
}

/** With a program that moves nothing, every object has vertices of its own and looks as it does without one. */
async function still(renderer: T.WebGPURenderer, camera: T.Camera) {
  const materials = (): Material[] => [
    new T.MeshStandardNodeMaterial({ roughness: 0.2, transparent: true }), new T.MeshStandardNodeMaterial({ roughness: 0.6, vertexColors: true }),
    new T.MeshStandardNodeMaterial({ roughness: 0.7, map: holes, alphaTest: 0.5, side: T.DoubleSide, vertexColors: true }),
    new T.MeshStandardNodeMaterial({ roughness: 0.6, wireframe: true }), new T.MeshStandardNodeMaterial({ roughness: 0.5, flatShading: true }),
  ];
  const shapes = [new T.SphereGeometry(0.42, 16, 10), new T.BoxGeometry(0.7, 0.7, 0.7)];
  for (const shape of shapes) {
    const p = shape.getAttribute("position");
    shape.setAttribute("color", new T.Float32BufferAttribute(Array.from({ length: 3 * p.count }, (_, i) => 0.6 + p.array[i]!), 3));
  }
  for (const way of ["plain", "still"]) {
    const scene = room();
    materials().forEach((material, k) => {
      if (way === "still") material.positionNode = positionLocal;
      const root = new T.BatchedMesh(most, 600, 1800, material), ids = shapes.map(shape => root.addGeometry(shape));
      root.castShadow = root.receiveShadow = true;
      for (let i = 0; i < 4; i++) {
        const id = root.addInstance(ids[(i + k) % 2]!);
        root.setMatrixAt(id, matrix([1.6 * k - 3.2 + 0.2 * i, 0.8, 1 - 1.4 * i, 0.4 * i]));
        root.setColorAt(id, new T.Vector4(1 - 0.2 * i, 0.4 + 0.2 * i, 0.5, 0.25 + 0.25 * i));
      }
      root.setVisibleAt(2, k !== 4);
      scene.add(root);
    });
    const pass = createHybridPass(renderer, {
      rayScale: 1, reflectionSamples: 1, diffuseSamples: 0, aoSamples: 0, maxTransparentLayers: 6, denoiser: "off",
    });
    await next();
    pass.render(scene, camera);
    check(pass.stats.active && !pass.stats.skippedMeshes, `${way}: ${pass.stats.rasterReason} ${pass.stats.skippedMeshes}`);
    shot(way);
    await next();
    pass.dispose();
  }
}

/** While everything moves, the light of the last frames has to follow each vertex. */
async function motion(renderer: T.WebGPURenderer, camera: T.Camera) {
  const shapes = [new T.BoxGeometry(1, 1, 1, 4, 4, 4), new T.SphereGeometry(0.55, 24, 16)];
  for (const [way, make] of Object.entries(ways)) {
    const scene = room(), objects = make(() => Object.assign(new T.MeshStandardNodeMaterial({ roughness: 0.8 }), { positionNode: wave(positionLocal, 0.2) }));
    scene.add(objects.root);
    const pass = createHybridPass(renderer, { rayScale: 1, reflectionSamples: 0, diffuseSamples: 1, aoSamples: 1, aoRadius: 2, denoiser: "temporal" });
    for (let frame = 0; frame < 24; frame++) {
      phase.value = 0.12 * frame;
      objects.show(Array.from({ length: 12 }, (_, i) => ({
        shape: i % 2, color: 0xffffff, shown: true,
        at: [(i % 4) * 1.5 - 2.25 + (i % 2 ? 1 : -1) * (0.02 * frame - 0.24), 0.7 + 0.3 * (i >> 2), 1.4 * (i >> 2) - 1.6, 0.02 * frame, 0.9],
      })), shapes);
      await next();
      pass.render(scene, camera);
    }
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
  camera.lookAt(0, 1, -1);
  // The first draw would do it, after the vertices of the first frame.
  camera.coordinateSystem = renderer.coordinateSystem;
  camera.updateProjectionMatrix();
  await edits(renderer, camera);
  await still(renderer, camera);
  await motion(renderer, camera);
  console.log("batched vertices checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
