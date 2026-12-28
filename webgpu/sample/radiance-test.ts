// Surfaces off screen light the ones in view through the radiance cache. It
// must agree with long uncached paths, follow every change and never leak.
// Probes would average the rays that read it, and have a test of their own.
import * as T from "three/webgpu";
import { lights } from "three/tsl";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const size = 128;
type Box = [left: number, top: number, right: number, bottom: number];

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const target = new T.RenderTarget(size, size, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(size, size) });
  const read = async ([left, top, right, bottom]: Box) => {
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, size, size) as Uint16Array;
    const stride = pixels.length / size / 4, sum = [0, 0, 0];
    let count = 0;
    for (let y = Math.round(top * size); y < bottom * size; y++) for (let x = Math.round(left * size); x < right * size; x++) {
      for (let c = 0; c < 3; c++) sum[c]! += T.DataUtils.fromHalfFloat(pixels[(y * stride + x) * 4 + c]!);
      count++;
    }
    return sum.map(v => v / count);
  };
  const mean = (rgb: number[]) => rgb.reduce((a, b) => a + b) / 3;

  function setup(scene: T.Scene, settings: HybridOptions = {}) {
    const pass = createHybridPass(renderer, {
      shadows: true, shadowSamples: 1, aoSamples: 0, diffuseSamples: 1, reflectionSamples: 1, rayScale: 1,
      denoiser: "temporal", upscaler: "off", samplingCounters: true, screenProbes: false, ...settings,
    });
    const draw = async (camera: T.Camera, frames = 1) => {
      for (let i = 0; i < frames; i++) {
        await next();
        renderer.setRenderTarget(target);
        pass.render(scene, camera);
        renderer.setRenderTarget(null);
        check(pass.stats.active, "tracing inactive " + pass.stats.rasterReason);
      }
      const c = settings.samplingCounters === false ? null : await pass.readSamplingCounters();
      const lookups = c ? c.cacheHits + c.cacheMisses : 0;
      return { hits: lookups ? c!.cacheHits / lookups : 0, lookups, updates: c?.cacheUpdates ?? 0, counts: c };
    };
    return { pass, draw };
  }
  // Every path is traced to the end, with no history of any kind.
  const reference = async (scene: T.Scene, camera: T.Camera, box: Box, options: HybridOptions = {}) => {
    const view = setup(scene, { denoiser: "off", diffuseSamples: 64, reflectionSamples: 16, diffuseBounces: 4,
      reflectionBounces: 4, shadowSamples: 16, samplingCounters: false, ...options });
    await view.draw(camera, 2);
    check(!view.pass.stats.radianceCache && view.pass.stats.radianceCacheReason === "temporal-required", "cached reference");
    const value = await read(box);
    view.pass.dispose();
    return value;
  };
  // A cell takes the share of the gloss from the diffuse light of a surface by the angle of the ray, a full path by the
  // angle of each lamp. On a rough surface that is no metal this makes the cells up to 3% brighter with every bounce.
  const near = (name: string, value: number[], expected: number[], tolerance: number) => {
    const error = mean(value.map((v, i) => Math.abs(v - expected[i]!))) / Math.max(mean(expected), 1e-6);
    console.log("radiance", name, value.map(v => v.toFixed(4)).join(" "), "/", expected.map(v => v.toFixed(4)).join(" "),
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
  const cold = await view.draw(camera);
  check(view.pass.stats.radianceCache && view.pass.stats.radianceCacheBytes > 0, "cache inactive");
  check(!cold.hits && cold.lookups && cold.updates, "first frame " + JSON.stringify(cold.counts));
  const warm = await view.draw(camera, 40);
  check(warm.hits > 0.8, "cache never filled " + warm.hits);
  near("settled", await read(box), lit, 0.08);

  // Cells belong to the world, so a cut keeps them. A reset doesn't.
  const other = camera.clone();
  other.position.x = 0.4;
  check((await view.draw(other)).hits > 0.7, "a camera cut emptied the cache");
  view.pass.resetHistory();
  check(!(await view.draw(camera)).hits, "a reset kept old light");
  // Rays land around the camera whatever its lens. If a long one made the cells finer, they would fill the table.
  {
    const box = new T.Mesh(new T.BoxGeometry(60, 20, 60), new T.MeshStandardMaterial({ color: 0x909090, side: T.BackSide }));
    const counted = [];
    for (const angle of [60, 6]) {
      const lens = new T.PerspectiveCamera(angle, 1, 0.1, 200), inside = setup(new T.Scene().add(box));
      lens.position.set(0, 0, 25);
      counted.push((await inside.draw(lens, 20)).counts!.cacheCells);
      inside.pass.dispose();
    }
    console.log("radiance cells through a wide and a long lens", ...counted);
    check(counted[0]! > 1000 && counted[1]! < 1.5 * counted[0]!, "a long lens makes finer cells " + counted);
  }
  await view.draw(camera, 40);

  // Nothing announces a new colour on a surface off screen.
  panel.material.color.set(0x2040ff);
  const blue = await reference(scene, camera, box);
  await view.draw(camera, 90);
  near("recoloured", await read(box), blue, 0.12);
  panel.material.color.set(0xff8040);
  await view.draw(camera, 90);
  near("restored", await read(box), lit, 0.1);

  // A weak lamp that flickers is no reason to forget the strong one, with a
  // range or without.
  const weak = new T.PointLight(0xffffff, 0.02);
  weak.position.set(0, 2, 0);
  scene.add(weak);
  for (const range of [12, 0]) {
    weak.distance = range;
    for (let i = 0; i < 24; i++) {
      weak.intensity = i % 2 ? 0 : 0.02;
      await view.draw(camera, 2);
    }
    near("flicker " + range, await read(box), lit, 0.08);
  }
  scene.remove(weak);
  await view.draw(camera, 40);

  // The only lamp takes all of the light with it, within a second.
  lamp.intensity = 0;
  await view.draw(camera, 60);
  const residue = mean(await read(box)) / mean(lit);
  console.log("radiance residue", residue.toFixed(4));
  check(residue < 0.05, "light outlived its lamp " + residue);
  await view.draw(camera, 20);
  lamp.intensity = 40;
  await view.draw(camera, 90);
  near("relit", await read(box), lit, 0.08);
  view.pass.dispose();

  // Cells send the light of a gloss to all sides. The lobe of this panel faces
  // the floor, which therefore receives a little less.
  const rough = panel.material;
  panel.material = new T.MeshStandardMaterial({ color: 0x804020, roughness: 0.26, metalness: 0.5 });
  const noMirror = { reflectionSamples: 0 };
  const sheen = await reference(scene, camera, box, noMirror);
  const glossy = setup(scene, noMirror);
  await glossy.draw(camera, 60);
  near("glossy panel", await read(box), sheen, 0.12);
  glossy.pass.dispose();
  panel.material = rough;

  // Rays that leave a surface with lights of its own find their ambient light
  // where they miss. The floor blocks most of it here.
  const own = new T.MeshStandardNodeMaterial({ color: 0xff8040, roughness: 1 });
  own.lightsNode = lights([new T.AmbientLight(0xffffff, 1)]);
  const lamplit = panel.material;
  panel.material = own as unknown as typeof lamplit;
  lamp.intensity = 0;
  const glow = await reference(scene, camera, box);
  check(mean(glow) > 0.002, "a material lost its own ambient light " + glow);
  const listed = setup(scene);
  // Until cells fill, paths end on the panel and see its light unblocked.
  // That history is ten times too bright and needs longer to fade.
  await listed.draw(camera, 320);
  near("own ambient", await read(box), glow, 0.12);
  listed.pass.dispose();
  panel.material = lamplit;
  lamp.intensity = 40;

  // Every way of scheduling the rays reads the same cells.
  const unglossy = { reflectionSamples: 0 };
  const matteOnly = await reference(scene, camera, box, unglossy);
  for (const [name, options] of Object.entries<HybridOptions>({
    sorted: { materialBinning: true, samplingCounters: false },
    adaptive: { raySampling: "adaptive" },
    half: { rayScale: 0.5 },
    diffuse: unglossy,
    "hit reuse": { reflectionMode: "hit-reuse" },
    "screen first": { reflectionMode: "screen-first" },
  })) {
    const variant = setup(scene, options);
    const state = await variant.draw(camera, 40);
    check(variant.pass.stats.radianceCache, name + " without a cache");
    check(!state.counts || state.hits > 0.8, name + " never filled the cache " + state.hits);
    if (name === "sorted") check(variant.pass.stats.materialBinning, "inline " + variant.pass.stats.materialBinningReason);
    near(name, await read(box), options === unglossy ? matteOnly : lit, 0.07);
    variant.pass.dispose();
  }

  // One room is lit. A thin wall keeps the next one dark, floor and all.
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
  const polish = new T.Mesh(new T.PlaneGeometry(1, 2), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 }));
  polish.position.set(2.5, 1.2, -1.98);
  rooms.add(polish);
  const bulb = new T.PointLight(0xffffff, 3, 20);
  bulb.position.set(-2, 1.5, 0);
  bulb.castShadow = true;
  rooms.add(bulb);
  const inside = new T.PerspectiveCamera(75, 1, 0.05, 30);
  const all: Box = [0.05, 0.05, 0.95, 0.95];
  const leak = setup(rooms, { samplingCounters: false });
  inside.position.set(-0.4, 1.5, 1.6);
  inside.lookAt(-4, 0.8, -2);
  await leak.draw(inside, 40);
  const bright = mean(await read(all));
  inside.position.set(0.5, 1.5, 1.6);
  inside.lookAt(4, 0.8, -2);
  await leak.draw(inside, 60);
  const dark = mean(await read(all));
  inside.lookAt(0, 0, -1.5);
  await leak.draw(inside, 60);
  const foot = mean(await read(all));
  console.log("radiance rooms", bright.toFixed(4), dark.toFixed(6), foot.toFixed(6));
  check(bright > 0.1 && dark < 0.006 * bright && foot < 0.006 * bright, "light passed through a wall");
  leak.pass.dispose();

  // A mirror needs more detail than a cell holds. It still finds the bounced
  // light of what it shows, here a floor behind the camera without any lamp.
  // The room is grey: the reference ends after four segments, and in a bright room much light bounces on. It has no
  // gloss, as a cell only knows how much light arrives, and at such a flat angle it matters from where.
  const hall = new T.Scene();
  const shell = new T.Mesh(new T.BoxGeometry(8, 4, 8), new T.MeshPhysicalMaterial({ color: 0x888888, roughness: 1, specularIntensity: 0, side: T.DoubleSide }));
  shell.position.y = 2;
  shell.castShadow = shell.receiveShadow = true;
  const uplight = new T.SpotLight(0xffffff, 60, 0, 0.6, 0.3);
  uplight.position.set(2, 0.5, 0);
  uplight.target.position.set(2, 4, 0);
  uplight.castShadow = true;
  const glass = new T.Mesh(new T.PlaneGeometry(6, 3), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 }));
  glass.position.set(0, 1.6, -3.95);
  hall.add(shell, uplight, uplight.target, glass);
  const visitor = new T.PerspectiveCamera(30, 1, 0.1, 60);
  visitor.position.set(0, 2, 1.5);
  visitor.lookAt(0, 1.2, -4);
  const behind: Box = [0.3, 0.45, 0.7, 0.6];
  const reflected = await reference(hall, visitor, behind);
  check(mean(reflected) > 0.005, "dark reference " + reflected);
  for (const [name, options] of Object.entries<HybridOptions>({
    mirror: {}, "mirror sorted": { materialBinning: true, samplingCounters: false }, "mirror half": { rayScale: 0.5 },
  })) {
    const variant = setup(hall, options);
    await variant.draw(visitor, 80);
    near(name, await read(behind), reflected, 0.05);
    // Nothing but bounced light is left here, and it fades from cell to cell.
    uplight.intensity = 0;
    await variant.draw(visitor, 120);
    const rest = mean(await read(behind)) / mean(reflected);
    console.log("radiance", name, "residue", rest.toFixed(4));
    check(rest < 0.15, name + " kept the light of its lamp " + rest);
    uplight.intensity = 60;
    variant.pass.dispose();
  }

  // Without a history there is nothing to accumulate.
  const spatial = setup(scene, { denoiser: "spatial" });
  const none = await spatial.draw(camera);
  check(spatial.pass.stats.radianceCacheReason === "temporal-required" && !spatial.pass.stats.radianceCacheBytes &&
    !none.lookups && !none.updates, "cache without a history");
  spatial.pass.dispose();

  // Diffuse rays stand in for the reflection of a plain fully rough material.
  // Without them it needs its own. A map can still make the same surface glossy.
  floor.material.roughness = 1;
  const single = setup(scene, { raySampling: "adaptive", diffuseSamples: 0, reflectionSamples: 4 });
  const plain = (await single.draw(camera)).counts!;
  check(!plain.reflectionBypasses && plain.reflectionSamples >= plain.receivers, "matte surface lost its only rays");
  single.pass.dispose();
  const budget = setup(scene, { raySampling: "adaptive", diffuseSamples: 3, reflectionSamples: 4 });
  const matte = (await budget.draw(camera)).counts!;
  check(matte.reflectionBypasses === matte.receivers && !matte.reflectionSamples, "unused rays on a matte surface");
  const roughnessMap = new T.DataTexture(new Uint8Array([0, 45, 0, 255]), 1, 1);
  roughnessMap.needsUpdate = true;
  floor.material.roughnessMap = roughnessMap;
  floor.material.needsUpdate = true;
  const mapped = (await budget.draw(camera, 2)).counts!;
  check(mapped.reflectionSamples >= mapped.receivers && !mapped.reflectionBypasses, "dropped mapped reflections");
  floor.material.roughnessMap = null;
  floor.material.roughness = 0.02;
  floor.material.needsUpdate = true;
  const mirror = (await budget.draw(camera, 2)).counts!;
  check(mirror.singleReflection > 0.8 * mirror.receivers, "mirror budget changed");
  budget.pass.dispose();
  roughnessMap.dispose();

  console.log("radiance checks passed");
  __native.sys.exit(0);
}
main().catch(error => {
  console.error(String(error), error.stack);
  __native.sys.exit(1);
});
