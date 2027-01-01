// What a spotlight projects goes where the light goes, also when rays look for its shadow. Three.js turns it by itself for a
// light without a shadow. Where nothing stands in the light, both have to give the same picture.
import * as T from "three/webgpu";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const width = 320, height = 200, target = new T.RenderTarget(width, height, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(width, height) });
  const camera = new T.PerspectiveCamera(60, width / height, 0.1, 100);
  camera.position.set(0, 6, 9);
  camera.lookAt(0, 0, 0);
  const matte = new T.MeshStandardMaterial({ color: 0xc0c0c0, roughness: 0.8 });
  // Four colors, so that a picture that is turned or mirrored is another one.
  const four = new T.DataTexture(new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 60, 60, 60, 255]), 2, 2);
  four.needsUpdate = true;

  /** The light at three places, in a scene of its own. */
  const pictures = async (light: T.SpotLight, castShadow: boolean) => {
    const scene = new T.Scene(), floor = new T.Mesh(new T.PlaneGeometry(30, 30), matte), box = new T.Mesh(new T.BoxGeometry(), matte);
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    // Rays need something to look for, and the pass a light that they trace.
    box.position.set(0, 1, 14);
    box.castShadow = true;
    const moon = new T.DirectionalLight(0xffffff, 0.05);
    moon.position.set(0, 10, 1);
    moon.castShadow = true;
    light.castShadow = castShadow;
    scene.add(floor, box, moon, light, light.target);
    const pass = createHybridPass(renderer, { shadows: true, denoiser: "off", upscaler: "off", rayScale: 1, aoSamples: 0, shadowSamples: 1, lightRadius: 0 });
    renderer.setRenderTarget(target);
    const all: Uint16Array[] = [];
    for (const x of [-3, 0, 2.5]) {
      light.position.set(x, 5, 1);
      light.target.position.set(x * 1.3, 0, -x * 0.4);
      for (let i = 0; i < 2; i++) { await next(); pass.render(scene, camera); }
      if (!pass.stats.active || pass.stats.lights !== (castShadow ? 2 : 1)) throw Error("not traced " + JSON.stringify(pass.stats));
      all.push((await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height) as Uint16Array).slice());
    }
    renderer.setRenderTarget(null);
    pass.dispose();
    return all;
  };
  // Half floats next to each other are integers next to each other.
  const different = (a: Uint16Array, b: Uint16Array) => a.reduce((n, v, i) => n + Number(Math.abs(v - b[i]!) > 2), 0);
  const settings = [0xffffff, 300, 0, 0.5, 0.3] as const;
  const plain = await pictures(new T.SpotLight(...settings), true);
  for (const [name, make] of Object.entries({
    picture: () => Object.assign(new T.SpotLight(...settings), { map: four }),
    projector: () => Object.assign(new T.ProjectorLight(...settings), { map: four }),
    frame: () => new T.ProjectorLight(...settings),
  })) {
    const own = await pictures(make(), false), traced = await pictures(make(), true);
    for (const [i, a] of own.entries()) {
      const wrong = different(a, traced[i]!), shape = different(a, plain[i]!);
      console.log("projected light", name, i, "different", wrong, "from a plain light", shape);
      if (wrong || shape < 5000) throw Error("the " + name + " is not where its light is");
    }
  }
  console.log("projected light checks passed");
  __native.sys.exit(0);
}
main().catch(e => { console.error(e.message, e.stack); __native.sys.exit(1); });
