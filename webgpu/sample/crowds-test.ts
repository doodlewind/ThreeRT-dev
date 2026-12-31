// More copies than rays can meet: those that look largest are in the ray scene, and the camera draws all. The picture is
// that of meshes split by hand, of which rays meet only the near ones: with a color and a value for each copy, with several
// materials, with copies that move, come near and leave, and with a mirror below them.
import * as T from "three/webgpu";
import { attribute } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

const FRAMES = 60, COUNT = 1200;
/** Every third copy stands near the camera, so that no copy has the number of its place. Some of them leave, and others come
 * to where those were. */
const near = (i: number, frame: number) => i % 3 === 0 ? i % 30 > 0 || frame < FRAMES / 3 : i % 30 === 1 && frame >= FRAMES / 3;
/** These never rest while they are near. */
const restless = (i: number) => i % 9 === 0 || i % 30 === 1;
type Kind = "crowd" | "split" | "untraced";

function field(kind: Kind) {
  const scene = new T.Scene(), all: { mesh: T.InstancedMesh; traced?: boolean; row: number }[] = [];
  scene.background = new T.Color(0x9fb4c8);
  const ground = new T.Mesh(new T.PlaneGeometry(400, 400).rotateX(-Math.PI / 2), new T.MeshStandardMaterial({ color: 0xb0b0b0, metalness: 1, roughness: 0.02 }));
  ground.position.z = -100;
  const wall = new T.Mesh(new T.BoxGeometry(16, 5, 0.5), new T.MeshStandardMaterial({ color: 0xd8d8d0 }));
  wall.position.set(0, 2.5, -13);
  const sun = new T.DirectionalLight(0xffffff, 3);
  sun.position.set(4, 5, 6);
  sun.castShadow = ground.receiveShadow = wall.receiveShadow = true;
  scene.add(ground, wall, sun, new T.AmbientLight(0xffffff, 0.7));
  const color = new T.Color();
  const add = (geometry: T.BufferGeometry, material: T.Material | T.Material[], row: number, tinted = false) => {
    for (const traced of kind === "split" ? [true, false] : [undefined]) {
      const mesh = new T.InstancedMesh(geometry, material, COUNT);
      if (tinted) for (let i = 0; i < COUNT; i++) mesh.setColorAt(i, color.setHSL(i * 0.617 % 1, 0.9, 0.5));
      mesh.castShadow = mesh.receiveShadow = true;
      if (traced === false || kind === "untraced") mesh.userData.threeRTTraced = false;
      all.push({ mesh, traced, row });
      scene.add(mesh);
    }
  };
  const ball = new T.SphereGeometry(0.22, 16, 12), knot = new T.TorusKnotGeometry(0.16, 0.06, 32, 6);
  add(ball, new T.MeshStandardMaterial({ roughness: 0.6 }), 0, true);
  const tones = new Float32Array(3 * COUNT);
  for (let i = 0; i < COUNT; i++) color.setHSL(i * 0.37 % 1, 0.9, 0.5).toArray(tones, 3 * i);
  knot.setAttribute("tone", new T.InstancedBufferAttribute(tones, 3));
  const toned = new T.MeshStandardNodeMaterial({ roughness: 0.6 });
  toned.colorNode = attribute("tone", "vec3");
  add(knot, toned, 1);
  const sides = [0xd04040, 0x40a040, 0x4050d0, 0xd0b040, 0x9040b0, 0x40b0b0].map(c => new T.MeshStandardMaterial({ color: c, roughness: 0.6 }));
  add(new T.BoxGeometry(0.36, 0.36, 0.36), sides, 2);

  const place = new T.Matrix4(), turn = new T.Quaternion(), up = new T.Vector3(0, 1, 0), at = new T.Vector3(), one = new T.Vector3(1, 1, 1);
  const move = (frame: number) => {
    for (const { mesh, traced, row } of all) {
      const { instanceMatrix } = mesh;
      for (let i = 0; i < COUNT; i++) {
        const here = near(i, frame), k = Math.floor(i / 3);
        const moves = here && restless(i) && frame < FRAMES - 8;
        if (frame && !moves && here === near(i, frame - 1) && frame !== FRAMES - 8) continue;
        const x = (k % 25 - 12) * 0.6 + row * 0.2, z = -2 - Math.floor(k / 25) * 0.6 - row * 0.2;
        const t = Math.min(frame, FRAMES - 8) * 0.1;
        if (here) at.set(x, 0.5 + 0.25 * row + (restless(i) ? 0.2 * Math.sin(t + i) : 0), z);
        else at.set((i % 40 - 20) * 1.5, 1.5, -130 - Math.floor(i / 40) * 1.2 - row);
        place.compose(at, turn.setFromAxisAngle(up, i * 0.7 + (restless(i) ? t : 0)), one);
        if (traced !== undefined && traced !== here) place.makeScale(0, 0, 0);
        mesh.setMatrixAt(i, place);
        // One of them says where it was written.
        if (frame && row === 1) instanceMatrix.addUpdateRange(16 * i, 16);
        instanceMatrix.needsUpdate = true;
      }
    }
  };
  return { scene, move, all };
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  for (const kind of ["split", "crowd", "untraced"] as Kind[]) {
    const { scene, move, all } = field(kind), camera = new T.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 400);
    // Room for the near ones, the ground and the wall, and for none of the others: they come cell by cell.
    const maxRayInstances = kind !== "split" ? Math.ceil((COUNT + 90) * 16 / 15) : undefined;
    // Without the radiance cache: the order in which rays reach it differs from run to run.
    const pass = createHybridPass(renderer, { denoiser: "temporal", shadowSamples: 1, aoSamples: 1, reflectionSamples: 1, radianceCache: false, maxRayInstances });
    for (let i = 0; i < FRAMES; i++) {
      await next();
      move(i);
      camera.position.set(Math.min(i, 24) * 0.02, 1.7, 1);
      camera.lookAt(0, 0.4, -6);
      pass.render(scene, camera);
      // Just after two have changed places, and while others move.
      if (i === FRAMES * 2 / 3) {
        // Those near the camera have a motion of their own, whether rays meet them or not.
        // One for each material.
        const { movingInstances } = pass.stats, materials = all.flatMap(({ mesh, traced }) => traced === false ? [] : mesh.material);
        const moving = materials.length * Array.from({ length: COUNT }, (_, k) => near(k, i) && restless(k)).filter(Boolean).length;
        check(movingInstances === moving, `${kind}: ${movingInstances} of ${moving} instances move`);
      }
      if (i === FRAMES / 3 + 1 || i === FRAMES * 2 / 3) __native.sys.shot(`${__THREERT_SHOT_DIR__}/crowds-${kind}-${i}.png`);
    }
    const { active, rasterReason, instances, skippedCopies } = pass.stats;
    console.log(kind, JSON.stringify({ active, rasterReason, instances, skippedCopies }));
    check(active && skippedCopies === (kind === "crowd" ? 2 * COUNT : 0), `${kind}: ${skippedCopies} left out`);
    check(instances === (kind === "untraced" ? 2 : COUNT + 2), `${kind}: ${instances} instances`);
    __native.sys.shot(`${__THREERT_SHOT_DIR__}/crowds-${kind}.png`);
    await next();
    await next();
    if (kind === "crowd") {
      // The camera flies to the others, and they come in.
      for (let i = 0; i < 40; i++) {
        await next();
        camera.position.set(0, 1.7, 1 - 3 * i);
        camera.lookAt(0, 0.4, -6 - 3 * i);
        pass.render(scene, camera);
      }
      check(pass.stats.skippedCopies < 3 * COUNT, "nobody is in");
      // With few copies there is room for all.
      for (const { mesh } of all) mesh.count = 200;
      for (let i = 0; i < 3; i++) { await next(); pass.render(scene, camera); }
      check(pass.stats.active && pass.stats.skippedCopies === 0 && pass.stats.instances === 602, JSON.stringify(pass.stats));
    }
    pass.dispose();
  }
  console.log("crowd checks passed");
  __native.sys.exit(0);
}

main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
