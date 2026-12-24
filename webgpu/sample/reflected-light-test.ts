// The camera only sees a silver floor. A red card outside the view can
// receive sky light through a second ray, unless the black roof blocks it.
import * as T from "three/webgpu";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { shot(path: string): void; exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(10,innerWidth/innerHeight,0.1,50);
  camera.position.set(0,4,4);
  camera.lookAt(0,0,0);
  const data = new Uint8Array(64*32*4).fill(108);
  for (let i=3; i<data.length; i+=4) data[i] = 255;
  const sky = new T.DataTexture(data,64,32);
  sky.mapping = T.EquirectangularReflectionMapping;
  sky.minFilter = sky.magFilter = T.LinearFilter;
  sky.needsUpdate = true;
  scene.environment = sky;

  const floor = new T.Mesh(new T.PlaneGeometry(3.5,2.6),
    new T.MeshStandardMaterial({ color: 0xffffff, roughness: 0.06, metalness: 1 }));
  floor.rotation.x = -Math.PI/2;
  const card = new T.Mesh(new T.PlaneGeometry(6,4),
    new T.MeshStandardMaterial({ color: 0xf05426, roughness: 0.95, side: T.DoubleSide }));
  card.position.set(0,2.5,-2.5);
  const roof = new T.Mesh(new T.PlaneGeometry(12,12),
    new T.MeshBasicMaterial({ color: 0, side: T.DoubleSide }));
  roof.rotation.x = Math.PI/2;
  roof.position.set(0,4.6,0);
  roof.visible = false;
  for (const mesh of [floor,card,roof]) {
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
  }

  async function capture(pass: ReturnType<typeof createHybridPass>, target: T.Scene, name: string, frames = 5) {
    pass.resetHistory();
    for (let i=0;i<frames;i++) {
      await next();
      pass.render(target,camera);
      if (!pass.stats.active || !pass.stats.tracedSky) throw Error(JSON.stringify(pass.stats));
    }
    __native.sys.shot(__THREERT_SHOT_DIR__ + "/reflected-" + name + ".png");
    await next();
  }

  // The radiance cache brings in light from beyond the budget. A view without
  // a history has none.
  const denoiserFor = (full: boolean) => full ? "temporal" as const : "spatial" as const;
  for (const [diffuseBounces,reflectionBounces] of [[2,1],[1,2],[2,2]] as const) {
    const pass = createHybridPass(renderer,{diffuseSamples:1,diffuseBounces,reflectionSamples:8,
      reflectionBounces,aoSamples:0,raySampling:"sobol",rayScale:0.5,
      denoiser:denoiserFor(diffuseBounces === 2 && reflectionBounces === 2)});
    await capture(pass, scene, "budget-" + diffuseBounces + reflectionBounces);
    if (diffuseBounces === 2 && reflectionBounces === 2) {
      card.material.metalness = 1;
      card.material.roughness = 0.3;
      await capture(pass, scene, "metal");
      roof.visible = true;
      await capture(pass, scene, "sheltered");
      roof.visible = false;
      scene.environmentIntensity = 0.04;
      await capture(pass, scene, "dim");
      scene.environmentIntensity = 1;
      await capture(pass, scene, "restored");
    }
    pass.dispose();
  }
  // Reverse the path. A matte white receiver fills the frame. Its only
  // source of red light is the metal panel behind the camera. Reaching
  // the sky via that panel takes two diffuse-path segments, even when
  // the mirror budget is only one.
  const room = new T.Scene();
  room.environment = sky;
  camera.position.set(0,0,0.8);
  camera.lookAt(0,0,0);
  const white = new T.Mesh(new T.PlaneGeometry(0.36,0.22),
    new T.MeshStandardMaterial({ color: 0xf4f4f4, roughness: 1 }));
  const metal = new T.Mesh(new T.PlaneGeometry(6,6),
    new T.MeshStandardMaterial({ color: 0xec4314, metalness: 1, roughness: 0.08, side: T.DoubleSide }));
  metal.position.z = 1.2;
  metal.rotation.y = Math.PI;
  for (const mesh of [white, metal]) {
    mesh.castShadow = mesh.receiveShadow = true;
    room.add(mesh);
  }
  for (const diffuseBounces of [1,2] as const) {
    const pass = createHybridPass(renderer,{diffuseSamples:2,diffuseBounces,reflectionSamples:2,screenProbes:false,
      reflectionBounces:1,aoSamples:0,raySampling:"sobol",denoiser:denoiserFor(diffuseBounces === 2),rayScale:0.5});
    await capture(pass, room, "white-" + diffuseBounces);
    if (diffuseBounces === 2) {
      metal.material.roughness = 0.84;
      await capture(pass, room, "white-rough");
      metal.visible = false;
      await capture(pass, room, "white-open");
    }
    pass.dispose();
  }
  // A probe ray has one segment. The metal must have gathered light first.
  metal.visible = true;
  metal.material.roughness = 0.08;
  const probes = createHybridPass(renderer,{diffuseSamples:1,reflectionSamples:2,reflectionBounces:1,aoSamples:0,
    denoiser:"temporal",rayScale:0.5});
  await capture(probes, room, "white-probes", 90);
  if (!probes.stats.screenProbes) throw Error("The probes did not run");
  probes.dispose();
  console.log("reflected light checks passed");
  __native.sys.exit(0);
}
main().catch(e => { console.error(String(e), e.stack); __native.sys.exit(1); });
