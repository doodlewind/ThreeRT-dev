// The camera's draw starts with the depth that the G-buffer has found. A surface that the two passes put at different
// depths, or that only one of them draws, would then be a hole that shows the background. Every picture is drawn a second
// time with a render callback on the scene, which does without the seed. Both have to be the same to the bit.
import * as T from "three/webgpu";
import { Discard, Fn, float, instanceIndex, normalLocal, positionLocal, sin, uniform, uv, vec3, vec4 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code:number):void; shot(path:string):void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

const lit = (color: number, more: T.MeshStandardMaterialParameters = {}) => new T.MeshStandardMaterial({ color, ...more });
const at = <O extends T.Object3D>(object: O, x: number, y: number, z: number, turn = 0) => {
  object.position.set(x, y, z);
  object.rotation.set(turn * 0.7, turn, turn * 0.3);
  return object;
};

/** Long thin triangles, far from the origin of the object, seen at any angle. */
function ribbons(count: number) {
  const points: number[] = [];
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < count; i++) {
    const a = new T.Vector3(random() * 60 - 30, random() * 8 + 990, random() * -90);
    for (const spread of [0, 0.3, 9]) points.push(a.x + (random() - 0.5) * spread, a.y + (random() - 0.5) * spread, a.z + (random() - 0.5) * spread);
  }
  const g = new T.BufferGeometry();
  g.setAttribute("position", new T.Float32BufferAttribute(points, 3));
  g.computeVertexNormals();
  return g;
}

