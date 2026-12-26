// The only bright objects are behind the camera. A shutter can interrupt
// the reflected segment without ever crossing the visible camera rays.
import * as T from "three/webgpu";

declare const __native: {sys: {shot(name:string):void}};
const capture=(globalThis as typeof globalThis & {glassTest?:{directory:string;stride:number}}).glassTest;
const renderer=new T.WebGPURenderer({antialias:false});
document.body.appendChild(renderer.domElement);
await renderer.init();
renderer.setSize(innerWidth,innerHeight);
renderer.toneMapping=T.AgXToneMapping;
renderer.toneMappingExposure=1.19;
const scene=new T.Scene();
const camera=new T.PerspectiveCamera(45,innerWidth/innerHeight,0.06,40);
camera.position.set(0,1.4,5);
camera.lookAt(0,1.4,0);
const controls=renderer as T.WebGPURenderer & {
  getHybridStats?:()=>Record<string,unknown>;
  setIndirectSpecularVisible?:(show:boolean)=>void;
};
const black=new T.MeshStandardMaterial({color:0,metalness:1,roughness:1});
function box(x:number,z:number,w:number,h:number,m=black) {
  const o=new T.Mesh(new T.BoxGeometry(w,h,0.045),m);
  o.castShadow=true;
  o.position.set(x,1.4,z);
  scene.add(o);
  return o;
}
const wall=box(0,-2,20,12);
const shutter=box(0,6,7,5);
const frame=new T.MeshStandardMaterial({color:0,emissive:0x303237});
box(-2.84,0.04,0.07,3.2,frame);
box(2.84,0.04,0.07,3.2,frame);
const front=box(0,1.0,0.72,2,frame);
const pane=new T.MeshStandardMaterial({color:0x000000,metalness:0,roughness:0.045,
  opacity:0.72,transparent:true,side:T.DoubleSide,depthWrite:false});
const glass=new T.Mesh(new T.PlaneGeometry(5.66,3.2),pane);
glass.position.set(0,1.4,0);
scene.add(glass);
const orange=new T.MeshStandardMaterial({color:0,emissive:0xff5120});
const blue=new T.MeshStandardMaterial({color:0,emissive:0x2acfff});
const emitter=box(0,7,1.44,2,orange);
for (const x of [-1.6,1.6]) box(x,7,0.36,3,blue);
scene.add(new T.AmbientLight(0x000000,0));
let frameId=0;
const stride=capture?.stride??84;
await renderer.setAnimationLoop(()=>{
  const step=Math.floor(frameId/stride)%9;
  orange.emissiveIntensity=blue.emissiveIntensity=step===0?0:18;
  shutter.position.y=step===2?1.4:8;
  // The rays are for sharp reflections. Rougher glass takes its light from the air around, which is far softer.
  pane.roughness=step===3?0.3:step===7?0.5:0.045;
  front.position.x=step===5?0:9;
  wall.visible=step!==6;
  // Restore the same reflection with the glass inside a render bundle.
  // The opaque prepass must not supply the recorded draws for the pane.
  if (capture && frameId === 8 * stride) {
    const bundle = new T.BundleGroup();
    bundle.add(glass);
    scene.add(bundle);
  }
  controls.setIndirectSpecularVisible?.(step!==4);
  renderer.render(scene,camera);
  if(capture && frameId%stride===stride-2) {
    const stats=controls.getHybridStats?.();
    if(!stats?.active || stats.skippedMeshes || stats.rasterReason || !stats.thinReflections) throw Error(JSON.stringify(stats));
    if(emitter.position.z<=camera.position.z || shutter.position.z<=camera.position.z) throw Error("Invalid off-screen source");
    __native.sys.shot(capture.directory+"/0"+step+".png");
    console.log("glass",step,stats.movingInstances);
  }
  frameId++;
});
