// Count actual GPU work on a fully covered surface, including the last partial row and column.
import * as THREE from "three/webgpu";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

async function main() {
  const renderer = new THREE.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1,1,1,-1,0.1,10);
  camera.position.z = 3;
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(4,4),
    new THREE.MeshStandardMaterial({roughness:0.2, metalness:0.35}));
  plane.receiveShadow = plane.castShadow = true;
  const sun = new THREE.DirectionalLight(0xffffff,1);
  sun.position.set(1,2,4);
  sun.castShadow = true;
  scene.add(plane,sun);

  for (let mask=0; mask<8; mask++) {
    const scale = (bit: number) => mask & bit ? 0.5 : 1;
    const pass = createHybridPass(renderer, {
      shadowRayScale:scale(1), diffuseRayScale:scale(2), reflectionRayScale:scale(4),
      shadowSamples:1, aoSamples:2, screenProbes:false, diffuseSamples:2, reflectionSamples:2,
      raySampling:"adaptive", denoiser:"temporal", samplingCounters:true,
      splitVisibility:!!(mask & 2), coverageRepair:!!(mask & 1),
    });
    const area = (bit: number) => Math.ceil(innerWidth*scale(bit))*Math.ceil(innerHeight*scale(bit));
    for (let i=0; i<4; i++) {
      await next();
      pass.render(scene,camera);
      const s = pass.stats;
      check(s.active, "inactive grid " + mask);
      check(s.shadowRayWidth*s.shadowRayHeight === area(1) &&
        s.diffuseRayWidth*s.diffuseRayHeight === area(2) &&
        s.reflectionRayWidth*s.reflectionRayHeight === area(4), "wrong grid size " + mask);
      const c = await pass.readSamplingCounters();
      check(c && c.receivers === Math.max(area(1),area(2),area(4)) &&
        c.shadowLimit === area(1) && c.aoLimit === 2*area(1) &&
        c.diffuseLimit === 2*area(2) && c.reflectionLimit === 2*area(4),
        "wrong grid " + mask + " frame " + i + " " + JSON.stringify(c));
      check(s.radianceCache && c.cacheHits + c.cacheMisses + c.cacheUpdates <= 4 * (area(2) + area(4)),
        "more cache accesses than rays " + mask);
      if (!i) check(c.shadowRays === c.shadowLimit && c.aoRays === c.aoLimit &&
        c.diffuseRays === c.diffuseLimit && c.reflectionSamples === c.reflectionLimit,
        "incorrect cold budget " + mask);
    }
    pass.dispose();
  }
  // An odd-column receiver has no support on the fixed half grid. The
  // repair pass must fill it without tracing the full-rate mirror twice.
  plane.scale.x = 0.45 / innerWidth;
  plane.position.x = 3 / innerWidth - 1;
  for (const coverageRepair of [false,true]) {
    const pass = createHybridPass(renderer, { diffuseRayScale:0.5, screenProbes:false, diffuseSamples:1, reflectionSamples:1,
      shadows:false, aoSamples:0, denoiser:"off", samplingCounters:true, coverageRepair });
    await next();
    pass.render(scene,camera);
    const c = await pass.readSamplingCounters();
    check(c && c.reflectionLimit === innerHeight && c.diffuseLimit === (coverageRepair ? innerHeight : 0),
      "sparse repair changed another grid " + JSON.stringify(c));
    pass.dispose();
  }
  plane.scale.x = 1;
  plane.position.x = 0;

  // The emissive target is behind the camera. Changing only the shadow
  // and diffuse grids must leave the reflected image and tap weights intact.
  scene.remove(sun);
  plane.material.roughness = 0.04;
  plane.material.metalness = 1;
  const target = new THREE.Mesh(new THREE.PlaneGeometry(0.45,1),
    new THREE.MeshBasicMaterial({ color: 0xff4400, side: THREE.DoubleSide }));
  target.position.z = 4;
  target.rotation.z = 0.4;
  scene.add(target);
  for (const reflectionRayScale of [0.5,1] as const) {
    for (const shadowRayScale of [0.5,1] as const) {
      const pass = createHybridPass(renderer, { shadowRayScale, reflectionRayScale,
        aoSamples:1, aoRadius:0.1, diffuseRayScale:shadowRayScale, screenProbes:false, diffuseSamples:1, diffuseBounces:1,
        reflectionSamples:2, raySampling:"sobol", denoiser:"off", materialBinning:false });
      await next();
      pass.render(scene,camera);
      check(pass.stats.active, "inactive mirror");
      __native.sys.shot(__THREERT_SHOT_DIR__ + "/grid-" + reflectionRayScale + "-" + shadowRayScale + ".png");
      pass.dispose();
    }
  }
  console.log("ray grid checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error),error.stack); __native.sys.exit(1); });
