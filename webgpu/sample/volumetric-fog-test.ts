// The light in the scene's fog, where the answer is known: as bright as a room that glows evenly, the sun and lamps by
// the phase function, nothing in a shadow, three.js's own density at every depth, and its fixed color behind the cells.
import * as T from "three/webgpu";
import { vec3 } from "three/tsl";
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
  const width = 480, height = 288;
  const target = new T.RenderTarget(width, height, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(width, height) });
  const camera = new T.PerspectiveCamera(20, width / height, 0.05, 400), flat = new T.OrthographicCamera(-3, 3, 1.8, -1.8, 2, 100);
  const settings = { aoSamples: 0, diffuseSamples: 1, reflectionSamples: 1, denoiser: "temporal", upscaler: "off", rayScale: 1, volumetricFog: true } as const;
  /** The mean around a place in the picture, from zero to one. */
  const show = async (scene: T.Scene, places: number[] = [0.5], view: T.Camera = camera, frames = 60) => {
    const pass = createHybridPass(renderer, settings);
    for (let i = 0; i < frames; i++) {
      await next();
      renderer.setRenderTarget(target);
      pass.render(scene, view);
      renderer.setRenderTarget(null);
      check(pass.stats.active, "tracing inactive " + pass.stats.rasterReason);
    }
    check(pass.stats.volumetricFog && pass.stats.volumetricFogBytes > 0, "no light in the fog");
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height) as Uint16Array, stride = pixels.length / height / 4;
    pass.dispose();
    return places.map(place => {
      let sum = 0, count = 0;
      for (let y = Math.round(0.45 * height); y < 0.55 * height; y++) for (let x = Math.round((place - 0.03) * width); x < (place + 0.03) * width; x++) {
        sum += T.DataUtils.fromHalfFloat(pixels[(y * stride + x) * 4 + 1]!);
        count++;
      }
      return sum / count;
    });
  };
  const failures: string[] = [];
  const near = (name: string, found: number, expected: number, share: number) => {
    const line = `${name}: ${found.toFixed(4)}, expected ${expected.toFixed(4)}`;
    console.log(line);
    if (!(Math.abs(found - expected) <= share * Math.abs(expected) + 0.0005)) failures.push(line);
  };
  const phase = (cosine: number, g = 0.2) => (1 - g * g) / (4 * Math.PI * (1 + g * g - 2 * g * cosine) ** 1.5);
  const density = 0.05, left = (z: number, d = density) => Math.exp(-((d * z) ** 2));
  const box = (scene: T.Scene, material: T.Material, size: [number, number, number], at: [number, number, number]) => {
    const mesh = new T.Mesh(new T.BoxGeometry(...size), material);
    mesh.position.set(...at);
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
  };
  const black = new T.MeshBasicMaterial({ color: 0 });

  // Every ray ends on a wall of the same light.
  const glow = new T.Scene();
  box(glow, new T.MeshStandardMaterial({ color: 0, emissive: 0xffffff, side: T.DoubleSide }), [30, 30, 30], [0, 0, 0]);
  glow.fog = new T.FogExp2(0xffffff, 0.1);
  near("glowing room", (await show(glow))[0]!, 1, 0.02);

  // The sun from the side, and from the back.
  const outside = (wall: number, fog: T.Fog | T.FogExp2 = new T.FogExp2(0, density)) => {
    const scene = new T.Scene(), sun = new T.DirectionalLight(0xffffff, 20);
    sun.position.set(1, 0, 0);
    sun.castShadow = true;
    scene.add(sun);
    scene.fog = fog;
    box(scene, black, [80, 80, 1], [0, 0, -wall - 0.5]);
    return { scene, sun };
  };
  const side = 20 * phase(0), own = new T.Color(0x404040).g;
  near("sun", (await show(outside(12).scene))[0]!, side * (1 - left(12)), 0.02);
  const back = outside(12);
  back.sun.position.set(0, 0.6, -0.8);
  back.scene.children.at(-1)!.castShadow = false;
  near("towards the sun", (await show(back.scene))[0]!, 20 * phase(0.8) * (1 - left(12)), 0.02);
  near("linear fog", (await show(outside(12, new T.Fog(0x404040, 4, 30)).scene))[0]!, side * T.MathUtils.smoothstep(12, 4, 30), 0.02);
  near("flat picture", (await show(outside(12).scene, [0.5], flat))[0]!, side * (1 - left(12)), 0.02);
  // Behind the cells the fog has its own color.
  near("far wall", (await show(outside(100, new T.FogExp2(0x404040, 0.02)).scene))[0]!,
    side * (1 - left(60, 0.02)) + own * (left(60, 0.02) - left(100, 0.02)), 0.02);
  // Neither has a sky, however three.js or the application draws it.
  const open = () => {
    const { scene } = outside(12, new T.FogExp2(0x404040, 0.02));
    scene.children.at(-1)!.position.y = 100;
    return scene;
  };
  const sky = side * (1 - left(60, 0.02)) + 0.5 * left(60, 0.02), half = new T.Color().setRGB(0.5, 0.5, 0.5);
  const node = open(), plain = open(), cleared = open(), dome = open();
  node.backgroundNode = vec3(0.5);
  near("background", (await show(node))[0]!, sky, 0.02);
  plain.background = half;
  plain.backgroundIntensity = 0.25;
  near("plain background", (await show(plain))[0]!, sky, 0.02);
  check(!plain.backgroundNode && plain.background === half, "the background of the scene has changed");
  renderer.setClearColor(half);
  near("cleared background", (await show(cleared))[0]!, sky, 0.02);
  renderer.setClearColor(0, 0);
  const around = new T.Mesh(new T.SphereGeometry(200), new T.MeshBasicMaterial({ color: half, side: T.BackSide, fog: false, depthWrite: false }));
  dome.add(around);
  near("dome", (await show(dome))[0]!, sky, 0.02);
  // The cells of a flat picture begin at its near plane.
  around.scale.setScalar(61 / 200);
  near("dome within the cells", (await show(dome, [0.5], flat))[0]!, 0.5, 0.002);
  // What has no fog in three.js has none here.
  const sign = outside(12);
  sign.scene.children.at(-1)!.visible = false;
  box(sign.scene, new T.MeshBasicMaterial({ color: half, fog: false }), [80, 80, 1], [0, 0, -12.5]);
  near("no fog on a material", (await show(sign.scene))[0]!, 0.5, 0.002);
  // A pane takes the fog in front of it along.
  const pane = outside(12), glass = new T.Mesh(new T.PlaneGeometry(9, 9), new T.MeshBasicMaterial({ color: 0, transparent: true, opacity: 0.4 }));
  glass.position.z = -5;
  pane.scene.add(glass);
  near("pane", (await show(pane.scene))[0]!, side * (0.4 * (1 - left(5)) + 0.6 * (1 - left(12))), 0.02);
  // A roof over the right half.
  const roof = outside(12);
  roof.sun.position.set(0, 1, 0);
  box(roof.scene, black, [20, 0.2, 40], [10, 6, 0]);
  const [lit, dark] = await show(roof.scene, [0.25, 0.75]);
  near("beside a roof", lit!, side * (1 - left(12)), 0.03);
  near("under a roof", dark!, 0, 0);
  // Two lamps, one of them behind a board.
  const lamps = new T.Scene(), at = new T.Vector3(0, 6, -8);
  lamps.fog = new T.FogExp2(0, density);
  box(lamps, black, [80, 80, 1], [0, 0, -16.5]);
  for (const y of [6, -6]) {
    const lamp = new T.PointLight(0xffffff, 400, 0, 2);
    lamp.position.set(0, y, at.z);
    lamp.castShadow = true;
    lamps.add(lamp);
  }
  box(lamps, black, [80, 0.1, 80], [0, -4, 0]);
  let sum = 0;
  for (let i = 0; i < 1600; i++) {
    const z = (i + 0.5) / 100, away = at.clone().add(new T.Vector3(0, 0, z)), d = away.length();
    sum += 400 / d ** 2 * phase(-away.z / d) * (left(z - 0.005) - left(z + 0.005));
  }
  near("lamp", (await show(lamps))[0]!, sum, 0.04);
  check(!failures.length, failures.join("; "));
  console.log("volumetric fog checks passed");
}

main().then(() => __native.sys.exit(0), error => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  __native.sys.exit(1);
});
