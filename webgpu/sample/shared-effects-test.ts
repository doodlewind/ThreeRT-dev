// Effects behind the camera in a mirror, twice: in the ray structures that they share, and each in its own, which a
// color from the object's matrix asks for. The pictures must be the same while effects move, rest, grow, come and leave.
/// <reference types="@webgpu/types" />
import * as T from "three/webgpu";
import { float, instancedBufferAttribute, instanceIndex, modelWorldMatrix, positionGeometry, uniform, uv, vec2, vec3, vec4 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { shot(path: string): void; exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, reason: string): asserts ok { if (!ok) throw Error(reason); }

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const camera = new T.OrthographicCamera(-4, 4, 2.5, -2.5, 0.1, 20);
  camera.position.z = 2;
  const mirror = new T.Mesh(new T.PlaneGeometry(9, 6), new T.MeshStandardNodeMaterial({ metalness: 1, roughness: 0.02 }));
  const blend = { transparent: true, depthWrite: false, blending: T.AdditiveBlending, side: T.DoubleSide } as const;

  for (const way of ["shared", "apart"]) {
    const scene = new T.Scene(), group = new T.Group(), phase = uniform(0), turn = uniform(0);
    scene.background = new T.Color(0);
    group.position.z = 4;
    scene.add(mirror, group);
    const tint = (color: T.Node<"vec3">) => (way === "apart" ? color.add(modelWorldMatrix.mul(vec4(0)).xyz) : color) as T.Node<"vec3">;
    const sprites = (count: number, place: T.Node<"vec3">, color: T.Node<"vec3">) => {
      const m = new T.SpriteNodeMaterial(blend);
      m.positionNode = place;
      m.scaleNode = vec2(0.7, 0.4);
      m.colorNode = tint(color);
      const o = new T.Sprite(m);
      o.count = count;
      o.frustumCulled = false;
      group.add(o);
      return o;
    };
    // Its places are on the CPU, below an object that turns and stretches them.
    const places = new T.InstancedBufferAttribute(new Float32Array(Array.from({ length: 20 }, (_, i) => [i % 5 - 2, Math.floor(i / 5) - 1.5, 0]).flat()), 3);
    const ring = sprites(12, instancedBufferAttribute(places, "vec3") as T.Node<"vec3">, vec3(uv(), 0.3));
    ring.rotation.z = 0.4;
    ring.scale.set(1.3, 0.8, 1);
    ring.position.set(-1, 0.3, 0.2);
    const index = float(instanceIndex);
    const swarm = sprites(15, vec3(index.mul(0.5).sub(3.5), index.add(phase).sin(), index.mul(0.01)), vec3(0.2, 0.3, index.mul(0.06)));
    // All rays meet it, which takes another instance mask.
    const marked = sprites(4, vec3(index.mul(1.9).sub(3), -1.6, 0), vec3(0.5, 0.1, 0.4));
    marked.userData.threeRTEffect = true;
    const dots = new T.PointsNodeMaterial({ ...blend, sizeAttenuation: false });
    dots.colorNode = tint(vec3(0.1, 0.6, 0.2));
    dots.size = 12;
    const points = new T.Points(new T.BufferGeometry().setAttribute("position", new T.Float32BufferAttribute(
      Array.from({ length: 30 }, (_, i) => [Math.cos(i) * 2, Math.sin(i) * 1.5, 0.3]).flat(), 3)), dots);
    group.add(points);
    // Copies of a mesh share a structure where the world is their own space, and have one each elsewhere.
    const copies = (x: number) => {
      const m = new T.MeshBasicNodeMaterial(blend);
      m.positionNode = positionGeometry.add(vec3(index.mul(0.8).add(x), turn.sin(), 3.5));
      m.colorNode = tint(vec3(0.4, 0.4, 0.1));
      const o = new T.Mesh(new T.CircleGeometry(0.3, 5), m);
      o.count = 4;
      o.frustumCulled = false;
      scene.add(o);
      return o;
    };
    copies(-3);
    const moved = copies(0);
    moved.position.set(0.5, 1, 0.3);

    const pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, reflectionSamples: 1, reflectionMode: "hardware",
      denoiser: "off", upscaler: "off", renderScale: 1, rayScale: 1, diagnostics: true });
    await pass.compileAsync(scene, camera);
    /** `structures`: how many the shared effects have, and how many are built in the last frame. */
    const frames = async (step: string, count: number, structures: number, builds: number, each?: () => void) => {
      for (let i = 0; i < count; i++) {
        await next();
        each?.();
        pass.render(scene, camera);
      }
      const s = pass.stats, effects = group.children.length + 2, own = way === "apart" ? effects : structures;
      console.log(way, step, s.instances, s.particleBatches, s.blasBuilds, s.computedParticles);
      check(s.active && !s.skippedMeshes && !s.fallbackMaterials && s.particleBatches === effects && s.instances === own + 1,
        `${way} ${step} ` + JSON.stringify([s, pass.diagnostics]));
      check(way === "apart" || s.blasBuilds === builds, `${way} ${step}: ${s.blasBuilds} structures were built`);
      check(builds || (!s.blasBuilds && !s.tlasBuilt && !s.computedParticles), `${way} ${step}: built again without a change`);
      __native.sys.shot(`${__THREERT_SHOT_DIR__}/effects-${way}-${step}.png`);
    };
    // What only reflections meet, what all rays meet, and the copies below a transform.
    await frames("first", 3, 3, 0);
    await frames("moved", 1, 3, 1, () => { ring.position.x += 0.7; });
    // After a while the others are no longer built with the one that moves.
    await frames("rested", 40, 4, 1, () => { phase.value += 0.05; });
    await frames("turned", 1, 4, 2, () => { phase.value += 0.05; ring.rotation.z = 1; });
    await frames("grown", 1, 4, 1, () => { phase.value += 0.05; ring.count = 20; });
    await frames("left", 1, 4, 2, () => { phase.value += 0.05; group.remove(points); });
    // The last one that rested moves as well.
    await frames("faded", 1, 3, 2, () => { phase.value += 0.05; swarm.count = 3; turn.value = 1; });
    await frames("quiet", 40, 3, 0);
    await frames("aside", 1, 3, 3, () => { camera.position.x = 0.4; });
    camera.position.x = 0;
    await next();
    pass.dispose();
    scene.remove(mirror);
  }
  console.log("shared effect checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
