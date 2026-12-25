// `nearLights` leaves out lamps that cannot reach a pixel, and nothing else: the
// picture is the same but for the rounding of its last digits, for as many lamps
// as the lists have bits, one more, and where a word of the lists is full or
// just begun.
import * as T from "three/webgpu";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const width = 321, height = 201, target = new T.RenderTarget(width, height, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(width, height) });
  const scene = new T.Scene();
  const mesh = (geometry: T.BufferGeometry, material: T.Material, x: number, y: number, z: number) => {
    const m = new T.Mesh(geometry, material);
    m.position.set(x, y, z);
    m.castShadow = m.receiveShadow = true;
    scene.add(m);
    return m;
  };
  const matte = new T.MeshStandardMaterial({ color: 0xc0c0c0, roughness: 0.6 });
  mesh(new T.PlaneGeometry(40, 40), matte, 0, 0, -20).rotation.x = -Math.PI / 2;
  for (let i = 0; i < 12; i++) mesh(new T.BoxGeometry(1, 1 + i % 4, 1), matte, (i % 6 - 2.5) * 4, 0.5, -6 - 9 * Math.floor(i / 6));
  // It is not in the depth buffer: its lamps are those in front of what stands behind it.
  mesh(new T.PlaneGeometry(6, 3), new T.MeshStandardMaterial({ color: 0x80a0ff, transparent: true, opacity: 0.5, depthWrite: false }), 0, 1.5, -4);
  const wide = new T.PerspectiveCamera(60, width / height, 0.1, 100), flat = new T.OrthographicCamera(-8, 8, 5, -5, 0.1, 100);
  for (const camera of [wide, flat]) { camera.position.set(0, 3, 4); camera.lookAt(0, 0, -10); camera.updateMatrixWorld(); }

  const picture = async (camera: T.Camera, nearLights: boolean) => {
    const pass = createHybridPass(renderer, { nearLights, shadows: true, denoiser: "off", upscaler: "off", rayScale: 1, aoSamples: 0, shadowSamples: 1, lightRadius: 0 });
    renderer.setRenderTarget(target);
    for (let i = 0; i < 2; i++) { await next(); pass.render(scene, camera); }
    if (!pass.stats.active) throw Error("not traced " + JSON.stringify(pass.stats));
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height) as Uint16Array;
    renderer.setRenderTarget(null);
    pass.dispose();
    return pixels;
  };
  // A fraction that never repeats, so lamps of neighbouring bits stand far apart.
  const scatter = (i: number, step: number) => ((i + 5) * step) % 1;
  const lamps: T.PointLight[] = [];
  for (const count of [1, 31, 32, 33, 64, 143, 256, 257]) {
    while (lamps.length < count) {
      const i = lamps.length, lamp = i % 3 === 1 ? new T.SpotLight(0xffffff, 6, 3.5, 0.9, 0.4) : new T.PointLight(0xffffff, 4, i % 50 === 7 ? 0 : 3);
      lamp.color.setHSL(scatter(i, 0.381966), 0.8, 0.5);
      lamp.position.set((scatter(i, 0.754878) - 0.5) * 16, 0.6 + 1.2 * scatter(i, 0.236068), 1 - 16 * scatter(i, 0.569840));
      if (lamp instanceof T.SpotLight) { lamp.target.position.copy(lamp.position).setY(0); scene.add(lamp.target); }
      lamp.castShadow = i < 2;
      scene.add(lamp);
      lamps.push(lamp as T.PointLight);
    }
    for (const camera of [wide, flat]) {
      // Half floats next to each other are integers next to each other.
      const all = await picture(camera, false), near = await picture(camera, true);
      const lit = all.reduce((n, v, i) => n + Number(i % 4 !== 3 && v > 0), 0), wrong = all.reduce((n, v, i) => n + Number(Math.abs(v - near[i]!) > 2), 0);
      console.log("near lights", count, camera.type, "lit", lit, "different", wrong);
      if (wrong || lit < 1000) throw Error("the picture of " + count + " lamps is another one");
    }
  }
  console.log("near lights checks passed");
  __native.sys.exit(0);
}
main().catch(e => { console.error(e.message, e.stack); __native.sys.exit(1); });
