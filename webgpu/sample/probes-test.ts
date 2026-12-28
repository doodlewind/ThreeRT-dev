// Probes on the visible surfaces trace the diffuse light. They must agree with
// long paths, follow a change, stop at walls and take any size of view. Where
// they cannot run, the rays of each receiver do their work.
import * as T from "three/webgpu";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";
import { withCopyingProvider } from "./copying-provider.ts";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

type Box = [left: number, top: number, right: number, bottom: number];

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const target = new T.RenderTarget(256, 256, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(256, 256) });
  const readPixels = async ([left, top, right, bottom]: Box) => {
    const { width, height } = target;
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height) as Uint16Array;
    const stride = pixels.length / height / 4, colors: number[][] = [];
    for (let y = Math.round(top * height); y < bottom * height; y++) for (let x = Math.round(left * width); x < right * width; x++) {
      colors.push([0, 1, 2].map(c => T.DataUtils.fromHalfFloat(pixels[(y * stride + x) * 4 + c]!)));
    }
    return colors;
  };
  const read = async (box: Box) => {
    const colors = await readPixels(box);
    return [0, 1, 2].map(c => colors.reduce((sum, rgb) => sum + rgb[c]!, 0) / colors.length);
  };
  const mean = (rgb: number[]) => rgb.reduce((a, b) => a + b) / rgb.length;
  function setup(scene: T.Scene, settings: HybridOptions = {}) {
    const pass = createHybridPass(renderer, {
      shadows: true, shadowSamples: 1, aoSamples: 0, diffuseSamples: 1, reflectionSamples: 1, rayScale: 1,
      denoiser: "temporal", upscaler: "off", screenProbes: true, ...settings,
    });
    const draw = async (camera: T.Camera, frames = 1) => {
      for (let i = 0; i < frames; i++) {
        await next();
        renderer.setRenderTarget(target);
        pass.render(scene, camera);
        renderer.setRenderTarget(null);
        check(pass.stats.active, "tracing inactive " + pass.stats.rasterReason);
      }
    };
    return { pass, draw };
  }
  const reference = async (scene: T.Scene, camera: T.Camera, box: Box) => {
    const view = setup(scene, { denoiser: "off", diffuseSamples: 64, reflectionSamples: 16, diffuseBounces: 4, reflectionBounces: 4, shadowSamples: 16 });
    await view.draw(camera, 2);
    check(!view.pass.stats.screenProbes && view.pass.stats.screenProbesReason === "radiance-cache", "probes in a reference");
    const value = await read(box);
    view.pass.dispose();
    return value;
  };
  const near = (name: string, value: number[], expected: number[], tolerance: number) => {
    const error = mean(value.map((v, i) => Math.abs(v - expected[i]!))) / Math.max(mean(expected), 1e-6);
    console.log("probes", name, value.map(v => v.toFixed(4)).join(" "), "/", expected.map(v => v.toFixed(4)).join(" "),
      (100 * error).toFixed(1) + "%");
    check(error <= tolerance, name + " off by " + (100 * error).toFixed(1) + "%");
  };

  // The lamp only reaches a panel above the camera. All of the light on the
  // floor comes from there.
  const scene = new T.Scene();
  const floor = new T.Mesh(new T.PlaneGeometry(24, 24), new T.MeshStandardMaterial({ color: 0xbbbbbb, roughness: 0.8 }));
  floor.rotation.x = -Math.PI / 2;
  const panel = new T.Mesh(new T.PlaneGeometry(8, 8), new T.MeshStandardMaterial({ color: 0xff8040, roughness: 1 }));
  panel.rotation.x = Math.PI / 2;
  panel.position.y = 4;
  const lamp = new T.SpotLight(0xffffff, 40, 12, 0.7, 0.3);
  lamp.position.set(0, 1, 0);
  lamp.target.position.set(0, 4, 0);
  scene.add(floor, panel, lamp, lamp.target);
  const camera = new T.PerspectiveCamera(40, 1, 0.1, 60);
  camera.position.set(0, 1.8, 6);
  camera.lookAt(0, 0, 0);
  const box: Box = [0.2, 0.35, 0.8, 0.8];
  const lit = await reference(scene, camera, box);
  check(mean(lit) > 0.01, "no indirect light " + lit);

  const view = setup(scene);
  await view.pass.compileAsync(scene, camera);
  await view.draw(camera, 90);
  const { stats } = view.pass;
  check(stats.screenProbes && stats.screenProbeBytes > 0 && !stats.screenProbesReason, "probes inactive " + stats.screenProbesReason);
  near("settled", await read(box), lit, 0.1);

  // The table of probes follows the size of the view.
  for (const [width, height] of [[2560, 1440], [40, 24], [256, 12], [12, 256], [12, 12], [256, 256]] as const) {
    target.setSize(width, height);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    await view.draw(camera, width === height && width === 256 ? 60 : 4);
    check(view.pass.stats.screenProbes, "no probes at " + width + " x " + height);
  }
  near("resized", await read(box), lit, 0.1);

  panel.material.color.set(0x2040ff);
  const blue = await reference(scene, camera, box);
  await view.draw(camera, 120);
  near("recoloured", await read(box), blue, 0.15);
  panel.material.color.set(0xff8040);
  lamp.intensity = 0;
  await view.draw(camera, 120);
  const residue = mean(await read(box)) / mean(lit);
  console.log("probes residue", residue.toFixed(4));
  check(residue < 0.05, "light outlived its lamp " + residue);
  lamp.intensity = 40;
  view.pass.dispose();

  for (const [name, options] of Object.entries<HybridOptions>({
    sorted: { materialBinning: true },
    divided: { materialBinning: true, materialBinBudgetMiB: 0.5 },
    half: { rayScale: 0.5 },
    adaptive: { raySampling: "adaptive" },
  })) {
    const variant = setup(scene, options);
    await variant.draw(camera, 90);
    check(variant.pass.stats.screenProbes, name + " without probes " + variant.pass.stats.screenProbesReason);
    // In one tile the probes alone need twice as much.
    if (name === "divided") check(variant.pass.stats.materialBinBytes <= 512 * 1024, "one tile of " + variant.pass.stats.materialBinBytes);
    near(name, await read(box), lit, 0.1);
    variant.pass.dispose();
  }

  // A provider that denoises gets a ray for every pixel, whatever the scale
  // asks for, and the light of the probes. That has to be there, also when the
  // provider gives up later. This one only copies the picture.
  for (const rayScale of [1, 0.5] as const) {
    let method = "dlss-rr";
    const joint = withCopyingProvider(renderer, target, () => method, () => setup(scene, { rayScale, denoiser: "dlss-rr", renderScale: 1 }));
    await joint.draw(camera, 90);
    const { stats } = joint.pass;
    check(stats.denoiser === "dlss-rr" && stats.screenProbes && stats.rayWidth === stats.renderWidth, "no joint provider " + stats.reconstructionFallback);
    near("joint " + rayScale, await read(box), lit, 0.1);
    // It gives up in one frame, and the next is our own. The light of the probes goes on without a step.
    const before = await readPixels(box);
    method = "temporal";
    await joint.draw(camera, 2);
    check(joint.pass.stats.denoiser === "temporal", "the provider is still in use");
    const after = await readPixels(box);
    const step = mean(after.map((rgb, i) => mean(rgb.map((v, c) => Math.abs(v - before[i]![c]!))))) / mean(lit);
    console.log("probes joint", rayScale, "step", (100 * step).toFixed(1) + "%");
    check(step < 0.025, "the light starts over after the provider, by " + (100 * step).toFixed(1) + "%");
    await joint.draw(camera, 40);
    near("joint " + rayScale + " on its own", await read(box), lit, 0.1);
    joint.pass.dispose();
  }

  // Without the cache each receiver traces its own diffuse light again.
  const uncached = setup(scene, { radianceCache: false, diffuseBounces: 4 });
  await uncached.draw(camera, 60);
  check(!uncached.pass.stats.screenProbes && uncached.pass.stats.screenProbesReason === "radiance-cache", "probes without a cache");
  near("without a cache", await read(box), lit, 0.1);
  uncached.pass.dispose();

  // Half of the hemisphere above this floor is a black wall, whatever the
  // source of the sky. Some rays of a probe cross the plane of its own surface.
  const above = new T.PerspectiveCamera(30, 1, 0.1, 20);
  above.position.z = 4;
  const sky = new T.DataTexture(new Float32Array(64 * 32 * 4).fill(1), 64, 32, T.RGBAFormat, T.FloatType);
  sky.mapping = T.EquirectangularReflectionMapping;
  sky.minFilter = sky.magFilter = T.LinearFilter;
  sky.needsUpdate = true;
  const strengths = { environment: [1, 0, 0], ambient: [0, 1, 0], hemisphere: [0, 0, 1], mixed: [0.5, 0.25, 0.25] };
  for (const [name, [map, ambient, hemisphere]] of Object.entries(strengths)) {
    const open = new T.Scene();
    if (map) { open.environment = sky; open.environmentIntensity = map / 2; }
    if (ambient) open.add(new T.AmbientLight(0xffffff, ambient * Math.PI / 2));
    if (hemisphere) open.add(new T.HemisphereLight(0xffffff, 0xffffff, hemisphere * Math.PI / 2));
    const wall = new T.Mesh(new T.PlaneGeometry(400, 400), new T.MeshBasicMaterial({ color: 0, side: T.DoubleSide }));
    wall.rotation.y = Math.PI / 2;
    wall.position.x = -0.9;
    open.add(wall, new T.Mesh(new T.PlaneGeometry(200, 200), new T.MeshStandardMaterial({ color: 0xffffff, roughness: 1 })));
    const beside = setup(open, { shadows: false, diffuseSamples: 8, reflectionSamples: 8 });
    await beside.draw(above, 12);
    near("beside a wall, " + name, await read([0.45, 0.45, 0.55, 0.55]), [0.25, 0.25, 0.25], 0.08);
    beside.pass.dispose();
  }

  // Beyond the last probes of a view stands no other. An even light is even up to all four edges.
  {
    const open = new T.Scene();
    open.environment = sky;
    open.environmentIntensity = 0.5;
    open.add(new T.Mesh(new T.PlaneGeometry(200, 200), new T.MeshStandardMaterial({ color: 0xffffff, roughness: 1 })));
    const even = setup(open, { shadows: false, diffuseSamples: 8, reflectionSamples: 8 });
    await even.draw(above, 24);
    const middle = await read([0.4, 0.4, 0.6, 0.6]);
    for (const [name, edge] of Object.entries<Box>({ left: [0, 0, 0.05, 1], right: [0.95, 0, 1, 1], top: [0, 0, 1, 0.05], bottom: [0, 0.95, 1, 1] })) {
      near("at the " + name + " edge", await read(edge), middle, 0.01);
    }
    even.pass.dispose();
  }

  // A thin wall keeps the next room dark.
  const rooms = new T.Scene();
  // Walls that take nothing away would add up the least leak for ever.
  const white = new T.MeshStandardMaterial({ color: new T.Color(0.8, 0.8, 0.8), roughness: 1, side: T.DoubleSide });
  const block = (w: number, h: number, d: number, x: number, y: number, z: number) => {
    const mesh = new T.Mesh(new T.BoxGeometry(w, h, d), white);
    mesh.position.set(x, y, z);
    mesh.castShadow = mesh.receiveShadow = true;
    rooms.add(mesh);
  };
  block(8.2, 0.1, 4.2, 0, -0.05, 0);
  block(8.2, 0.1, 4.2, 0, 3.05, 0);
  block(8.2, 3, 0.1, 0, 1.5, -2.05);
  // The dark side of the thin wall lies on a border between cells. A lookup that steps over it finds a cell of the lit room.
  for (const x of [-4.05, -0.02, 4.05]) block(Math.abs(x) > 1 ? 0.1 : 0.04, 3, 4.2, x, 1.5, 0);
  block(8.2, 3, 0.1, 0, 1.5, 2.05);
  const bulb = new T.PointLight(0xffffff, 3, 20);
  bulb.position.set(-2, 1.5, 0);
  bulb.castShadow = true;
  rooms.add(bulb);
  const inside = new T.PerspectiveCamera(75, 1, 0.05, 30);
  const all: Box = [0.05, 0.05, 0.95, 0.95];
  const leak = setup(rooms);
  inside.position.set(-0.4, 1.5, 1.6);
  inside.lookAt(-4, 0.8, -2);
  await leak.draw(inside, 60);
  const bright = mean(await read(all));
  inside.position.set(0.5, 1.5, 1.6);
  inside.lookAt(4, 0.8, -2);
  await leak.draw(inside, 80);
  // So little light is mostly noise in a single frame.
  let dark = 0;
  for (let i = 0; i < 4; i++) {
    await leak.draw(inside, 5);
    dark += mean(await read(all)) / 4;
  }
  console.log("probes rooms", bright.toFixed(4), dark.toFixed(6), (100 * dark / bright).toFixed(2) + "%");
  check(bright > 0.1 && dark < 0.003 * bright, "light passed through a wall");
  leak.pass.dispose();

  // Nor does the sky enter a closed room, however its walls lie to the grids.
  for (const [thickness, shift, lift] of [[0.2, 0, 0], [0.6, 0, 0], [0.2, 0.5, 0], [0.2, 0, 0.5]] as const) {
    const closed = new T.Scene();
    closed.environment = sky;
    const plain = new T.MeshStandardMaterial({ color: 0xb0b0b0, roughness: 1 });
    const slab = (w: number, h: number, d: number, x: number, y: number, z: number) => {
      const mesh = new T.Mesh(new T.BoxGeometry(w, h, d), plain);
      mesh.position.set(x + shift, y + lift, z);
      closed.add(mesh);
    };
    const span = 4 + 2 * thickness, offset = 2 + thickness / 2;
    slab(span, 0.2, span, 0, -0.1, 0);
    slab(span, 0.2, span, 0, 3.1, 0);
    for (const side of [-1, 1]) {
      slab(thickness, 3, span, side * offset, 1.5, 0);
      slab(span, 3, thickness, 0, 1.5, side * offset);
    }
    inside.position.set(1.6 + shift, 2 + lift, 0);
    inside.lookAt(-2 + shift, lift, 0);
    const sealed = setup(closed, { shadows: false });
    await sealed.draw(inside, 140);
    const light = mean(await read(all));
    console.log("probes closed room", thickness, shift, lift, light.toFixed(6));
    check(sealed.pass.stats.screenProbes && light < 0.0005, "the sky lights a closed room " + light);
    sealed.pass.dispose();
  }

  // Probes stand many pixels apart, and blur the light of what is narrower. Short rays shade that, and only that: slits
  // that the probes see already do not get darker. An occlusion map stands for creases that the mesh does not have.
  target.setSize(256, 256);
  for (const width of [0.1, 0.4]) {
    const slits = new T.Scene(), paint = new T.MeshStandardMaterial({ color: 0x909090, roughness: 1 });
    slits.environment = sky;
    const ground = new T.Mesh(new T.PlaneGeometry(40, 40), paint);
    ground.rotation.x = -Math.PI / 2;
    slits.add(ground);
    for (let i = -20; i <= 20; i++) {
      const fin = new T.Mesh(new T.BoxGeometry(width, 2 * width, 12), paint);
      fin.position.set(2 * width * i, width, 0);
      slits.add(fin);
    }
    const over = new T.PerspectiveCamera(30, 1, 0.1, 60);
    over.position.set(0, 7, 0.001);
    over.lookAt(0, 0, 0);
    // The ground in the middle of the slit beside the camera.
    const middle = 0.5 + width / (14 * Math.tan(Math.PI / 12)), wide = 1.5 / 256;
    const bottom: Box = [middle - wide, 0.15, middle + wide, 0.85];
    const truth = mean(await reference(slits, over, bottom));
    const share = async (settings: HybridOptions) => {
      const view = setup(slits, { shadows: false, ...settings });
      await view.draw(over, 60);
      check(view.pass.stats.screenProbes, "no probes over slits " + view.pass.stats.screenProbesReason);
      const light = mean(await read(bottom)) / truth;
      view.pass.dispose();
      return light;
    };
    const plain = await share({}), shaded = await share({ aoSamples: 8, aoRadius: 2 });
    console.log("probes slits of", width, "m:", plain.toFixed(3), "with short rays", shaded.toFixed(3));
    check(Math.abs(shaded - 1) < 0.08, "short rays leave " + shaded + " of the light in slits of " + width);
    if (width > 0.2) continue;
    check(plain - shaded > 0.05, "short rays shade no slit");
    const half = new T.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
    half.needsUpdate = true;
    paint.aoMap = half;
    paint.needsUpdate = true;
    const mapped = await share({}) / plain;
    console.log("probes occlusion map of a half", mapped.toFixed(3));
    check(mapped > 0.5 && mapped < 0.75, "an occlusion map of a half leaves " + mapped);
  }

  // Old distant light also goes after a camera cut, which starts the random sequence over. The view is wide enough to
  // want more probes than there are turns for.
  const wide = new T.Scene(), glow = new T.MeshStandardMaterial({ color: 0, emissive: 0xffffff, side: T.BackSide });
  const plain = new T.Mesh(new T.PlaneGeometry(160, 160), new T.MeshStandardMaterial({ color: 0xc0c0c0, roughness: 1 }));
  plain.rotation.x = -Math.PI / 2;
  wide.add(plain, new T.Mesh(new T.BoxGeometry(170, 170, 170), glow));
  const turning = new T.PerspectiveCamera(60, 1.6, 0.1, 400), below: Box = [0, 0.6, 1, 1];
  turning.position.y = 6;
  turning.rotation.order = "YXZ";
  turning.rotation.x = -0.45;
  target.setSize(480, 300);
  const cut = setup(wide, { shadows: false, rayScale: 0.5 });
  await cut.draw(turning, 200);
  const steady = mean(await read(below));
  for (const yaw of [1.6, 0]) {
    turning.rotation.y = yaw;
    await cut.draw(turning);
  }
  glow.emissiveIntensity = 0;
  await cut.draw(turning, 200);
  const rest = mean(await read(below));
  console.log("probes after a cut", rest.toFixed(4), "/", steady.toFixed(4));
  check(steady > 0.4 && rest < 0.1 * steady, "old light stays after a camera cut");
  cut.pass.dispose();
  console.log("probes checks passed");
  __native.sys.exit(0);
}

main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
