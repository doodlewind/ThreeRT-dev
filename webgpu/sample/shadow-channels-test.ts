// The shadow of every lamp has a history, so it is as calm behind eight others
// as it is in the first layer of the mask.
import * as T from "three/webgpu";
import { vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const camera = new T.OrthographicCamera(-3.2, 3.2, 2, -2, 0.1, 20);
  camera.position.z = 1;
  let builds = 0;
  // Large lamps and a single sample leave visible noise without history.
  const build = (dark: number) => {
    const scene = new T.Scene();
    const mat = new T.MeshStandardNodeMaterial({ color: 0xe0e0e0, roughness: 1 });
    mat.receivedShadowNode = (mask = vec3(1)) => { builds++; return mask; };
    const panel = new T.Mesh(new T.PlaneGeometry(7, 5), mat);
    panel.receiveShadow = true;
    const blocker = new T.Mesh(new T.BoxGeometry(1.25, 1.7, 0.25), new T.MeshBasicMaterial());
    blocker.position.z = 2;
    blocker.castShadow = true;
    scene.add(panel, blocker);
    const lamp = (intensity: number, angle: number) => {
      const light = new T.PointLight(0xffffff, intensity, 22);
      light.position.set(2 * Math.cos(angle), 2 * Math.sin(angle), 6);
      light.userData.radius = 0.7;
      light.castShadow = true;
      scene.add(light);
      return light;
    };
    const off = Array.from({ length: dark }, (_, i) => lamp(0, i));
    const lit = [0.4, 2.5, 4.6].map(angle => lamp(30, angle));
    return { scene, off, lit };
  };
  for (const [name, dark, shadowSamples] of [["0", 0, 1], ["8", 8, 1], ["reference", 0, 64]] as const) {
    const { scene, off, lit } = build(dark);
    const pass = createHybridPass(renderer, {
      shadows: true, maxShadowLights: 3 + dark, shadowSamples, aoSamples: 0,
      diffuseSamples: 0, reflectionSamples: 0, rayScale: 1, denoiser: "temporal", raySampling: "sobol",
    });
    const draw = async (count: number) => {
      for (let i = 0; i < count; i++) {
        await next();
        pass.render(scene, camera);
        if (!pass.stats.active || pass.stats.lights !== 3 + dark) throw Error(JSON.stringify(pass.stats));
      }
    };
    await draw(16);
    __native.sys.shot(__THREERT_SHOT_DIR__ + "/shadow-channels-" + name + ".png");
    if (dark) {
      // Another lamp takes over a channel through a uniform. The receiver
      // must keep its material.
      const before = builds;
      lit[1]!.intensity = 0;
      off[5]!.intensity = 30;
      await draw(3);
      if (!before || builds !== before) throw Error("A channel change rebuilt the material");
    }
    await next();
    pass.dispose();
  }
  console.log("shadow channel checks passed");
  __native.sys.exit(0);
}
main().catch(e => { console.error(String(e), e.stack); __native.sys.exit(1); });