/** Everything that both passes draw alike. */
function kinds() {
  const box = new T.BoxGeometry(), ball = new T.SphereGeometry(0.6, 48, 32), objects: T.Object3D[] = [];
  const strips = new T.Mesh(ribbons(4000), lit(0x9a8866, { side: T.DoubleSide }));
  strips.position.y = -992;
  const mirrored = at(new T.Mesh(ball, lit(0xcc4433)), -4, 1, -3, 1);
  mirrored.scale.set(-1.3, 0.8, 2);

  const copies = new T.InstancedMesh(box, lit(0x4488cc), 400), m = new T.Matrix4();
  for (let i = 0; i < 400; i++) copies.setMatrixAt(i, m.makeRotationY(i).setPosition((i % 20) * 1.4 - 14, Math.sin(i) * 2, -8 - Math.floor(i / 20) * 1.5));
  const batch = new T.BatchedMesh(8, 2000, 8000, lit(0x77aa33));
  const shape = batch.addGeometry(new T.TorusKnotGeometry(0.4, 0.12, 48, 6));
  for (let i = 0; i < 8; i++) batch.setMatrixAt(batch.addInstance(shape), m.makeRotationX(i).setPosition(i - 4, 2.4, -4));

  const skinned = new T.CylinderGeometry(0.3, 0.3, 2, 24, 24), { count } = skinned.attributes.position;
  const weights = new Float32Array(4 * count), bones = new Uint16Array(4 * count);
  for (let i = 0; i < count; i++) {
    const t = skinned.attributes.position.getY(i) / 2 + 0.5;
    bones[4 * i + 1] = 1;
    weights.set([1 - t, t], 4 * i);
  }
  skinned.setAttribute("skinIndex", new T.Uint16BufferAttribute(bones, 4));
  skinned.setAttribute("skinWeight", new T.Float32BufferAttribute(weights, 4));
  const rig = new T.SkinnedMesh(skinned, lit(0x30c060)), joints = [new T.Bone(), new T.Bone()];
  rig.add(joints[0].add(joints[1]));
  rig.updateMatrixWorld();
  rig.bind(new T.Skeleton(joints));
  joints[1].rotation.z = 0.7;

  const morphed = ball.clone(), moved = morphed.attributes.position.clone();
  for (let i = 0; i < moved.count; i++) moved.setX(i, moved.getX(i) * 1.7);
  morphed.morphAttributes.position = [moved];
  const morph = new T.Mesh(morphed, lit(0x3060c0));
  morph.updateMorphTargets();
  morph.morphTargetInfluences![0] = 0.5;

  const placed = new T.MeshStandardNodeMaterial();
  placed.positionNode = positionLocal.add(normalLocal.mul(sin(positionLocal.y.mul(9)).mul(uniform(0.12))));
  placed.colorNode = vec3(0.7, uv().x, 0.1);
  const swarm = new T.MeshStandardNodeMaterial({ color: 0xaa66cc });
  swarm.positionNode = positionLocal.mul(0.4).add(vec3(instanceIndex.toFloat().mul(0.5), sin(instanceIndex.toFloat()), 0));

  const picture = new Uint8Array(4 * 64 * 64).map((_, i) => i % 4 < 3 ? 160 : 127 + 128 * Math.sin((i >> 2) * 0.37) * Math.cos((i >> 8) * 0.9));
  const leaves = new T.DataTexture(picture, 64, 64);
  leaves.magFilter = leaves.minFilter = T.LinearFilter;
  leaves.needsUpdate = true;
  const sheet = new T.PlaneGeometry(2, 2, 3, 3), both = { side: T.DoubleSide };
  const mask = new T.MeshStandardNodeMaterial({ color: 0xffcc55, ...both });
  mask.maskNode = sin(uv().x.mul(40)).greaterThan(uniform(0.2));
  const holes = new T.MeshStandardNodeMaterial(both);
  holes.colorNode = Fn(() => {
    Discard(uv().sub(0.5).length().lessThan(0.3));
    return vec3(0.1, 0.6, 0.7);
  })();
  const marks = (offset: number) => ({ polygonOffset: true, polygonOffsetFactor: offset, polygonOffsetUnits: 4 * offset });
  const parts = box.clone();

  objects.push(strips, mirrored, copies, batch, at(rig, -2.6, 0, -2, 0.4), at(morph, 2.6, 0, -2),
    at(new T.Mesh(ball, placed), 1.2, -0.4, -1.4, 0.3), at(new T.InstancedMesh(box, swarm, 7), -1.5, 1.2, -2.2),
    at(new T.Mesh(sheet, lit(0x66bb44, { map: leaves, alphaTest: 0.5, ...both })), 0.4, 0.9, -1.2, 0.8),
    at(new T.Mesh(sheet, lit(0xbb6644, { alphaMap: leaves, alphaHash: true, opacity: 0.8, ...both })), -0.9, -0.8, -1.8, -0.6),
    at(new T.Mesh(sheet, mask), 3.4, 1.2, -3, 0.5), at(new T.Mesh(sheet, holes), -3.4, -1, -3, -0.5),
    at(new T.Mesh(parts, parts.groups.map((_, i) => lit(0x202020 * (i + 1), { flatShading: i % 2 > 0 }))), 0, 1.9, -2.6, 1),
    at(new T.Mesh(ball, lit(0xffffff, { wireframe: true })), 1.9, 1.3, -1.6),
    at(new T.Mesh(ball, lit(0x994499, { side: T.BackSide })), -1.9, -1.2, -1.6),
    at(new T.Mesh(box, lit(0x222222)), 0.9, -1.4, -1.8, 0.5), at(new T.Mesh(box, lit(0xeeee44, marks(-1))), 0.9, -1.4, -1.8, 0.5),
    at(new T.Mesh(box, lit(0x3344ff, { transparent: true, opacity: 0.4 })), -0.3, -0.2, -0.9, 0.9),
    at(new T.Mesh(ball, new T.MeshPhysicalMaterial({ transmission: 1, roughness: 0.1 })), 0.3, 0.2, -0.8),
    // The last to be drawn, over all others.
    Object.assign(at(new T.Mesh(box, lit(0xff8800, { depthTest: false })), -3.6, 2, -6, 0.2), { renderOrder: 3 }));
  const cut = new T.ClippingGroup();
  cut.clippingPlanes = [new T.Plane(new T.Vector3(0, 1, 0), 0.7)];
  cut.add(at(new T.Mesh(ball, lit(0xaaaaaa, both)), 3.2, -0.9, -2.2));
  objects.push(cut);
  return objects;
}

