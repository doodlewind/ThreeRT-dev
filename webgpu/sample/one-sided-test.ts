// Rays see of a surface what the camera would. Everything visible here stands in front of a row of panels. Panels that
// turn their hidden side to it leave no trace in reflections, occlusion or indirect light, as if they were not there.
// Those that turn the other side to it look as if they had both.
import * as T from "three/webgpu";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

/** One panel of every kind that rays meet. `towards` is whether the side that is drawn faces the viewer. */
function panels(towards: boolean, both: boolean) {
  const group = new T.Group();
  const plane = new T.PlaneGeometry(1.1, 1.6), turned = plane.clone().rotateY(Math.PI);
  const front = towards ? plane : turned, back = towards ? turned : plane;
  const material = (color: number, side: T.Side, more = {}) =>
    new T.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.4, side: both ? T.DoubleSide : side, ...more });
  let x = -4.2;
  const place = <O extends T.Object3D>(o: O) => {
    o.position.x += x;
    x += 1.2;
    group.add(o);
    return o;
  };
  place(new T.Mesh(front, material(0xd84040, T.FrontSide)));
  place(new T.Mesh(back, material(0x40a050, T.BackSide)));
  // Flat, so the mirror only changes which side is which.
  place(new T.Mesh(back, material(0x3060d0, T.FrontSide))).scale.z = -1;
  const copies = place(new T.InstancedMesh(back, material(0xe0a030, T.BackSide), 2));
  copies.setMatrixAt(0, new T.Matrix4().makeScale(1, 0.45, 1).setPosition(0, 0.45, 0));
  copies.setMatrixAt(1, new T.Matrix4().makeScale(1, 0.45, 1).setPosition(0, -0.45, 0));
  const several = new T.PlaneGeometry(1.1, 1.6, 1, 2);
  if (!towards) several.rotateY(Math.PI);
  several.clearGroups();
  several.addGroup(0, 6, 0);
  several.addGroup(6, 6, 1);
  place(new T.Mesh(several, [material(0xa050c0, T.FrontSide), material(0x50c0c0, T.FrontSide)]));
  const holes = new T.DataTexture(new Uint8Array([255, 255, 255, 255, 255, 255, 255, 0, 255, 255, 255, 0, 255, 255, 255, 255]), 2, 2);
  holes.needsUpdate = true;
  place(new T.Mesh(front, material(0xd0d050, T.FrontSide, { map: holes, alphaTest: 0.5 })));
  const morphing = back.clone();
  morphing.morphAttributes.position = [back.getAttribute("position").clone().applyMatrix4(new T.Matrix4().makeScale(1, 0.6, 1))];
  place(new T.Mesh(morphing, material(0xe07090, T.BackSide))).morphTargetInfluences![0] = 0.5;
  const batch = place(new T.BatchedMesh(1, 8, 12, material(0x90b0f0, T.FrontSide)));
  batch.addInstance(batch.addGeometry(front));
  group.position.set(0, 1, -0.4);
  return group;
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const camera = new T.PerspectiveCamera(42, innerWidth / innerHeight, 0.1, 100);
  camera.position.set(0, 3.4, 7.4);
  camera.lookAt(0, 0.1, 1.2);
  const runs: Record<string, HybridOptions> = {
    // The hits are shaded in the pass that finds them, or later in order of their materials.
    mirror: { reflectionSamples: 1, radianceCache: false, materialBinning: false },
    queue: { reflectionSamples: 1, radianceCache: false, materialBinning: true },
    occlusion: { diffuseSamples: 0, reflectionSamples: 0, aoSamples: 8, aoRadius: 2 },
    coarse: { diffuseSamples: 0, reflectionSamples: 0, aoSamples: 8, aoRadius: 2, interleavedAO: true },
    probes: { reflectionSamples: 0 },
  };
  for (const [name, options] of Object.entries(runs)) {
    const pictures: Record<string, T.Object3D | undefined> = {
      none: undefined, hidden: panels(false, false), shown: panels(true, false), both: panels(true, true),
    };
    for (const [state, row] of Object.entries(pictures)) {
      const scene = new T.Scene();
      scene.background = new T.Color(0x8fa8c0);
      const floor = new T.Mesh(new T.PlaneGeometry(11, 5), options.reflectionSamples
        ? new T.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0 })
        : new T.MeshStandardMaterial({ color: 0xc8c8c8 }));
      floor.rotation.x = -Math.PI / 2;
      floor.position.z = 2.5;
      const ball = new T.Mesh(new T.SphereGeometry(0.6, 48, 24), new T.MeshStandardMaterial({ color: 0xc0c0c0, roughness: 0.6 }));
      ball.position.set(0.6, 0.6, 2.2);
      const sun = new T.DirectionalLight(0xffffff, 2);
      sun.position.set(1, 4, 5);
      sun.castShadow = ball.castShadow = ball.receiveShadow = floor.receiveShadow = true;
      scene.add(floor, ball, sun, new T.AmbientLight(0xffffff, 0.8));
      if (row) scene.add(row);
      const pass = createHybridPass(renderer, { diffuseSamples: 1, denoiser: "temporal", ...options });
      for (let i = 0; i < 24; i++) { await next(); pass.render(scene, camera); }
      const { active, screenProbes, materialBinning, interleavedAO, instances } = pass.stats;
      check(active && instances === (row ? 11 : 2) && screenProbes === (name === "probes") &&
        materialBinning === (name === "queue" || name === "probes") && interleavedAO === (name === "coarse"),
        `${name} ${state} ${JSON.stringify({ active, screenProbes, materialBinning, interleavedAO, instances })}`);
      __native.sys.shot(`${__THREERT_SHOT_DIR__}/sides-${name}-${state}.png`);
      await next();
      await next();
      pass.dispose();
    }
  }
  console.log("one-sided checks passed");
  __native.sys.exit(0);
}

main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
