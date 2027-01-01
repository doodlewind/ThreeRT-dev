// Test native compileAsync through the real Three renderer and ray device.
import * as T from "three/webgpu";
import { lights, pass, positionWorld, uniform, uv, vec3, vec4 } from "three/tsl";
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
  const opts={denoiser:"temporal",rayScale:0.5,shadowRayScale:0.5,reflectionSamples:1,aoSamples:0,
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
  // Measure only the device calls. JS planning, module translation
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
  // No accumulateDiffuse: no rays are asked for that it would keep anything of.
  check(entries.join(",")==="traceShadows,resolve,reproject,accumulateShadows,accumulateReflections,filterReflections,resolveRadiance,chooseCells,gatherLight,hitOffsets,groupHits,traceHits,shadeHits,indirectLight","device entries "+entries);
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
  // A single-shot draw has no later frame to complete a deferred pass.
  const cold=createHybridPass(r,{...opts,backgroundCompile:true});
  await next();
  cold.render(scene,camera);
  check(cold.stats.pipelineSource==="render" && cold.stats.active,"cold source");
  __native.sys.shot(__THREERT_SHOT_DIR__+"/compile-cold.png");
  await next();
  cold.dispose();
  // Compare with compile-cold on the same device, including a grouped
  // mesh, a material light list and a displaced shadow receiver.
  const prepared=createHybridPass(r,opts);
  await prepared.compileAsync(scene,camera);
  check(!prepared.stats.active && !prepared.diagnostics,"manual preview changed status");
  await next();
  prepared.render(scene,camera);
  check(prepared.stats.pipelineSource==="compileAsync" && prepared.stats.active,"manual source");
  __native.sys.shot(__THREERT_SHOT_DIR__+"/compile-manual.png");
  await next();
  prepared.dispose();

  // A loader added programs between preview and presentation. The original
  // Three draw must be possible while the changed variant is pending.
  const live=createHybridPass(r,{...opts,backgroundCompile:true});
  try {
    await live.compileAsync(other,camera);
    await r.setAnimationLoop(()=>{});
    await next();
    live.render(scene,camera);
    check(!live.stats.active && live.stats.rasterReason==="pipeline-compiling","defer late variant");
    await live.compileAsync(scene,camera);
    await next();
    live.render(scene,camera);
    check(live.stats.active && live.stats.pipelineSource==="compileAsync" &&
      live.stats.instances===2,"activate deferred variant");
    await next();
    live.render(scene,camera);
    check(live.stats.active && live.stats.pipelineSource==="cache","reuse deferred variant");

    // The first cutout needs more of the shader than all before it, and a
    // second one just a new switch case. Their primary draws remain visible
    // while the mirror continues to trace the rest of the scene.
    const cutout=(x:number, vertical:boolean)=>{
      const m=new T.MeshBasicNodeMaterial({side:T.DoubleSide,alphaTest:.5,color:vertical?0x00ff00:0xff0000});
      m.opacityNode=vertical?uv().y:uv().x;
      const o=new T.Mesh(new T.PlaneGeometry(.8,.8),m);
      o.position.set(x,0,1);
      o.castShadow=true;
      scene.add(o);
      return o;
    };
    const first=cutout(-2,false);
    await next();
    live.render(scene,camera);
    check(live.stats.active && live.stats.pipelineSource==="cache" && live.stats.instances===2 &&
      live.stats.pendingMeshes===1 && live.stats.pendingPrograms===1,"first mask waits "+JSON.stringify(live.stats));
    await live.compileAsync(scene,camera);
    await next();
    live.render(scene,camera);
    check(live.stats.active && live.stats.instances===3,"first mask");
    const second=cutout(2,true);
    await next();
    live.render(scene,camera);
    check(live.stats.active && live.stats.pipelineSource==="cache" && live.stats.instances===3 &&
      live.stats.pendingMeshes===1 && live.stats.pendingPrograms===1,
      "pending surface "+JSON.stringify(live.stats));
    check(live.diagnostics?.draws.some(d=>d.objectId===second.id && d.role==="raster" &&
      d.issues.some(i=>i.reason==="surface-compiling")),"pending draw diagnostic");
    __native.sys.shot(__THREERT_SHOT_DIR__+"/compile-pending.png");
    await live.compileAsync(scene,camera);
    await next();
    live.render(scene,camera);
    check(live.stats.active && live.stats.pipelineSource==="compileAsync" && live.stats.instances===4 &&
      !live.stats.pendingMeshes && !live.stats.pendingPrograms,"activate new mask");
    __native.sys.shot(__THREERT_SHOT_DIR__+"/compile-admitted.png");
    for(const visible of [false,true]){
      first.visible=visible;
      await live.compileAsync(scene,camera);
      await next();
      live.render(scene,camera);
      check(live.stats.active && live.stats.pipelineSource==="cache" && live.stats.instances===(visible?4:3) &&
        !live.stats.pendingPrograms,"reuse subset of coverage cases");
    }
    second.material.opacityNode=uv().x.mul(uv().y);
    second.material.needsUpdate=true;
    await next();
    live.render(scene,camera);
    check(live.stats.active && live.stats.pendingMeshes===1 && live.stats.pendingPrograms===1,
      "changed mask did not wait for a new case");
    // The resident switch still contains the new case when it leaves view.
    // The active pipeline covers every visible surface again.
    second.visible=false;
    await next();
    live.render(scene,camera);
    check(live.stats.active && live.stats.pipelineSource==="cache" && live.stats.instances===3 &&
      !live.stats.pendingMeshes && !live.stats.pendingPrograms,"hidden pending surface forced a raster frame");
    second.visible=true;
    await next();
    live.render(scene,camera);
    check(live.stats.active && live.stats.pipelineSource==="cache" && live.stats.instances===3 &&
      live.stats.pendingMeshes===1 && live.stats.pendingPrograms===1,"returning surface bypassed the active switch");
    await live.compileAsync(scene,camera);
    await next();
    live.render(scene,camera);
    check(live.stats.active && live.stats.instances===4 && !live.stats.pendingPrograms,"activate changed mask");
    // A solid surface that waits already casts its shadow. One needs a program, the other just
    // more of the common material.
    const waiting=[new T.MeshStandardNodeMaterial({colorNode:vec3(uv(),0)}),new T.MeshPhysicalMaterial({iridescence:1})];
    for(const [i,material] of waiting.entries()){
      const o=new T.Mesh(new T.BoxGeometry(.5,.5,.1),material),name=i?"trait":"solid";
      o.position.set(2,i?1.5:-1.5,1);
      o.castShadow=true;
      scene.add(o);
      await next();
      live.render(scene,camera);
      check(live.stats.active && live.stats.pipelineSource==="cache" && live.stats.instances===5+i &&
        live.stats.pendingMeshes===1 && live.stats.pendingPrograms===1-i,name+" waits "+JSON.stringify(live.stats));
      check(live.diagnostics?.draws.some(d=>d.objectId===o.id && d.coverage==="partial" &&
        d.issues.some(i=>i.reason==="surface-compiling")),name+" draw diagnostic");
      __native.sys.shot(__THREERT_SHOT_DIR__+"/compile-"+name+"-pending.png");
      await live.compileAsync(scene,camera);
      await next();
      live.render(scene,camera);
      check(live.stats.pipelineSource==="compileAsync" && live.stats.instances===5+i && !live.stats.pendingMeshes,name+" is there");
      __native.sys.shot(__THREERT_SHOT_DIR__+"/compile-"+name+"-admitted.png");
    }
    for(const o of scene.children.slice(3) as T.Mesh<T.BufferGeometry,T.Material>[]){o.removeFromParent();o.material.dispose();o.geometry.dispose();}
  } finally {
    await r.setAnimationLoop(null);
    live.dispose();
  }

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
  // A quality controller can rebuild the post stack and repaint immediately
  // after a draw. Sampling that frame's stale MSAA depth is invalid on WebGPU.
  const tracked = enableHybridRayTracing(r,opts);
  const depthPass = pass(other,camera,{samples:4});
  let writes = 0;
  other.onBeforeRender = ()=>{ writes++; };
  try {
    await next();
    for (const samples of [4,4,0,4]) {
      depthPass.options.samples = samples;
      depthPass.renderTarget.samples = samples;
      const post = new T.RenderPipeline(r);
      post.outputNode = vec4(vec3(depthPass.getTextureNode("depth")),1);
      post.render();
      post.dispose();
    }
    check(writes===3,"same-frame depth pass draws "+writes);
    await next();
  } finally {
    tracked.dispose();
    depthPass.dispose();
  }
  console.log("compile API checks passed",compileMS,reported);
  __native.sys.exit(0);
}
main().catch(e=>{console.error(String(e),e.stack);__native.sys.exit(1)});
