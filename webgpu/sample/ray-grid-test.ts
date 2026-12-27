// Count actual GPU work on a fully covered surface, including the last partial row and column.
import * as THREE from "three/webgpu";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";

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

  // Grains of one pixel, before the sky on the left and before a wall on the right. With a ray for every other pixel there
  // is none on most of them in a frame. Then they keep their light, and never take that of the wall.
  {
    const size = 64, grains = new THREE.Scene();
    const target = new THREE.RenderTarget(size, size, { type: THREE.HalfFloatType, depthTexture: new THREE.DepthTexture(size, size) });
    const material = new THREE.MeshStandardMaterial(), square = new THREE.PlaneGeometry(1.8 / size, 1.8 / size);
    const places = Array.from({ length: 81 }, (_, i) => [4 + 7 * (i % 9), 4 + 7 * Math.floor(i / 9)] as const);
    for (const [x, y] of places) {
      const grain = new THREE.Mesh(square, material);
      grain.position.set((2 * x + 1) / size - 1, 1 - (2 * y + 1) / size, 0);
      grain.receiveShadow = true;
      grains.add(grain);
    }
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(1, 2), new THREE.MeshStandardMaterial({ color: 0x808080 }));
    wall.position.set(0.5, 0, -1);
    wall.receiveShadow = true;
    // Beside the picture, in the light of either the wall or the grains.
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(1, 4), new THREE.MeshBasicMaterial({ color: 0, side: THREE.DoubleSide }));
    screen.rotation.y = Math.PI / 2;
    screen.castShadow = true;
    const light = new THREE.DirectionalLight(0xffffff, 3);
    light.position.set(1, 0, 0.3);
    light.castShadow = true;
    // Behind the camera, for the mirrors and as a source of bounced light.
    const lamp = new THREE.Mesh(new THREE.PlaneGeometry(20, 20), new THREE.MeshBasicMaterial({ color: 0xffa040, side: THREE.DoubleSide }));
    lamp.position.z = 5;
    grains.add(wall, screen, light, lamp);
    const none = { shadows: false, aoSamples: 0, screenProbes: false, denoiser: "temporal", upscaler: "off" } as const;
    const cases: Record<string, [options: HybridOptions, metalness: number, shade: "wall" | "grains"]> = {
      "grains in the light": [{ ...none, shadows: true, shadowSamples: 1 }, 0, "wall"],
      "grains in the shade": [{ ...none, shadows: true, shadowSamples: 1 }, 0, "grains"],
      "bounced light": [{ ...none, diffuseSamples: 4 }, 0, "wall"],
      "mirrors": [{ ...none, reflectionSamples: 1 }, 1, "wall"],
    };
    let level = 0;
    for (const [name, [options, metalness, shade]] of Object.entries(cases)) {
      material.metalness = metalness;
      material.roughness = metalness ? 0.02 : 1;
      screen.position.set(1.5, 0, shade === "wall" ? -0.8 : 0.45);
      const frames: number[][] = [];
      for (const rayScale of [1, 0.5] as const) {
        const pass = createHybridPass(renderer, { ...options, rayScale });
        for (let i = 0; i < 44; i++) {
          await next();
          renderer.setRenderTarget(target);
          pass.render(grains, camera);
          renderer.setRenderTarget(null);
          check(pass.stats.active, name + " inactive " + pass.stats.rasterReason);
          if (rayScale === 1 && i < 43 || i < 40) continue;
          const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, size, size) as Uint16Array;
          const stride = pixels.length / size / 4;
          frames.push(places.map(([x, y]) => THREE.DataUtils.fromHalfFloat(pixels[(y * stride + x) * 4]!)));
        }
        pass.dispose();
      }
      const [full, ...half] = frames as [number[], ...number[][]];
      // Measure what is black against the same grains in the light.
      if (shade === "wall") level = Math.max(...full);
      const worst = Math.max(...half.map(frame => Math.max(...frame.map((v, i) => Math.abs(v - full[i]!))))) / level;
      console.log(name, "at", level.toFixed(3), "off by", (100 * worst).toFixed(1) + "%");
      check(level > 0.01, name + " in the dark");
      check(worst < 0.15, name + " is off by " + (100 * worst).toFixed(1) + "%");
    }
    target.dispose();
  }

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
