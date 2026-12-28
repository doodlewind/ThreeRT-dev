// Effects behind the camera without a word in `userData`: a mirror on the left shows them, and the matte wall on the
// right takes no light from them unless the pass or the effect asks for it.
/// <reference types="@webgpu/types" />
import * as T from "three/webgpu";
import { cameraProjectionMatrix, cameraViewMatrix, float, instanceIndex, positionGeometry, vec3, vec4 } from "three/tsl";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";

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
  const scene = new T.Scene();
  scene.background = new T.Color(0);
  const half = new T.PlaneGeometry(4, 6);
  const mirror = new T.Mesh(half, new T.MeshStandardNodeMaterial({ metalness: 1, roughness: 0.02 }));
  const wall = new T.Mesh(half, new T.MeshLambertNodeMaterial());
  mirror.position.x = -2;
  wall.position.x = 2;
  scene.add(mirror, wall);

  const blend = { transparent: true, depthWrite: false, blending: T.AdditiveBlending, side: T.DoubleSide } as const;
  const fire = vec3(9, 4, 1.5), place = vec3(instanceIndex.mod(8).toFloat().sub(3.5), instanceIndex.div(8).toFloat().sub(1.5), 0);
  const sprites = (count: number) => {
    const m = new T.SpriteNodeMaterial(blend);
    m.positionNode = place;
    m.scaleNode = float(0.7);
    m.colorNode = fire;
    const o = new T.Sprite(m);
    o.count = count;
    return o;
  };
  const grid = (count: number, at: (i: number) => number[]) =>
    new T.BufferGeometry().setAttribute("position", new T.Float32BufferAttribute(Array.from({ length: count }, (_, i) => at(i)).flat(), 3));
  const kinds: Record<string, () => T.Object3D> = {
    sprites: () => sprites(32),
    points: () => new T.Points(grid(120 * 80, i => [(i % 120) / 15 - 4, Math.floor(i / 120) / 20 - 2, 0]), new T.PointsNodeMaterial({ ...blend, color: new T.Color(60, 30, 10) })),
    lines: () => new T.LineSegments(grid(800, i => [i % 2 ? 4 : -4, (i >> 1) / 100 - 2, 0]), new T.LineBasicNodeMaterial({ ...blend, color: new T.Color(60, 30, 10) })),
    mesh: () => new T.Mesh(new T.PlaneGeometry(7, 3), new T.MeshBasicMaterial({ ...blend, color: new T.Color(6, 3, 1) })),
    copies() {
      const m = new T.MeshBasicNodeMaterial({ ...blend, blending: T.NormalBlending });
      m.colorNode = vec4(fire, 0.8);
      m.vertexNode = cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(positionGeometry.mul(0.7).add(place).add(vec3(0, 0, 4)), 1));
      const o = new T.InstancedMesh(new T.PlaneGeometry(), m, 32);
      for (let i = 0; i < 32; i++) o.setMatrixAt(i, new T.Matrix4());
      o.frustumCulled = false;
      return o;
    },
    volume() {
      const m = new T.VolumeNodeMaterial();
      m.steps = 8;
      m.offsetNode = float(0.5);
      m.scatteringNode = () => vec3(0);
      Object.assign(m, { scatteringEmissiveNode: () => vec3(12, 5, 2) });
      return new T.Mesh(new T.BoxGeometry(7, 3, 1), m);
    },
    marked() {
      const o = sprites(32);
      o.userData.threeRTEffect = true;
      return o;
    },
    excluded() {
      const o = sprites(32);
      o.userData.threeRTEffect = false;
      return o;
    },
    many: () => sprites((1 << 15) + 1),
  };
  const seen: Record<string, boolean> = { excluded: false, many: false };
  // Passes of the same age, so that their rays have the same directions.
  for (const [kind, make] of Object.entries(kinds)) {
    const effect = make();
    effect.position.z = kind === "copies" ? 0 : 4;
    scene.add(effect);
    for (const effects of [undefined, "marked", "world"] as const) {
      const options: HybridOptions = { shadows: false, aoSamples: 0, reflectionSamples: 1, diffuseSamples: 4, reflectionMode: "hardware",
        denoiser: "off", upscaler: "off", renderScale: 1, rayScale: 1, diagnostics: true, effects };
      const pass = createHybridPass(renderer, options), name = `${kind}-${effects ?? "default"}`;
      await pass.compileAsync(scene, camera);
      await next();
      pass.render(scene, camera);
      const s = pass.stats, traced = s.effectInstances + s.transparentGroups + s.volumes > 0;
      check(s.active && !s.skippedVolumes, name + " " + JSON.stringify([s, pass.diagnostics]));
      if (!effects) {
        check(traced === (seen[kind] ?? true) && !s.skippedMeshes, name + " " + JSON.stringify([s, pass.diagnostics]));
        if (kind === "many") check(pass.diagnostics?.draws.some(d => d.issues.some(i => i.reason === "effect-count")), "no word about the limit");
      }
      __native.sys.shot(`${__THREERT_SHOT_DIR__}/unmarked-${name}.png`);
      await next();
      pass.dispose();
    }
    scene.remove(effect);
  }
  // Nothing to be seen in: an effect that nobody marked is not missing.
  const shadows = createHybridPass(renderer, { reflectionSamples: 0, diffuseSamples: 0, aoSamples: 1, upscaler: "off" });
  scene.add(sprites(32));
  await next();
  shadows.render(scene, camera);
  check(!shadows.stats.skippedMeshes, "an effect counts as missing where no ray could meet it");
  await next();
  console.log("unmarked effect checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
