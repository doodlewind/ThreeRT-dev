// What the camera sees through takes its indirect light from cells in the air. It must come close to the light that a
// solid surface gets in the same place, stay dark in a closed room, and follow a change.
import * as T from "three/webgpu";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const target = new T.RenderTarget(640, 400, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(640, 400) });
  // The mean of the middle of the picture, where the sheet is.
  const read = async () => {
    const { width, height } = target, pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height) as Uint16Array;
    const stride = pixels.length / height / 4;
    let sum = 0, count = 0;
    for (let y = Math.round(0.4 * height); y < 0.6 * height; y++) for (let x = Math.round(0.4 * width); x < 0.6 * width; x++) {
      for (let c = 0; c < 3; c++) sum += T.DataUtils.fromHalfFloat(pixels[(y * stride + x) * 4 + c]!) / 3;
      count++;
    }
    return sum / count;
  };
  const sky = new T.DataTexture(new Float32Array(64 * 32 * 4).fill(1), 64, 32, T.RGBAFormat, T.FloatType);
  sky.mapping = T.EquirectangularReflectionMapping;
  sky.minFilter = sky.magFilter = T.LinearFilter;
  sky.needsUpdate = true;
  // A room of 4 by 3 by 6 metres. The end behind the camera can be open to a white sky.
  const scene = new T.Scene();
  scene.environment = sky;
  // Three gives Lambert materials no indirect light at all in a scene without lamps.
  scene.add(new T.AmbientLight(0xffffff, 0));
  const plaster = new T.MeshStandardMaterial({ color: 0x909090, roughness: 1 });
  const slab = (w: number, h: number, d: number, x: number, y: number, z: number) => {
    const mesh = new T.Mesh(new T.BoxGeometry(w, h, d), plaster);
    mesh.position.set(x, y, z);
    scene.add(mesh);
    return mesh;
  };
  for (const y of [-0.2, 3.2]) slab(5, 0.4, 7, 0, y, 0);
  for (const x of [-2.2, 2.2]) slab(0.4, 3.8, 7, x, 1.5, 0);
  slab(5, 3.8, 0.4, 0, 1.5, -3.2);
  const shutter = slab(5, 3.8, 0.4, 0, 1.5, 3.2);
  const sheet = new T.Mesh(new T.PlaneGeometry(0.8, 0.7), plaster as T.Material);
  sheet.position.set(0, 1.5, 0.4);
  sheet.rotation.y = 0.5;
  scene.add(sheet);
  const camera = new T.PerspectiveCamera(50, 1.6, 0.05, 40);
  camera.position.set(0, 1.5, 2.6);
  camera.lookAt(0, 1.5, 0);
  const setup = (options: HybridOptions = {}) => {
    const pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, diffuseSamples: 1, reflectionSamples: 1, denoiser: "temporal", upscaler: "off", ...options });
    const draw = async (frames: number) => {
      for (let i = 0; i < frames; i++) {
        await next();
        renderer.setRenderTarget(target);
        pass.render(scene, camera);
        renderer.setRenderTarget(null);
        check(pass.stats.active, "tracing inactive " + pass.stats.rasterReason);
      }
      return read();
    };
    return { pass, draw };
  };
  const side = T.DoubleSide;
  const materials: [string, T.Material, T.Material][] = [
    ["matte", new T.MeshStandardMaterial({ roughness: 1, side }), new T.MeshStandardMaterial({ roughness: 1, side, transparent: true })],
    ["rough metal", new T.MeshStandardMaterial({ roughness: 0.7, metalness: 1, side }), new T.MeshStandardMaterial({ roughness: 0.7, metalness: 1, side, transparent: true })],
    ["lambert", new T.MeshStandardMaterial({ roughness: 1, side }), new T.MeshLambertMaterial({ side, transparent: true })],
  ];
  for (const [name, solid, clear] of materials) {
    shutter.visible = false;
    sheet.material = solid;
    const reference = setup({ denoiser: "off", radianceCache: false, diffuseSamples: 64, reflectionSamples: 64, diffuseBounces: 4, reflectionBounces: 4 });
    const expected = await reference.draw(3);
    reference.pass.dispose();
    sheet.material = clear;
    for (const rayScale of name === "matte" ? [0.5, 1] as const : [0.5] as const) {
      shutter.visible = false;
      const view = setup({ rayScale });
      const open = await view.draw(60);
      check(view.pass.stats.lightVolume && view.pass.stats.lightVolumeBytes > 0, "no light volume");
      const error = open / expected - 1;
      shutter.visible = true;
      const closed = await view.draw(90);
      console.log("light volume", name, rayScale, open.toFixed(4), "/", expected.toFixed(4), (100 * error).toFixed(1) + "%", "closed", closed.toFixed(5));
      // Two bands hold about three quarters of the light from one side.
      check(error > -0.35 && error < 0.15, name + " is off by " + (100 * error).toFixed(1) + "%");
      check(closed < 0.01 * expected, "the sky lights " + name + " in a closed room");
      view.pass.dispose();
    }
  }

  // It rests while nothing takes its light, and starts again without the old light.
  sheet.material = materials[0]![2];
  shutter.visible = false;
  const view = setup();
  const before = await view.draw(60);
  sheet.visible = false;
  await view.draw(2);
  shutter.visible = true;
  await view.draw(90);
  sheet.visible = true;
  const dark = await view.draw(4);
  shutter.visible = false;
  target.setSize(320, 200);
  const small = await view.draw(60);
  console.log("light volume", "after a rest", dark.toFixed(5), "in another size", small.toFixed(4), "/", before.toFixed(4));
  check(dark < 0.02 * before, "old light came back");
  check(Math.abs(small / before - 1) < 0.15, "another size has other light");
  view.pass.dispose();

  // The light outside does not come back through the shutter while the camera moves.
  const place = sheet.position.z, look = (x: number, z: number) => {
    camera.position.set(x, 1.5, z);
    camera.lookAt(x, 1.5, 9);
  };
  target.setSize(640, 400);
  sheet.position.z = 2.3;
  look(0, 0);
  const move = setup();
  const lighted = await move.draw(50);
  shutter.visible = true;
  await move.draw(120);
  let most = 0;
  for (let k = 1; k <= 20; k++) {
    look(0.25 * Math.sin(k / 4), 0.35 * Math.sin(k / 5));
    most = Math.max(most, await move.draw(1));
  }
  console.log("light volume", "past the shutter", most.toFixed(5), "/", lighted.toFixed(4));
  check(most < 0.002 * lighted, "old light comes through the shutter");
  move.pass.dispose();
  sheet.position.z = place;
  look(0, 2.6);
  camera.lookAt(0, 1.5, 0);

  // Without it the surface takes the whole sky.
  shutter.visible = true;
  const off = setup({ lightVolume: false });
  const lit = await off.draw(4);
  check(!off.pass.stats.lightVolume && !off.pass.stats.lightVolumeBytes && lit > 0.3, "the switch does nothing");
  off.pass.dispose();

  // Nor does light from far away, which probes in the world keep, outlast a rest in which it goes out.
  scene.traverse(o => { if (o instanceof T.Mesh && o !== sheet) o.visible = false; });
  scene.environmentIntensity = 0;
  const glow = new T.MeshStandardMaterial({ color: 0, emissive: 0xffffff, side: T.BackSide });
  scene.add(new T.Mesh(new T.BoxGeometry(120, 120, 120), glow));
  camera.far = 200;
  camera.updateProjectionMatrix();
  const wide = setup(), shining = await wide.draw(40);
  sheet.visible = false;
  await wide.draw(2);
  glow.emissiveIntensity = 0;
  await wide.draw(30);
  sheet.visible = true;
  const gone = await wide.draw(1);
  console.log("light volume", "far light after a rest", gone.toFixed(4), "/", shining.toFixed(4));
  check(shining > 0.8 && gone < 0.1 * shining, "old light from far away came back");
  wide.pass.dispose();
  console.log("light volume checks passed");
  __native.sys.exit(0);
}

main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
