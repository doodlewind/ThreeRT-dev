// Replayed by tools/profile-refit.ts. Only the update policy changes
// between runs. No shader reads the chosen policy.
import * as T from "three/webgpu";
import { createHybridPass } from "@threert/three/hybrid";
import { tidalSchool } from "./tidal-school.ts";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native:{sys:{exit(code:number):void;shot(file:string):void}};
declare const __THREERT_REFIT__: {
  count:number; frames:number; scenario:"cruise"|"strain"|"events"; shots?:string;
};
const next=()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
const {count,frames,scenario,shots}=__THREERT_REFIT__;

async function main() {
  const r=new T.WebGPURenderer({canvas:__threertGpuCanvas, antialias:false});
  r.setSize(innerWidth, innerHeight, false);
  await r.init();
  r.toneMapping=T.ACESFilmicToneMapping;
  r.toneMappingExposure=1.04;
  const {scene,camera,school,animate,resize}=tidalSchool(count);
  resize(innerWidth/innerHeight);
  const pass=createHybridPass(r,{
    shadows:true,shadowSamples:1,lightRadius:.015,aoSamples:0,rayScale:1,
    reflectionMode:"hardware",reflectionSamples:1,reflectionBounces:1,
    raySampling:"sobol",denoiser:"temporal",radianceCache:!shots,
  });
  const events=scenario==="events";
  const mark=[0,1,15,16,17,21,22,25,26,29,30,33,35,37,38,45,46,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75];
  if(events) for(let i=1;i<school.length;i++)school[i].visible=false;
  animate(0);
  await pass.compileAsync(scene,camera);
  const geo=school[0].geometry;
  const samples=[];
  for(let i=0;i<frames;i++) {
    await next();
    if(events) {
      if(i===16) for(const actor of school)actor.visible=true;
      if(i===33)school[0].position.x+=.5;
      if(i===35)school[0].position.x-=.5;
      if(i===54)school[1].visible=false;
      if(i===55){school[1].visible=true;school[2].visible=false;}
      if(i===56)school[2].visible=true;
      if(i===58) {
        // Same index allocation and length. Move the first two triangles
        // in the list to exercise topology invalidation independently.
        const a=geo.index!.array;
        for(let k=0;k<3;k++) [a[k],a[k+3]]=[a[k+3],a[k]];
        geo.index!.needsUpdate=true;
      }
      if(i===60) geo.setDrawRange(0,geo.index!.count-6);
      if(i===62) geo.setDrawRange(0,Infinity);
      if(i===64||i===66) {
        const material=school[0].material as T.MeshStandardMaterial;
        material.alphaTest=i===64?.3:0;
        material.needsUpdate=true;
      }
    }
    if(!events || i<30 || i>=38) {
      const strong=scenario==="strain" || (events && i>=46 && i<54);
      animate(i/60, strong?2.6:1);
      if(events && i>=21 && i<=25) {
        // One stationary pose shares the motion program with moving siblings.
        const first=school[0];
        first.position.set(0,2,2);
        first.rotation.set(.2,.3,0);
        for(const bone of first.skeleton.bones) bone.rotation.set(0,0,0);
        first.morphTargetInfluences![0]=.4;
      }
      if(events && i>=68 && i<=72) {
        // At this x the centre on the mirror plane projects to the right
        // edge. Pitch makes the actor itself invisible, its reflection visible.
        camera.position.set(0,6,13);
        camera.lookAt(0,1,0);
        const depth=(16*13+6*5)/Math.hypot(13,5);
        const x=depth*camera.aspect*Math.tan(camera.fov*Math.PI/360);
        school[0].position.set(x,5,-3);
        school[0].rotation.set(-.21,0,.15);
        school[0].scale.setScalar(.3);
      }
    }
    pass.render(scene,camera);
    if(shots && i===70) {
      const actor=school[0], p=new T.Vector3();
      let reflected=0;
      for(let k=0;k<geo.getAttribute("position").count;k++) {
        actor.getVertexPosition(k,p).applyMatrix4(actor.matrixWorld);
        if(p.clone().project(camera).x<=1) throw Error("Caster leaked into primary view");
        p.y=-p.y;
        p.project(camera);
        if(Math.abs(p.x)<1 && Math.abs(p.y)<1) reflected++;
      }
      if(!reflected) throw Error("Missing mirror projection");
    }
    const s=pass.stats;
    if(!s.active || s.reflectionMode!=="hardware" || s.skippedMeshes)
      throw Error("Unexpected fallback in frame "+i+" "+JSON.stringify(s));
    // Profiling needs every frame. An occasional quality rebuild can fall
    // between image checkpoints, even during steady animation.
    if(!shots || (events ? mark.includes(i) : i<2 || i===frames-1)) {
      samples.push({i,full:s.blasRebuilds,refits:s.blasRefits,reused:s.blasReused,
        quality:s.blasQualityRebuilds,sampled:s.blasSampled,
        top:s.tlasRefit?"update":s.tlasBuilt?"build":"skip",changed:s.instanceUpdates,
        triangles:s.triangles,vertices:s.deformedVertices,poseBytes:s.deformationUploadBytes,
        history:s.historyFrames});
      if(shots)__native.sys.shot(shots+"/"+i+".png");
    }
  }
  console.log("refit",JSON.stringify(samples));
  pass.dispose();
  r.dispose();
  __native.sys.exit(0);
}
main().catch(e=>{console.error(String(e),e.stack);__native.sys.exit(1);});
