// Test native compileAsync through the real Three renderer and ray device.
import * as T from "three/webgpu";
import { lights, positionWorld, uniform, vec3 } from "three/tsl";
import { createHybridPass, enableHybridRayTracing } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: {sys:{exit(code:number):void;shot(path:string):void}};
const next=()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
function check(ok: unknown, reason:string) { if(!ok)throw Error(reason); }

async function main(){
  const r=new T.WebGPURenderer({canvas:__threertGpuCanvas,antialias:false});
  r.setSize(innerWidth,innerHeight,false);
  const camera=new T.OrthographicCamera(-3.2,3.2,2,-2,.1,20);
  camera.position.z=2;
  const scene=new T.Scene();
  const pane = new T.MeshStandardNodeMaterial({metalness:1,roughness:.03});
  pane.receivedShadowPositionNode=positionWorld.add(vec3(.75,0,0));
  const mirror=new T.Mesh(new T.PlaneGeometry(10,5),pane);
  mirror.receiveShadow=true;
  const sun=new T.DirectionalLight(0xffffff,1.5);
  sun.castShadow=true;
  sun.position.set(1,0,10);
  const paint=new T.MeshStandardNodeMaterial({side:T.DoubleSide});
  const color=uniform(1);
  paint.colorNode=vec3(0.08,0.7,1).mul(color);
  paint.lightsNode=lights([new T.AmbientLight(0xffffff,Math.PI)]);
  const panel=new T.Mesh(new T.BoxGeometry(2,2,.2),Array.from({length:6},()=>paint));
  panel.position.z=4;
  panel.castShadow=true;
  scene.add(mirror,sun,panel);
  const opts={denoiser:"temporal",rayScale:0.5,reflectionSamples:1,aoSamples:0,
    diffuseSamples:0,lightRadius:0,shadowSamples:1,diagnostics:true} as const;
  const original=r.compileAsync;
  const rt=enableHybridRayTracing(r,opts);
  let callbacks=0,reported=0,total=0;
  scene.onBeforeRender=()=>{ callbacks++; };
  // init must still be owned by Three, including the compile() alias.
  const native = GPUDevice.prototype.createComputePipelineAsync;
  const submit:number[]=[];
  const entries:string[]=[];
  let ready=0,scheduled=0;
  // Measure only the four device calls. JS planning, module translation
  // and the total time spent waiting for readiness are separate costs.
  GPUDevice.prototype.createComputePipelineAsync=function(desc) {
    if (!desc.label?.startsWith("ThreeRT ")) return native.call(this,desc);
    const begin=performance.now();
    if (!scheduled) scheduled=begin;
    const pending=native.call(this,desc);
    submit.push(performance.now()-begin);
    entries.push(desc.compute.entryPoint!);
    return pending.then(result=>{ready=performance.now();return result});
  };
  const start=performance.now();
  try {
    await r.compile(scene,camera,null,e=>{
      check(e.lengthComputable && e.loaded>reported && e.loaded<=e.total,"progress");
      reported=e.loaded; total=e.total;
    });
  } finally {
    GPUDevice.prototype.createComputePipelineAsync=native;
  }
  const compileMS=performance.now()-start;
  check(entries.join(",")==="main,resolve,reproject,accumulate","device entries "+entries);
  console.log("compile timings",JSON.stringify({submit:submit.reduce((a,b)=>a+b,0),max:Math.max(...submit),
    ready:ready-scheduled,total:compileMS}));
  check(reported>0 && reported===total && callbacks===1 && r.initialized,"init or progress "+JSON.stringify([reported,total,callbacks]));
  check(!rt.stats.active && !rt.diagnostics && !r.getMRT() && !r.getRenderTarget(),"compile changed view");
  const draw=async(name:string,source:string)=>{
    await next();
    const elapsed=performance.now();
    r.render(scene,camera);
    const s=rt.stats;
    check(s.active && s.pipelineSource===source && s.instances===2 && s.materialGroups===6 &&
      !s.fallbackMaterials && !s.partialMaterials && !s.skippedMeshes,name+" "+JSON.stringify(s));
    console.log("compile draw",name,s.pipelineSource,performance.now()-elapsed,s.historyFrames,s.blasBuilds);
    __native.sys.shot(__THREERT_SHOT_DIR__+"/compile-"+name+".png");
  };
  await draw("first","compileAsync");
  await draw("steady","cache");
  const previous=JSON.stringify(rt.stats);
  const diagnostic=rt.diagnostics;
  const other=new T.Scene();
  const m=new T.MeshStandardMaterial({color:0xffff00});
  other.add(new T.Mesh(new T.SphereGeometry(),m));
  await r.compileAsync(other,camera);
  check(previous===JSON.stringify(rt.stats) && diagnostic===rt.diagnostics,"preview changed active report");
  await draw("resume","cache");
  check(rt.stats.historyFrames>=3 && !rt.stats.blasBuilds && !rt.stats.tlasBuilt &&
    !rt.stats.materialUploadBytes && !rt.stats.instanceUpdates,"preview changed live history "+JSON.stringify(rt.stats));
  await next();
  r.render(other,camera);
  check(rt.stats.pipelineSource==="compileAsync" && rt.stats.instances===1,"prepared second scene");
  await draw("return","cache");
  await next();
  r.render(other,camera);
  check(rt.stats.pipelineSource==="cache" && rt.stats.instances===1,"variant switch rebuilt the pipeline");
  rt.dispose();
  check(r.compileAsync===original,"compile hook not restored");
  const cold=createHybridPass(r,opts);
  await next();
  cold.render(scene,camera);
  check(cold.stats.pipelineSource==="render" && cold.stats.active,"cold source");
  __native.sys.shot(__THREERT_SHOT_DIR__+"/compile-cold.png");
  await next();
  cold.dispose();
  const prepared=createHybridPass(r,opts);
  await prepared.compileAsync(scene,camera);
  check(!prepared.stats.active && !prepared.diagnostics,"manual preview changed status");
  await next();
  prepared.render(scene,camera);
  check(prepared.stats.pipelineSource==="compileAsync" && prepared.stats.active,"manual source");
  __native.sys.shot(__THREERT_SHOT_DIR__+"/compile-manual.png");
  await next();
  prepared.dispose();

  // Low-level pass.render() is an explicit view choice, including an
  // unmarked offscreen render target that never gets presented.
  const target=new T.RenderTarget(innerWidth,innerHeight,{type:T.HalfFloatType});
  const offscreen=createHybridPass(r,opts);
  r.setRenderTarget(target);
  try {
    await offscreen.compileAsync(scene,camera);
    check(r.getRenderTarget()===target && !offscreen.stats.active,"explicit target changed");
    await next();
    offscreen.render(scene,camera);
    check(offscreen.stats.active && offscreen.stats.pipelineSource==="compileAsync","offscreen source");
    check(r.getRenderTarget()===target && !target.texture.userData.threeRTMainView,"offscreen target");
  } finally {
    r.setRenderTarget(null);
    offscreen.dispose();
    target.dispose();
  }
  console.log("compile API checks passed",compileMS,reported);
  __native.sys.exit(0);
}
main().catch(e=>{console.error(String(e),e.stack);__native.sys.exit(1)});
