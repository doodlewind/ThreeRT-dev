// Warm real hidden and out-of-view draws. A hidden red panel would cover
// the whole frame if a zero-count group leaked color or depth.
import * as T from "three/webgpu";
import { uniform, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code:number):void; shot(path:string):void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

async function main() {
  const renderer = new T.WebGPURenderer({canvas:__threertGpuCanvas,antialias:false});
  renderer.setSize(innerWidth,innerHeight,false);
  await renderer.init();
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-3.2,3.2,2,-2,0.1,40);
  camera.position.z = 2;
  const mirror = new T.Mesh(new T.PlaneGeometry(8,5),
    new T.MeshStandardMaterial({metalness:1,roughness:0.04,color:0xffffff}));
  const panel = new T.PlaneGeometry(2.4,3);
  function emitter(x:number, value:number) {
    const amount = uniform(value);
    // Its back is towards the mirror.
    const m = new T.MeshBasicNodeMaterial({side:T.DoubleSide});
    m.colorNode = vec3(0.2,0.5,1).mul(amount);
    const mesh = new T.Mesh(panel,m);
    mesh.position.set(x,0,4);
    return {amount,mesh};
  }
  const a = emitter(-1.4,0.35), b = emitter(1.4,0.92);
  const hidden = new T.Mesh(new T.PlaneGeometry(10,6),new T.MeshBasicNodeMaterial({color:0xff0000}));
  hidden.visible=false;
  hidden.position.z=1;
  const withHook = hidden.clone(), optOut = hidden.clone();
  withHook.onBeforeRender = ()=>{throw new Error("hidden object callback");};
  optOut.userData.threeRTPrewarm=false;
  scene.add(mirror,a.mesh,b.mesh,hidden,withHook,optOut);
  for(const prewarm of [false,true]) {
    const pass = createHybridPass(renderer,{prewarm,shadows:false,aoSamples:0,denoiser:"off",reflectionSamples:1});
    const prefix = prewarm ? "on" : "off";
    a.amount.value=0.35;
    const draw = async (name:string, count=0) => {
      await next();
      pass.resetHistory();
      pass.render(scene,camera);
      const s=pass.stats;
      check(s.active && s.prewarmedDraws===count && s.instances===3 &&
        s.programmedMaterials===2 && s.materialPrograms===1 && !s.skippedMeshes && !s.fallbackMaterials &&
        !hidden.visible && !renderer.getRenderObjectFunction(), name+" "+JSON.stringify(s));
      __native.sys.shot(__THREERT_SHOT_DIR__+"/warm-"+prefix+"-"+name+".png");
    };
    await draw("first",prewarm ? 3 : 0);
    await draw("steady");
    check(!pass.stats.materialUploadBytes && !pass.stats.blasBuilds && !pass.stats.tlasBuilt,"steady upload");
    a.amount.value=0.76;
    await draw("edit");
    check(pass.stats.materialUploadBytes===4 && !pass.stats.blasBuilds && !pass.stats.tlasBuilt,"uniform update");
    scene.add(a.mesh);
    await draw("order");
    scene.add(b.mesh);
    pass.dispose();
  }
  await next();
  console.log("prewarm checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error),error.stack); __native.sys.exit(1); });