/** Something that only one pass draws, or that they draw at different depths, in front of what would then be missing. */
const oddities: Record<string, () => T.Object3D> = {
  "colour": () => new T.Mesh(new T.BoxGeometry(), lit(0xffffff, { colorWrite: false })).translateZ(-0.5),
  "offset": () => new T.Mesh(new T.PlaneGeometry(3, 3).rotateY(1.2), lit(0xffffff, { side: T.DoubleSide, polygonOffset: true, polygonOffsetFactor: 3, polygonOffsetUnits: 5 })),
  "stencil": () => new T.Mesh(new T.BoxGeometry(), lit(0xffffff, { stencilWrite: true, stencilFunc: T.NeverStencilFunc })),
  "blend": () => new T.Mesh(new T.BoxGeometry(), lit(0x332200, { blending: T.AdditiveBlending })),
  "hidden": () => new T.Mesh(new T.BoxGeometry(), lit(0xffffff, { depthFunc: T.GreaterDepth })),
  "callback": () => {
    // It follows something, and only the camera hears of it.
    const mesh = new T.Mesh(new T.BoxGeometry(), lit(0xffffff));
    mesh.onBeforeRender = () => {
      mesh.position.z = mesh.position.z ? 0 : -4;
      mesh.updateMatrixWorld();
    };
    return mesh;
  },
  "output": () => {
    const m = new T.MeshStandardNodeMaterial();
    m.outputNode = Fn(() => {
      Discard(uv().x.greaterThan(0.5));
      return vec4(1, float(0.5), 0, 1);
    })();
    return new T.Mesh(new T.BoxGeometry(), m);
  },
  "glow": () => {
    const m = new T.MeshStandardNodeMaterial();
    m.emissiveNode = Fn(() => {
      Discard(uv().x.greaterThan(0.5));
      return vec3(0.2, 0.1, 0);
    })();
    return new T.Mesh(new T.BoxGeometry(), m);
  },
  "bundle": () => new T.BundleGroup().add(new T.Mesh(new T.BoxGeometry(), lit(0xffffff, { colorWrite: false }))) as T.BundleGroup,
};

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false, stencil: true });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const debug = renderer.debug as unknown as { onNodeBuilderCreated: ((b: unknown, o: { material: T.Material }) => void) | null };
  let seeds = 0;
  debug.onNodeBuilderCreated = (_, { material }) => { if (material.name === "ThreeRT depth seed") seeds++; };
  const camera = new T.PerspectiveCamera(60, innerWidth / innerHeight, 0.1, 1000);

  async function twice(name: string, scene: T.Scene, frames: number, look: (i: number) => void) {
    for (const seeded of [true, false]) {
      seeds = 0;
      scene.onAfterRender = seeded ? T.Object3D.prototype.onAfterRender : () => {};
      const pass = createHybridPass(renderer, { aoSamples: 1, denoiser: "off", reflectionSamples: 1 });
      for (let i = 0; i < frames; i++) {
        await next();
        pass.resetHistory();
        look(i);
        pass.render(scene, camera);
        const { active, skippedMeshes, depthReused } = pass.stats;
        check(active && !skippedMeshes && depthReused === (seeded && name === "all"), name + " " + JSON.stringify(pass.stats));
        __native.sys.shot(`${__THREERT_SHOT_DIR__}/seed-${name}${frames > 1 ? i : ""}${seeded ? "" : "-without"}.png`);
      }
      await next();
      pass.dispose();
      console.log(`${name}: ${seeds} seeds`);
      if (seeded === (name === "all")) check(!!seeds === seeded, name + ": seed " + seeded);
      else if (!seeded) check(!seeds, name + ": seeded with a callback");
    }
  }

  const sun = new T.DirectionalLight(0xffffff, 3);
  sun.position.set(3, 6, 4);
  const scene = new T.Scene().add(sun, new T.HemisphereLight(0xffffff, 0x404040, 1), ...kinds());
  scene.background = new T.Color(1, 0, 1);
  // As an upscaler moves it, and from near to far.
  await twice("all", scene, 12, i => {
    camera.position.set(Math.sin(i * 1.7) * 2, Math.cos(i * 2.3) * 0.9, 3 - i * 0.35);
    camera.rotation.set(0, Math.sin(i) * 0.25, 0);
    camera.setViewOffset(innerWidth, innerHeight, ((i * 0.618) % 1) - 0.5, ((i * 0.414) % 1) - 0.5, innerWidth, innerHeight);
  });
  camera.clearViewOffset();
  camera.position.set(0.6, 0.7, 3);
  camera.lookAt(0, 0, 0);
  const wall = new T.Mesh(new T.PlaneGeometry(8, 6), lit(0x40a0ff));
  wall.position.z = -2;
  // Drawn before the odd one, which would cover it.
  wall.renderOrder = -1;
  for (const [name, make] of Object.entries(oddities)) {
    const odd = new T.Scene().add(sun.clone(), wall.clone(), make());
    odd.background = scene.background;
    await twice(name, odd, 2, () => {});
  }
  debug.onNodeBuilderCreated = null;
  await next();
  console.log("depth seed checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
