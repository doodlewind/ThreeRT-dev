// Only the GPU backing changes. The game, pointer coordinates and HUD stay in
// 960 by 540 logical units. Lock both Three sizing APIs so scene code cannot
// unknowingly change sample counts midway through a fixed comparison.
import { fire } from '../../runtime/js/core/fire.ts';

export function controlHeight(renderer:any,height:number) {
  let ratio=height/540;
  const setPixelRatio=renderer.setPixelRatio.bind(renderer);
  renderer.setPixelRatio=()=>setPixelRatio(ratio);
  if(typeof renderer.setDrawingBufferSize==='function'){
    const size=renderer.setDrawingBufferSize.bind(renderer);
    renderer.setDrawingBufferSize=(w:number,h:number)=>size(w,h,ratio);
  }
  if(typeof renderer.setSize==='function'){
    const setSize=renderer.setSize.bind(renderer);
    renderer.setSize=(w:number,h:number,style?:boolean)=>{
      const full=w>=480&&h>=270&&Math.abs(w/h-16/9)<0.05;
      return setSize(full?960:w,full?540:h,style);
    };
  }
  setPixelRatio(ratio);
  return (next:number)=>{
    if(next/540!==ratio)setPixelRatio(ratio=next/540);
  };
}

// FrameBudget in the native owner observes asynchronous GPU timestamps,
// CPU work and device heat. Leave simulation time and CSS pixels alone.
export function installViewport(renderer:any,boot:any) {
  if(!boot||(!boot.fixed&&!boot.adaptive))return;
  const setHeight=controlHeight(renderer,boot.adaptive ? boot.initialHeight : boot.resolution);
  if(!boot.adaptive)return;
  const updates:Set<(height:number)=>void> = boot.viewportUpdates ??= new Set();
  updates.add(setHeight);
  renderer.addEventListener?.('dispose',()=>updates.delete(setHeight));
}

// Effect composers may own their own color/depth targets. Notify their
// resize handlers once, after all live renderers report the new backing.
// The stage, HUD and pointer coordinates stay in logical pixels.
export function resizeViewport(boot:any,height:number,host:any=globalThis){
  if(!boot?.adaptive||!Number.isInteger(height)||height<(boot.targetFps===30?288:270)||
     height>boot.resolution||height===boot.initialHeight)return;
  boot.initialHeight=height;
  for(const resize of boot.viewportUpdates??[])resize(height);
  if(boot.tune!=='stock'&&typeof host.dispatchEvent==='function'){
    const prop=Object.getOwnPropertyDescriptor(host,'devicePixelRatio');
    if(prop?.writable)host.devicePixelRatio=height/540;
    fire(host,new Event('resize'));
  }
}
