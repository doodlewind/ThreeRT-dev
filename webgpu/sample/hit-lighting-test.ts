// The panels face a mirror behind the camera. Only secondary-hit shaders
// can reproduce the light/UV response in the reflected views.
import * as T from "three/webgpu";
import { Discard, float, Fn, lights, output, uniform, uv, vec3, vec4 } from "three/tsl";
import { RectAreaLightTexturesLib } from "three/addons/lights/RectAreaLightTexturesLib.js";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: {sys:{shot(path:string):void;exit(code:number):void}};
const next=()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
function check(ok:unknown,msg:string){if(!ok)throw Error(msg)}

async function main() {
  T.RectAreaLightNode.setLTC(RectAreaLightTexturesLib.init());
  const r=new T.WebGPURenderer({canvas:__threertGpuCanvas,antialias:false});
  r.setSize(innerWidth,innerHeight,false);
  await r.init();
  const pass=createHybridPass(r,{reflectionSamples:1,aoSamples:0,rayScale:1,lightRadius:0,
    reflectionMode:"hardware",denoiser:"off",diagnostics:true,effects:"world"});
  const camera=new T.OrthographicCamera(-4.5,4.5,3,-3,.1,20);
  camera.position.z=2;
  const scene=new T.Scene();
  scene.background=new T.Color(0);
  const mirrorMat=new T.MeshStandardNodeMaterial({metalness:1,roughness:.025});
  mirrorMat.lightsNode=lights([]);
  const mirror=new T.Mesh(new T.PlaneGeometry(10,7),mirrorMat);
  const sun=new T.DirectionalLight(0xffffff,2);
  sun.position.z=-4;sun.position.y=0;
  const lamp=new T.RectAreaLight(0xff8040,3,5,2);
  lamp.position.set(0,-1.5,1);
  lamp.rotation.y=Math.PI;
  scene.add(mirror,sun,lamp);
  function panel(name:string,x:number,y:number,m:T.Material,z=4) {
    const o=new T.Mesh(new T.PlaneGeometry(2.5,2.5),m);
    o.name=name;
    o.rotation.y=Math.PI;
    o.position.set(x,y,z);
    scene.add(o);
    return o;
  }
  const gain=uniform(.12);
  const lit=new T.MeshStandardNodeMaterial({roughness:1});
  lit.lightsNode=lights([sun]);
  lit.outputNode=vec4(output.rgb.mul(vec3(uv(),gain)),output.a);
  panel("lit",-3,1.5,lit);
  const unlit=new T.MeshBasicNodeMaterial({color:new T.Color(.8,.6,.4)});
  unlit.outputNode=output.mul(vec4(.5,1,gain,1));
  panel("unlit",0,1.5,unlit);
  const blend=new T.MeshBasicNodeMaterial({transparent:true,depthWrite:false,color:0xff0000});
  blend.outputNode=vec4(output.rgb,output.a.mul(gain));
  panel("layer",3,1.5,blend);
  panel("under",3,1.5,new T.MeshBasicMaterial({color:0x0000ff}),5);

  const local=new T.MeshStandardNodeMaterial({roughness:1});
  local.lightsNode=lights([lamp]);
  panel("local",-3,-1.5,local);
  panel("scene",0,-1.5,new T.MeshStandardMaterial({roughness:1}));
  const dark=new T.MeshStandardNodeMaterial();
  dark.lightsNode=lights([]);
  panel("empty",3,-1.5,dark);

  async function shot(name:string,direct=false) {
    await next();
    camera.lookAt(0,0,direct?4:0);
    if(direct) r.render(scene,camera);
    else {
      pass.render(scene,camera);
      const {draws,counts}=pass.diagnostics!;
      check(pass.stats.active && !counts.risk && !counts.raster && counts.partial===3,
        JSON.stringify(draws.filter(d=>d.coverage!=="full")));
      check(draws.filter(d=>d.compiled.includes("outputNode")).length===3,"missing outputNode");
      check(draws.filter(d=>d.issues.some(i=>i.reason==="area-light")).length===2,"missing area-light");
    }
    __native.sys.shot(__THREERT_SHOT_DIR__+"/hit-light-"+name+".png");
  }
  await shot("lit");
  await shot("direct",true);
  gain.value=.81;
  await shot("gain");
  check(!pass.stats.blasBuilds && !pass.stats.tlasBuilt,"outputNode uniform rebuilt geometry");
  sun.intensity=0;
  await shot("area");
  lamp.width=.5;
  await shot("narrow");
  lamp.rotation.y=0;
  await shot("back");

  // Only the reflected panel sees this light. It never enters the scene list.
  const privateLight=new T.AmbientLight(0xffffff,.2);
  lit.lightsNode=lights([privateLight]);
  lit.needsUpdate=true;
  const create=()=>createHybridPass(r,{reflectionSamples:1,aoSamples:0,rayScale:.5,
    reflectionMode:"hardware",denoiser:"temporal"});
  let temporal=create();
  async function history(name:string,from:number,frames:number) {
    for(let i=0;i<frames;i++) {
      await next();
      temporal.render(scene,camera);
      const expected=Math.min(from+i,12);
      check(temporal.stats.active && temporal.stats.historyFrames===expected,
        "material light history expected "+expected+", got "+temporal.stats.historyFrames);
    }
    __native.sys.shot(__THREERT_SHOT_DIR__+"/hit-light-private-"+name+".png");
  }
  // A change takes no history from the view, and the reflection still follows it.
  await history("dim",1,12);
  privateLight.intensity=1;
  await history("soon",13,12);
  temporal.dispose();
  temporal=create();
  await history("bright",1,12);
  temporal.dispose();

  // No alpha test or transparency hint. A discard hidden in a TSL Fn
  // requires non-opaque BLAS sections and a matching depth/normal pass.
  scene.clear().add(mirror);
  const edge=uniform(.3);
  const color=new T.MeshBasicNodeMaterial();
  color.colorNode=Fn(()=>{Discard(uv().x.lessThan(edge));return vec4(1,0,0,1)})();
  color.maskNode=uv().y.greaterThan(.25);
  const fragment=new T.MeshBasicNodeMaterial();
  const cut=Fn(([x,limit]:[T.Node<"float">,T.Node<"float">])=>{
    Discard(x.lessThan(limit));
    return vec4(0,1,0,1);
  }).setLayout({name:"cutAt",type:"vec4",inputs:[{name:"x",type:"float"},{name:"limit",type:"float"}]});
  fragment.fragmentNode=cut(uv().x,edge);
  const opacity=new T.MeshBasicNodeMaterial({color:0x0000ff});
  opacity.opacityNode=Fn(()=>{Discard(uv().x.lessThan(edge));return float(1)})();
  panel("red",-3,0,color);
  panel("green",0,0,fragment);
  panel("blue",3,0,opacity);
  async function masked(name:string,n:number,direct=false) {
    await next();
    camera.lookAt(0,0,direct?4:0);
    if(direct) r.render(scene,camera);
    else {
      pass.render(scene,camera);
      check(pass.stats.maskedGroups===n && !pass.diagnostics!.counts.risk && !pass.diagnostics!.counts.raster,
        JSON.stringify(pass.diagnostics!.draws));
    }
    __native.sys.shot(__THREERT_SHOT_DIR__+"/hit-light-"+name+".png");
  }
  await masked("holes",3);
  await masked("raw",3,true);
  edge.value=.7;
  await masked("moved",3);
  check(!pass.stats.blasBuilds && !pass.stats.tlasBuilt,"discard edge rebuilt geometry");
  edge.value=.3;
  mirrorMat.colorNode=Fn(()=>{Discard(uv().y.lessThan(.5));return vec4(1)})();
  mirrorMat.needsUpdate=true;
  await masked("prepass",4);
  mirrorMat.colorNode=null;
  mirrorMat.needsUpdate=true;
  await masked("restored",3);
  await next();
  pass.dispose();r.dispose();
  console.log("hit lighting checks passed");
  __native.sys.exit(0);
}
main().catch(e=>{console.error(String(e),e.stack);__native.sys.exit(1)});
