import * as T from "three/webgpu";
import {makeLightRoom,setupRoomView} from "./relight-room.ts";

declare const __native:{sys:{shot(path:string):void}};
const options=(globalThis as typeof globalThis & {roomTest?: {
  directory:string;stride:number;reverse?:boolean;turn?:boolean;
}}).roomTest;
const renderer=new T.WebGPURenderer({antialias:false});
document.body.appendChild(renderer.domElement);
await renderer.init();
const room=makeLightRoom();
setupRoomView(renderer,room.camera);
if(options?.reverse)room.emitters.children.reverse();
if (options && (room.project().x>=-1 || !room.directBlocked())) throw Error("Invalid off-camera lighting fixture");
const controls=renderer as T.WebGPURenderer & {
  getHybridStats?:()=>Record<string,unknown>;
  setIndirectDiffuseVisible?:(show:boolean)=>void;
  setIndirectSpecularVisible?:(show:boolean)=>void;
};
let frame=0;
const stride=options?.stride??90;
const started=performance.now();
// Let the visible wall converge, turn completely away and come back.
// Repeat with the key switched off while the wall is out of view, and wait
// until its light is gone. The camera cut discards screen history. The
// radiance cache keeps the room.
function returnToWall(t:number) {
  const span=stride+4;
  const away=t<2*span && t%span>=stride;
  room.state(t<span+stride+1?1:0,0);
  if(away) room.camera.lookAt(0.17,1.4,20);
  controls.setIndirectSpecularVisible?.(false);
  renderer.render(room.scene,room.camera);
  const stats=controls.getHybridStats?.();
  if(!stats?.active || !stats.radianceCache)
    throw Error("No radiance cache "+JSON.stringify(stats));
  const id=[stride-2,span,span+3,span+stride-2,2*span,2*span+3*stride-2].indexOf(t);
  if(id>=0){
    console.log("return",id,stats.historyFrames);
    __native.sys.shot(options!.directory+"/0"+id+".png");
  }
}
await renderer.setAnimationLoop(()=>{
  if(options?.turn) { returnToWall(frame++); return; }
  const t=options ? frame : Math.floor((performance.now()-started)*0.03);
  const step=Math.floor(t/stride)%12;
  const phase=t%stride;
  const k=T.MathUtils.smoothstep(phase/stride,0.06,0.65);
  const stage=step>9?1:step;
  room.state(stage,k);
  if(phase===0 && step===6)room.emitters.children.reverse();
  controls.setIndirectDiffuseVisible?.(step!==10);
  controls.setIndirectSpecularVisible?.(step!==11);
  renderer.render(room.scene,room.camera);
  if(options) {
    const s=controls.getHybridStats?.();
    if (!s?.active || !s.tracedSky || s.lights!==11 || s.diffuseBounces!==2 || s.reflectionMode!=="hardware")
      throw Error("Incomplete lighting "+JSON.stringify(s));
    if(phase===0 || phase===Math.floor(stride*0.38) || phase===stride-2){
      console.log("room",step,phase,JSON.stringify({age:s.historyFrames,regions:s.localLightRegions,cacheBytes:s.radianceCacheBytes,moving:s.movingInstances,x:room.project().x}));
      const id=(step<10?"0":"")+step;
      __native.sys.shot(options.directory+"/"+id+(phase===stride-2?"":phase===0?"-start":"-move")+".png");
    }
  }
  frame++;
});
