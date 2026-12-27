// At 641×401 the strips cover columns 241, 297 and 399. The first and
// last sit on the wall, with different shading normals. The middle strip
// is in front of the wall, out from under the red and blue shadows.
import * as T from "three/webgpu";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

async function main() {
  const renderer = new T.WebGPURenderer({canvas: __threertGpuCanvas, antialias: false});
  renderer.setSize(innerWidth,innerHeight,false);
  await renderer.init();
  const scene = new T.Scene();
  const orthographic = new T.OrthographicCamera(-3.205,3.205,2.005,-2.005,0.1,20);
  const fov = 2*Math.atan(2.005/2)*180/Math.PI;
  const perspective = new T.PerspectiveCamera(fov,641/401,0.1,20);
  const matte = new T.MeshStandardMaterial({roughness:1});
  const wall = new T.Mesh(new T.PlaneGeometry(8,5),matte);
  wall.receiveShadow = true;
  scene.add(wall);
  const edge = new T.PlaneGeometry(0.008,2);
  const normal = edge.getAttribute("normal");
  for (let i=0;i<normal.count;i++) normal.setXYZ(i,0,Math.sqrt(0.75),0.5);
  const strips = [-0.79,-0.23,0.79].map(x => {
    const strip = new T.Mesh(edge,matte);
    strip.position.set(x,0,x === -0.23 ? 0.8 : 0.002);
    strip.receiveShadow = true;
    scene.add(strip);
    return strip;
  });

  // Two blockers behind the camera cast complementary shadows. The
  // fourth light writes a separate layer in the array of RGB masks.
  for (const layer of [1,2]) {
    const card = new T.Mesh(new T.PlaneGeometry(10,8),new T.MeshBasicMaterial({side:T.DoubleSide}));
    card.position.set(layer === 1 ? -7 : 5,0,4);
    card.layers.set(layer);
    card.castShadow = true;
    scene.add(card);
  }
  const lamps = [0xff0000,0x00ff00,0x000000,0x0000ff].map((color,i) => {
    const lamp = new T.DirectionalLight(color,1.5);
    lamp.position.set(i === 1 ? 0 : -4,0,8);
    lamp.shadow.camera.layers.set(i === 1 ? 2 : 1);
    lamp.castShadow = true;
    scene.add(lamp);
    return lamp;
  });

  // Keep each narrow strip centred on the same pixel for both cameras.
  // Also exercise the basic mask without the additional texture array.
  for (const [lights,camera] of [[4,orthographic],[2,perspective]] as const) {
    camera.position.z = 2;
    lamps.forEach((l,i) => { l.visible = i < lights; });
    for (const mesh of strips) {
      const ratio = camera === perspective ? 1 - mesh.position.z / 2 : 1;
      mesh.position.x *= ratio;
      mesh.scale.x = ratio;
    }
    for (const scale of [1,0.5] as const) {
      const pass = createHybridPass(renderer,{shadows:true,maxShadowLights:4,lightRadius:0,shadowSamples:1,
        rayScale:scale,denoiser:scale < 1 ? "temporal" : "off",upscaler:"off",aoSamples:0});
      // At half rate a strip has a ray of its own in one frame of four. It keeps that in the others.
      for (let i=0;i<(scale < 1 ? 14 : 1);i++) {
        await next();
        pass.render(scene,camera);
      }
      if (!pass.stats.active || pass.stats.lights !== lights) throw Error(JSON.stringify(pass.stats));
      __native.sys.shot(__THREERT_SHOT_DIR__+"/thin-"+lights+"-"+scale+".png");
      await next();
      pass.dispose();
    }
  }
  console.log("thin shadow checks passed");
  __native.sys.exit(0);
}
main().catch(e => {console.error(e.stack);__native.sys.exit(1);});
