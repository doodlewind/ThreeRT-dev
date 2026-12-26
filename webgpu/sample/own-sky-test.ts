// A material can carry the environment of the scene as its own map, to set how strong it is. Walls must block that sky
// like any other, only the light of the sky may follow the strength, and a map that is another picture stays as it is.
import * as T from "three/webgpu";
import { createHybridPass } from "@threert/three/hybrid";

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
  const width = 480, height = 240;
  const target = new T.RenderTarget(width, height, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(width, height) });
  // The mean around the middle of the left and the right half, where the two sheets are.
  const read = async () => {
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height) as Uint16Array, stride = pixels.length / height / 4;
    return [0.25, 0.75].map(middle => {
      let sum = 0, count = 0;
      for (let y = Math.round(0.4 * height); y < 0.6 * height; y++) for (let x = Math.round((middle - 0.05) * width); x < (middle + 0.05) * width; x++) {
        sum += T.DataUtils.fromHalfFloat(pixels[(y * stride + x) * 4 + 1]!);
        count++;
      }
      return sum / count;
    }) as [number, number];
  };
  const white = (value: number) => {
    const sky = new T.DataTexture(new Float32Array(64 * 32 * 4).fill(value), 64, 32, T.RGBAFormat, T.FloatType);
    sky.mapping = T.EquirectangularReflectionMapping;
    sky.minFilter = sky.magFilter = T.LinearFilter;
    sky.needsUpdate = true;
    return sky;
  };
  const sky = white(1), other = white(0.5), scene = new T.Scene();
  scene.environment = sky;
  const plaster = new T.MeshStandardMaterial({ color: 0x909090, roughness: 1 }), room = new T.Group();
  const slab = (w: number, h: number, d: number, x: number, y: number, z: number) => {
    const mesh = new T.Mesh(new T.BoxGeometry(w, h, d), plaster);
    mesh.position.set(x, y, z);
    room.add(mesh);
  };
  for (const y of [-0.2, 3.2]) slab(5, 0.4, 7, 0, y, 0);
  for (const x of [-2.2, 2.2]) slab(0.4, 3.8, 7, x, 1.5, 0);
  for (const z of [-3.2, 3.2]) slab(5, 3.8, 0.4, 0, 1.5, z);
  // A lamp behind the camera, which every sheet can see.
  const lamp = new T.Mesh(new T.PlaneGeometry(3.6, 2.6), new T.MeshStandardMaterial({ color: 0, emissive: 0xffffff, emissiveIntensity: 8, side: T.DoubleSide }));
  lamp.position.set(0, 1.5, 2.9);
  scene.add(room, lamp);
  const sheets = [-0.55, 0.55].map(x => {
    const sheet = new T.Mesh(new T.PlaneGeometry(0.9, 0.9), plaster as T.Material);
    sheet.position.set(x, 1.5, 0.6);
    scene.add(sheet);
    return sheet;
  });
  const camera = new T.PerspectiveCamera(32, width / height, 0.05, 60);
  camera.position.set(0, 1.5, 2.6);
  camera.lookAt(0, 1.5, 0);
  // Both sheets are in every picture, and Three gives them one shader if only their maps differ.
  const settings = { shadows: false, aoSamples: 0, diffuseSamples: 1, reflectionSamples: 1, denoiser: "temporal", upscaler: "off", rayScale: 1 } as const;
  const measure = async (left: T.Material, right: T.Material) => {
    const pass = createHybridPass(renderer, settings);
    sheets[0]!.material = left;
    sheets[1]!.material = right;
    for (let i = 0; i < 40; i++) {
      await next();
      renderer.setRenderTarget(target);
      pass.render(scene, camera);
      renderer.setRenderTarget(null);
      check(pass.stats.active, "tracing inactive " + pass.stats.rasterReason);
    }
    const result = await read();
    pass.dispose();
    return result;
  };
  const kinds: [string, () => T.MeshStandardMaterial][] = [
    ["matte", () => new T.MeshStandardMaterial({ roughness: 1 })],
    ["metal", () => new T.MeshStandardMaterial({ roughness: 0.15, metalness: 1 })],
    ["varnish", () => new T.MeshPhysicalMaterial({ roughness: 0.6, clearcoat: 1, clearcoatRoughness: 0.1 })],
    ["clear", () => new T.MeshStandardMaterial({ color: 0, roughness: 0.15, transparent: true })],
    ["smoke", () => new T.MeshStandardMaterial({ roughness: 1, transparent: true })],
  ];
  const near = (a: number, b: number, share: number) => Math.abs(a - b) <= share * Math.max(a, b);
  for (const [name, make] of kinds) {
    const plain = make(), own = make(), foreign = make(), show = (...values: number[]) => values.map(v => v.toFixed(4)).join(" ");
    own.envMap = sky;
    foreign.envMap = other;
    // Outside, the whole sky is open.
    room.visible = lamp.visible = false;
    const open = await measure(plain, own);
    scene.environmentIntensity = 1.5;
    const strong = (await measure(plain, plain))[1];
    scene.environmentIntensity = 0.5;
    own.envMapIntensity = 1.5;
    const raised = await measure(foreign, own);
    scene.environmentIntensity = 1;
    console.log("own sky", name, "open", show(...open), "stronger", show(raised[1], strong), "another map", show(raised[0]));
    check(near(open[0], open[1], 0.02), name + " differs from the sky of the scene");
    check(near(raised[1], strong, 0.03), name + " loses its own strength");
    check(near(raised[0], 0.5 * open[0], 0.06), name + " loses its own map");
    // In a closed room there is no sky, whatever the strength.
    room.visible = true;
    const dark = await measure(foreign, own);
    lamp.visible = true;
    const lit = await measure(plain, own);
    console.log("own sky", name, "closed", show(dark[1], dark[0]), "by a lamp", show(...lit));
    check(dark[1] < 0.01 * open[0], "the sky lights " + name + " in a closed room");
    check(near(dark[0], raised[0], 0.02), name + " loses its own map in a room");
    // What the open sky could add at most stays far below the lamp.
    check(lit[1] > 0.97 * lit[0] && lit[1] < lit[0] + 0.55 * open[0], "the lamp follows the strength of the sky on " + name);
    // The rays have no sky to make stronger.
    own.envMapIntensity = 1;
    scene.environmentIntensity = 0;
    lamp.visible = false;
    const alone = await measure(foreign, own);
    scene.environmentIntensity = 1;
    check(near(alone[1], open[0], 0.06), name + " loses its map in a scene without a sky: " + show(alone[1], open[0]));
  }
  console.log("own sky checks passed");
  __native.sys.exit(0);
}

main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
