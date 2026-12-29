// No game assets. One moving occluder, one hard cut and a change of render scale.
import * as T from "three/webgpu";
import {mrt,output,pass,positionWorld,uniform,vec4,velocity} from "three/tsl";
import type {createMotionResolve,HybridStats} from "@threert/three/hybrid";
import {surfaceLayout} from "../../../packages/three/src/hybrid/passes/surfaces/gbuffer.ts";
import {NormalMaterials} from "../../../packages/three/src/hybrid/passes/surfaces/prepass.ts";
declare const __native:{sys:{shot(path:string):void}};
const renderer=new T.WebGPURenderer({antialias:false}) as T.WebGPURenderer & {
  createMotionResolve: typeof createMotionResolve;
  getHybridStats: ()=>HybridStats|null;
};
document.body.appendChild(renderer.domElement);
await renderer.init();
renderer.setSize(innerWidth,innerHeight);
renderer.outputColorSpace=T.SRGBColorSpace;
renderer.toneMapping=T.NoToneMapping;
const scene=new T.Scene(),cam=new T.PerspectiveCamera(60,innerWidth/innerHeight,.1,12);
cam.position.z=3;
cam.coordinateSystem=renderer.coordinateSystem;
cam.updateProjectionMatrix();
const wall=new T.Mesh(new T.PlaneGeometry(10,10),new T.MeshBasicMaterial({color:0x0055dd}));
const red=new T.Mesh(new T.PlaneGeometry(.48,4),new T.MeshBasicMaterial({color:0xff1100}));
red.position.z=1;
scene.add(wall,red);
const base=pass(scene,cam);
base.setResolutionScale(.75);
base.setMRT(mrt({output,velocity}));
const inputs=[base.getTextureNode(),base.getTextureNode("depth"),base.getTextureNode("velocity")] as const;
const resolve=renderer.createMotionResolve(...inputs,cam);
const source=resolve.getTextureNode();
const pipeline=new T.RenderPipeline(renderer,vec4(source.r,source.b,source.a,1));
const options=(globalThis as typeof globalThis & {resolveTest?:string}).resolveTest;
const guideScene=new T.Scene();
const mat=new T.MeshStandardNodeMaterial();
const side=uniform(1);
mat.roughnessNode=positionWorld.x.mul(side).greaterThan(0).select(.75,.125);
const normals=new NormalMaterials();
const layout=surfaceLayout({guide:true});
normals.begin(layout,{reflectionSurfaces:new Set([mat])});
const plane=new T.PlaneGeometry(10,10);
const prepass=normals.get(mat,plane,true);
const guideMesh=new T.Mesh(plane,prepass);
guideScene.add(guideMesh);
const guide=pass(guideScene,cam);
guide.setMRT(layout.mrt);
const preview=new T.RenderPipeline(renderer,vec4(guide.getTextureNode("reflectionSurface").bbb,1));
// A slanted grille thinner than one render sample. Vary subpixel
// coverage across scanlines, then pull the entire grille out of view.
const grille=new T.Group();
const ink=new T.MeshBasicMaterial({color:0x151515});
const unit=4*Math.tan(Math.PI/6)/innerHeight;
const blade=new T.PlaneGeometry(.925*unit,5);
for(let x=-204;x<=204;x+=7){
  const mesh=new T.Mesh(blade,ink);
  mesh.position.set(x*unit,0,1);
  mesh.rotation.z=.468;
  grille.add(mesh);
}
scene.add(grille);
grille.visible=false;
const pressure=(globalThis as typeof globalThis & {resolvePressure?:boolean}).resolvePressure;
let previousWidth=0,cutNext=false;
let frame=0;
await renderer.setAnimationLoop(()=>{
  if(pressure){
    if(cutNext)resolve.reset();
    pipeline.render();
    const stats=renderer.getHybridStats();
    if(!stats?.active || stats.outputWidth!==innerWidth || stats.outputHeight!==innerHeight)
      throw Error("Missing reconstructed view");
    if(cutNext && stats.historyFrames!==1)throw Error("Explicit cut retained resized history");
    cutNext=false;
    if(!stats.dynamicResolution){
      if(frame===0)console.log("View timing unavailable");
    }else if(previousWidth && previousWidth!==stats.renderWidth){
      if(stats.historyFrames<=1)throw Error("Budget step dropped valid lighting");
      console.log("Transferred lighting history",previousWidth,stats.renderWidth);
      cutNext=true;
    }
    previousWidth=stats.renderWidth;
    frame++;
    return;
  }
  const i=frame%12;
  const original=cam.projectionMatrix.clone(),inverse=cam.projectionMatrixInverse.clone();
  if(frame>=12){
    if(frame===12){
      red.visible=false;
      base.setResolutionScale(.75);
      wall.material.color.set(0xdddddd);
      resolve.reset();
    }
    grille.visible=frame<40;
    pipeline.render();
  } else if(i<10) {
    red.position.x=i<4?-.72:i<6?.72:0;
    if(i===6){
      resolve.reset();
      wall.material.color.set(0x001100);
    }
    if(i===8)base.setResolutionScale(1);
    pipeline.render();
    const stats=renderer.getHybridStats?.();
    if(options && stats?.active && stats.upscaler==="temporal"){
      const w=i<8?192:256,h=i<8?108:144;
      if(stats.outputWidth!==256 || stats.outputHeight!==144 || stats.renderWidth!==192 || stats.renderHeight!==108)
        throw Error("Scaled the intermediate pass twice: "+JSON.stringify(stats));
      for(const node of inputs){
        if(node.value.width!==w || node.value.height!==h)throw Error("Resized a pass attachment");
      }
      // The scene pass must complete before the display node runs. A
      // second resolve would request another reset on the next frame.
      const age = i < 6 ? i + 1 : i - 5;
      if(stats.historyFrames !== age)
        throw Error("Unexpected history age at frame " + i + ": " + stats.historyFrames + " vs " + age);
      console.log("Verified display resolve",i);
    }
    if(!original.equals(cam.projectionMatrix)||!inverse.equals(cam.projectionMatrixInverse))
      throw Error("Projection leaked beyond the temporal pass");
  } else {
    side.value=i===10?1:-1;
    preview.render();
  }
  if(options)__native.sys.shot(options+"/"+frame+".png");
  frame++;
});
