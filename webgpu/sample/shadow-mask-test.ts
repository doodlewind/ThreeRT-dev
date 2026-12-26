// Exercise three independent visibility channels on one moving penumbra.
// A disabled light and a distant finite light must not influence the key.
// An identity shadow callback forces the uncropped reference path.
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
  const plain = new T.MeshStandardNodeMaterial({ color: 0xeaeaea, roughness: 1 });
  const hooked = new T.MeshStandardNodeMaterial({ color: 0xeaeaea, roughness: 1 });
  plain.normalNode = hooked.normalNode = vec3(0, 0, 1);
  hooked.receivedShadowNode = (factor = vec3(1)) => factor;
  const panel = new T.Mesh(new T.PlaneGeometry(7, 5), plain);
  panel.receiveShadow = true;
  const screen = new T.Mesh(new T.BoxGeometry(1.25, 1.7, 0.25), new T.MeshBasicMaterial());
  screen.position.z = 2;
  screen.castShadow = true;
  const key = new T.PointLight(0xffffff, 76, 20);
  const off = new T.PointLight(0xffffff, 0, 20);
  const far = new T.PointLight(0xffffff, 40, 1);
  for (const light of [key, off, far]) {
    light.castShadow = true;
    light.userData.radius = 0.34;
  }
  off.position.set(-0.21, 0.31, 6);
  far.position.set(1, 0, 6);
  scene.add(panel, screen, key, off, far);
  const counts: number[] = [];
  for (const full of [false, true]) {
    const pass = createHybridPass(renderer, {
      shadows: true, maxShadowLights: 3, shadowSamples: 1, raySampling: "sobol",
      aoSamples: 0, diffuseSamples: 0, reflectionSamples: 0, rayScale: 0.5,
      denoiser: "temporal", samplingCounters: true,
    });
    panel.material = full ? hooked : plain;
    for (let i = 0; i < 20; i++) {
      await next();
      key.position.set(-0.45 + i * 0.043, 0.15, 6);
      pass.render(scene, camera);
      const s = pass.stats;
      if (!s.active || s.lights !== 3 || s.skippedMeshes) {
        throw Error("Expected three lights " + JSON.stringify(s));
      }
      if (i === 10 || i === 19) {
        __native.sys.shot(__THREERT_SHOT_DIR__ + "/mask-" + (full ? "full-" : "culled-") + i + ".png");
      }
    }
    const counter = await pass.readSamplingCounters();
    if (!counter?.shadowRays) throw Error("Missing visibility counter");
    counts.push(counter.shadowRays);
    await next();
    pass.dispose();
  }
  if (counts[1] !== 3 * counts[0]) throw Error("Wrong active shadow count: " + counts);
  console.log("shadow mask checks passed", counts);
  __native.sys.exit(0);
}
main().catch(e => { console.error(String(e), e.stack); __native.sys.exit(1); });
