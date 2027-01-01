// What a spotlight projects is also in the light that rays bring back. A mirror has to show the same as a camera behind it.
// A picture of one gray has to make a lamp darker by that much in the indirect light, in the fog and in a volume.
import * as T from "three/webgpu";
import { vec3 } from "three/tsl";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const width = 320, height = 192, block = 16;

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const target = new T.RenderTarget(width, height, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(width, height) });
  const camera = new T.PerspectiveCamera(40, width / height, 0.05, 100);
  const failures: string[] = [];
  /** The mean colors of the blocks of the picture, row by row. */
  const show = async (name: string, scene: T.Scene, settings: HybridOptions, frames: number) => {
    const pass = createHybridPass(renderer, { aoSamples: 0, upscaler: "off", rayScale: 1, lightRadius: 0, diagnostics: true, ...settings });
    for (let i = 0; i < frames; i++) {
      await next();
      renderer.setRenderTarget(target);
      pass.render(scene, camera);
      renderer.setRenderTarget(null);
    }
    const { stats } = pass;
    if (!stats.active || settings.volumetricFog && !stats.volumetricFog) throw Error(name + " is not traced " + JSON.stringify(stats));
    const missing = JSON.stringify(pass.diagnostics ?? "").includes("SpotLight.map");
    if (missing) failures.push(name + ": the report says that the picture is missing");
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height) as Uint16Array, stride = pixels.length / height / 4;
    pass.dispose();
    const columns = width / block, means = new Float32Array(columns * (height / block) * 3);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let c = 0; c < 3; c++) {
      means[3 * (Math.floor(y / block) * columns + Math.floor(x / block)) + c]! += T.DataUtils.fromHalfFloat(pixels[4 * (y * stride + x) + c]!) / block ** 2;
    }
    return means;
  };
  const mirrored = (means: Float32Array) => means.map((_, i) => {
    const columns = width / block, at = Math.floor(i / 3), x = at % columns;
    return means[3 * (at - x + columns - 1 - x) + i % 3]!;
  });
  const sum = (means: Float32Array) => means.reduce((a, b) => a + b, 0);
  /** How much two pictures differ, as a share of the second. */
  const apart = (a: Float32Array, b: Float32Array) => a.reduce((n, v, i) => n + Math.abs(v - b[i]!), 0) / sum(b);
  const same = (name: string, a: Float32Array, b: Float32Array, share: number) => {
    const found = apart(a, b), line = `${name}: ${(100 * found).toFixed(2)} % apart, brightness ${sum(a).toFixed(2)} and ${sum(b).toFixed(2)}`;
    console.log("projected rays", line);
    if (!(found < share) || !(sum(b) > 1)) failures.push(line);
  };
  const add = <O extends T.Object3D>(scene: T.Scene, object: O, x: number, y: number, z: number) => {
    object.position.set(x, y, z);
    object.castShadow = object.receiveShadow = true;
    scene.add(object);
    return object;
  };
  const picture = (size: number, colors: number[]) => {
    const map = new T.DataTexture(new Uint8Array(colors), size, size);
    map.needsUpdate = true;
    return map;
  };
  const matte = new T.MeshStandardMaterial({ color: 0xc0c0c0, roughness: 1 }), black = new T.MeshBasicMaterial({ color: 0, side: T.DoubleSide });

  // The lamp shines on a wall behind the camera, which a mirror shows. From behind the mirror the camera sees the wall itself.
  const four = picture(2, [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 60, 60, 60, 255]);
  const settings = [0xffffff, 200, 0, 0.4, 0.3] as const;
  const lamps: Record<string, () => T.SpotLight> = {
    plain: () => new T.SpotLight(...settings),
    picture: () => Object.assign(new T.SpotLight(...settings), { map: four }),
    projector: () => Object.assign(new T.ProjectorLight(...settings), { map: four }),
    frame: () => new T.ProjectorLight(...settings),
  };
  let plain: Float32Array | undefined;
  for (const [name, make] of Object.entries(lamps)) for (const castShadow of name === "picture" ? [true, false] : [true]) {
    const scene = new T.Scene(), lamp = add(scene, make(), 1, 1.5, 3);
    lamp.castShadow = castShadow;
    add(scene, lamp.target, -0.6, 0.2, 8);
    add(scene, new T.Mesh(new T.PlaneGeometry(30, 30), matte), 0, 0, 8).rotation.y = Math.PI;
    const mirror = add(scene, new T.Mesh(new T.PlaneGeometry(30, 30), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 })), 0, 0, 0);
    const wall = async (z: number) => {
      mirror.visible = z > 0;
      camera.position.set(0, 0, z);
      camera.lookAt(0, 0, 0);
      return show(name, scene, { diffuseSamples: 0, reflectionSamples: 1, denoiser: "off" }, 3);
    };
    const reflected = await wall(2), direct = mirrored(await wall(-2));
    same(name + (castShadow ? " in a mirror" : " without a shadow in a mirror"), reflected, direct, 0.04);
    if (!plain) plain = reflected;
    else if (!(apart(reflected, plain) > 0.2)) failures.push(name + ": the mirror shows a plain light");
  }

  const gray = picture(1, [64, 64, 64, 255]);
  /** The same with a gray picture in the lamp, and with a darker lamp. */
  const darker = async (name: string, build: (scene: T.Scene) => T.SpotLight, own: HybridOptions, frames: number) => {
    const shots: Float32Array[] = [];
    for (const map of [gray, null]) {
      const scene = new T.Scene(), lamp = build(scene);
      lamp.castShadow = true;
      if (map) lamp.map = map;
      else lamp.intensity *= 64 / 255;
      shots.push(await show(name, scene, { denoiser: "temporal", diffuseSamples: 1, reflectionSamples: 1, ...own }, frames));
    }
    same(name, shots[0]!, shots[1]!, 0.03);
  };
  camera.position.set(0, 0, 0);
  camera.lookAt(0, 0, -1);
  // The camera sees a wall, and the lamp only shines on the one across from it.
  await darker("indirect light", scene => {
    for (const z of [-4, 4]) add(scene, new T.Mesh(new T.PlaneGeometry(12, 12), matte), 0, 0, z).rotation.y = z < 0 ? 0 : Math.PI;
    const lamp = add(scene, new T.SpotLight(0xffffff, 300, 0, 0.5), 0, 2, 1);
    add(scene, lamp.target, 0, 0, 4);
    return lamp;
  }, {}, 40);
  for (const cutout of [false, true]) await darker(cutout ? "fog with cut-outs" : "fog", scene => {
    scene.fog = new T.FogExp2(0, 0.05);
    add(scene, new T.Mesh(new T.PlaneGeometry(80, 80), black), 0, 0, -14);
    // Out of the way. All that it does is to give the rays a test.
    if (cutout) add(scene, new T.Mesh(new T.PlaneGeometry(1, 1), new T.MeshBasicMaterial({ alphaMap: four, alphaTest: 0.5 })), 0, 30, 5);
    const lamp = add(scene, new T.SpotLight(0xffffff, 2000, 0, 0.5), 0, 6, -8);
    add(scene, lamp.target, 0, 0, -8);
    return lamp;
  }, { volumetricFog: true }, 40);
  await darker("volume", scene => {
    const smoke = new T.VolumeNodeMaterial();
    smoke.scatteringNode = (() => vec3(20)) as unknown as typeof smoke.scatteringNode;
    add(scene, new T.Mesh(new T.PlaneGeometry(30, 30), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.035 })), 0, 0, -3);
    add(scene, new T.Mesh(new T.PlaneGeometry(30, 30), black), 0, 0, 6);
    add(scene, new T.Mesh(new T.BoxGeometry(6, 3, 2), smoke), 0, 0, 3).castShadow = false;
    const lamp = add(scene, new T.SpotLight(0xffffff, 300, 0, 0.7), 0, 5, 3);
    add(scene, lamp.target, 0, 0, 3);
    return lamp;
  }, { denoiser: "off", diffuseSamples: 0 }, 3);
  if (failures.length) throw Error(failures.join("; "));
  console.log("projected rays checks passed");
  __native.sys.exit(0);
}
main().catch(e => { console.error(e.message, e.stack); __native.sys.exit(1); });
