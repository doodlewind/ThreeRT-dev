// One fixed scene, two competing sets of lights. Explicit cast flags on a
// separate pass are the reference for the lights that every pixel picks. The
// others stay on and keep illuminating the panel.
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
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-3.2, 3.2, 2, -2, 0.1, 20);
  camera.position.z = 1;
  const mat = new T.MeshStandardNodeMaterial({ color: 0xe0e0e0, roughness: 1 });
  let builds = 0;
  mat.receivedShadowNode = (mask = vec3(1)) => {
    builds++;
    return mask.mul(vec3(0.91, 0.98, 0.86)).add(vec3(0.09, 0.02, 0.14));
  };
  const panel = new T.Mesh(new T.PlaneGeometry(7, 5), mat);
  panel.receiveShadow = true;
  const blocker = new T.Mesh(new T.BoxGeometry(1.25, 1.7, 0.25), new T.MeshBasicMaterial());
  blocker.position.z = 2;
  blocker.castShadow = true;
  scene.add(panel, blocker);
  const lights = [0xff4719, 0x73aaff, 0xb2ff69, 0xff86bc, 0x44fffd].map((tint, j) => {
    const source = new T.PointLight(tint, 1, 22);
    source.position.set(3 * Math.cos(j * 1.26), 3 * Math.sin(j * 1.26), 6);
    scene.add(source);
    return source;
  });
  for (const budget of [1, 4]) {
    for (const reference of [false, true]) {
      const pass = createHybridPass(renderer, {
        shadows: true, maxShadowLights: budget, shadowSamples: 1, lightRadius: 0,
        aoSamples: 0, diffuseSamples: 0, reflectionSamples: 0, rayScale: 1,
        denoiser: "off",
      });
      let first = 0;
      for (const step of [0, 1, 2]) {
        lights.forEach((light, j) => {
          const selected = (j + (step === 1 ? 1 : 0)) % lights.length < budget;
          light.intensity = selected ? 42 : 8;
          light.castShadow = !reference || selected;
        });
        for (let k = 0; k < 2; k++) {
          await next();
          pass.render(scene, camera);
        }
        const s = pass.stats;
        if (!s.active || s.lights !== (reference ? budget : lights.length) || s.skippedMeshes) throw Error("Unexpected lighting " + JSON.stringify(s));
        if (!step) first = builds;
        if (!reference && (!first || builds !== first)) throw Error("Rebuilt shadow graph " + [budget, first, builds]);
        const name = "slots-" + budget + "-" + (reference ? "explicit" : "uniform") + "-" + step;
        __native.sys.shot(__THREERT_SHOT_DIR__ + "/" + name + ".png");
      }
      await next();
      pass.dispose();
    }
  }
  // The application has shadow maps too. With a sampler for the map of each lamp the panel would need more than the 16 that
  // a material has on Metal.
  scene.remove(...lights);
  const street = Array.from({ length: 17 }, (_, j) => {
    const lamp = new T.PointLight([0xff8a4d, 0x73aaff, 0xb2ff69][j % 3], 3, 22);
    lamp.position.set(3 * Math.cos(j * 0.37), 2 * Math.sin(j * 0.37), 4.5);
    lamp.castShadow = true;
    return lamp;
  });
  scene.add(...street);
  for (const maps of [false, true]) {
    renderer.shadowMap.enabled = maps;
    const pass = createHybridPass(renderer, {
      shadows: true, maxShadowLights: 11, shadowSamples: 1, lightRadius: 0,
      aoSamples: 0, diffuseSamples: 0, reflectionSamples: 0, rayScale: 1, denoiser: "off",
    });
    for (let k = 0; k < 2; k++) {
      await next();
      pass.render(scene, camera);
    }
    if (!pass.stats.active || pass.stats.lights !== street.length) throw Error("Unexpected lighting " + JSON.stringify(pass.stats));
    __native.sys.shot(__THREERT_SHOT_DIR__ + "/slots-maps-" + maps + ".png");
    await next();
    pass.dispose();
  }
  renderer.shadowMap.enabled = false;
  scene.remove(...street);
  // Two fixed lamps and one slot: a pixel has the shadow of the one that is
  // nearer. A warm frame must show what a new view shows, without cutting the
  // rest of it. A hard point source removes sampling noise.
  for (const x of [-1.6, 1.6]) {
    const lamp = new T.PointLight(0xffffff, 8, 12);
    lamp.position.set(x,0,3);
    lamp.castShadow = true;
    scene.add(lamp);
  }
  const motion = createHybridPass(renderer, {
    shadows: true, maxShadowLights: 1, shadowSamples: 1, lightRadius: 0,
    aoSamples: 0, diffuseSamples: 0, reflectionSamples: 0, rayScale: 1,
    denoiser: "temporal", raySampling: "adaptive",
  });
  for (let i = 0; i < 6; i++) {
    camera.position.x = i < 3 ? -0.8 : 0.8;
    if (i === 5) motion.resetHistory();
    await next();
    motion.render(scene,camera);
    if (!motion.stats.active || motion.stats.historyFrames !== (i === 5 ? 1 : i + 1))
      throw Error("Unexpected view history on shadow reassignment " + JSON.stringify(motion.stats));
    if (i === 2 || i === 3 || i === 5)
      __native.sys.shot(__THREERT_SHOT_DIR__ + "/slots-motion-" + i + ".png");
  }
  await next();
  motion.dispose();
  console.log("shadow slot checks passed");
  __native.sys.exit(0);
}
main().catch(e => { console.error(String(e), e.stack); __native.sys.exit(1); });
