// The receiver is visible at z=0. A card behind the camera blocks the
// fourth light (green) and eleventh light (blue) at different positions.
import * as T from "three/webgpu";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

async function main() {
  const renderer = new T.WebGPURenderer({canvas: __threertGpuCanvas, antialias: false});
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-3.2,3.2,2,-2,0.1,20);
  camera.position.z = 2;
  const plane = new T.Mesh(new T.PlaneGeometry(8,5), new T.MeshStandardMaterial({roughness:1}));
  plane.receiveShadow = true;
  const card = new T.Mesh(new T.PlaneGeometry(0.65,1), new T.MeshStandardMaterial({side:T.DoubleSide}));
  card.castShadow = true;
  card.position.set(0.9,0,4);
  const fill = new T.DirectionalLight(0xff0000,1.2);
  fill.position.z = 8;
  scene.add(plane,card,fill);
  const lamps = Array.from({length:11},(_,i) => {
    const lamp = i === 10 ? new T.PointLight(0x0000ff,1.8,32,0) : new T.DirectionalLight(0x00ff00,i === 3 ? 1.5 : 0);
    lamp.position.set(i === 10 ? 4 : 0,0,8);
    lamp.castShadow = true;
    scene.add(lamp);
    return lamp;
  });
  for (const adaptive of [false,true]) {
    const pass = createHybridPass(renderer,{shadows:true, lightRadius:0, shadowSamples:1, aoSamples:0,
      maxShadowLights:11, denoiser:adaptive ? "temporal" : "off", rayScale:adaptive ? 0.5 : 1,
      raySampling:adaptive ? "adaptive" : "sobol"});
    const draw = async (n:number, name:string) => {
      for(const [i,l] of lamps.entries()) l.visible = i < n;
      await next();
      pass.render(scene,camera);
      if(!pass.stats.active || pass.stats.lights !== n) throw Error(name+JSON.stringify(pass.stats));
      if (adaptive && name === "back" && pass.stats.historyFrames < 2)
        throw Error("lamps that came back restarted the light of the whole view");
      __native.sys.shot(__THREERT_SHOT_DIR__ + "/shadows-" + (adaptive ? "half-" : "full-") + name + ".png");
    };
    await draw(11,"all");
    await draw(4,"four");
    await draw(3,"three");
    // A lamp that comes back has a new shadow, so the two frames with 11 lights must be equal. The 2x2 sample sequence
    // keeps running, so compare them at the same phase.
    if (adaptive) await draw(3,"hold");
    await draw(11,"back");
    // Change the live mask without changing the pipeline or the light list.
    lamps[3]!.intensity = lamps[10]!.intensity = 0;
    await draw(11,"dark");
    lamps[0]!.intensity = 1.5;
    await draw(11,"first");
    lamps[0]!.intensity = 0;
    lamps[3]!.intensity = 1.5;
    lamps[10]!.intensity = 1.8;
    await draw(11,"relit");
    lamps[10]!.shadow.intensity = 0.5;
    await draw(11,"strength");
    lamps[10]!.shadow.intensity = 1;
    lamps[10]!.shadow.camera.layers.set(2);
    await draw(11,"layers");
    lamps[10]!.shadow.camera.layers.set(0);
    await next();
    pass.dispose();
  }
  for (const maxShadowLights of [undefined, 1]) {
    const pass = createHybridPass(renderer, { shadows: true, maxShadowLights, lightRadius:0, denoiser:"off" });
    await next();
    pass.render(scene,camera);
    if (pass.stats.lights !== (maxShadowLights ?? 3)) throw Error("incorrect default or reduced light budget");
    await next();
    pass.dispose();
  }
  console.log("extra shadow checks passed");
  __native.sys.exit(0);
}
main().catch(e=>{ console.error(e.stack); __native.sys.exit(1); });
