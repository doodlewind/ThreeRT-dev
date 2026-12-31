import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { installDrawingPipeline } from '../../webgpu/js/admission.ts';
import type { FrameGenerationRequest } from '../../packages/three/src/types.ts';
import { createExposureMeter, createMotionResolve, createWhiteBalance, enableHybridRayTracing, rayTracingOptions, type RayTracingOptions } from '../../packages/three/src/hybrid.ts';
import {hybridLaunchOptions} from './policy.ts';
import {readPackageHybrid} from '../catalog/hybrid-package.ts';
import {simplifyCharacters} from './characters.ts';
import {watchRenderer} from './three-stats.ts';
import {plainMaterials} from './plain.ts';

// The three.js a client gives a project that asks for hybrid ray
// tracing (threert.json "renderer": "hybrid"). It is three.js r188's own
// WebGPURenderer with ThreeRT's ray-traced lighting enabled on it
// (webgpu/HYBRID.md): three.js still draws the picture; the GPU's ray queries
// supply shadows, ambient occlusion, indirect light and reflections. Without
// ray queries the extension stands aside and the renderer draws raster.
declare const __DEVELOPMENT__:boolean;
const host=globalThis as any;
const ignored:string[]=[];
const options=hybridLaunchOptions(host.__boot, problem=>{
  ignored.push(problem);
  console.warn('Ignored optional ray tracing setting: '+problem);
});
// For the compatibility report (report.ts): what the package asks for, against what this device gives it. A handheld
// replaces the package's settings before the page sees them (HybridProfile.java); boot.package has the original.
host.__hybridSettings={asked:readPackageHybrid(host.__boot?.package?.hybrid?host.__boot.package:host.__boot?.game),applied:options,ignored};
// Read now: player.js deletes __boot before the game makes its renderer.
const diagnostic=!!host.__boot?.diagnostic;
// What this device traces with, whatever the package asks for: the renderer's options only a client chooses
// (HybridProfile.java). A desktop's page has none.
const {characters=false,...device}=(host.__boot?.tracing??{}) as RayTracingOptions&{characters?:boolean;frameGeneration?:FrameGenerationRequest};
// Settings of a measuring run, in place of everybody's: `tune` on Android (bench/USAGE.md), `tracingTrial` on an iPhone.
const trial:RayTracingOptions={...(__DEVELOPMENT__&&typeof host.__boot?.tune==='object'?host.__boot.tune:undefined),...host.__boot?.tracingTrial};
// `tracingLight` finds the light of a package's settings for less. A page with settings of its own gets none of it.
Object.assign(options,device,host.__boot?.tracingLight,trial);
const budget=Object.fromEntries((['renderScale','targetFps','minRenderPixels','frameGeneration'] as const).flatMap(name=>device[name]===undefined?[]:[[name,device[name]]]));
// The person's ray tracing preference (docs/RAY-TRACING-SWITCH.md): off starts the project raster.
if(host.__boot?.rayTracing===false)host.__rayTracingWanted??=false;
// Three bounds every mesh before culling its first frame: two passes over the positions through accessor calls,
// seconds for a city where JavaScriptCore has no JIT (an iPhone app). The host's sphere (android/native
// src/mesh/geometry.rs) gives Three's exact result for tightly packed float positions; anything else is Three's.
const sphere=host.__native?.mesh?.sphere;
if(typeof sphere==='function'){
  const proto=THREE.BufferGeometry.prototype, compute=proto.computeBoundingSphere, reads=THREE.BufferAttribute.prototype;
  proto.computeBoundingSphere=function(this:THREE.BufferGeometry){
    const p=this.attributes.position as THREE.BufferAttribute|THREE.InterleavedBufferAttribute|undefined;
    if(p instanceof THREE.BufferAttribute&&p.array instanceof Float32Array&&p.itemSize===3&&!p.normalized&&
       p.count>0&&p.count*3===p.array.length&&!this.morphAttributes.position?.length&&
       p.getX===reads.getX&&p.getY===reads.getY&&p.getZ===reads.getZ){
      const s=sphere(p.array);
      if(s){
        const bounds=this.boundingSphere??=new THREE.Sphere();
        bounds.center.set(s[0],s[1],s[2]);
        bounds.radius=s[3];
        return;
      }
    }
    compute.call(this);
  };
}
class WebGPURenderer extends THREE.WebGPURenderer {
  rayTracing:ReturnType<typeof enableHybridRayTracing>|undefined;
  /** What the rays are traced with. A page that asks for settings of its own finds out here whether it got them: clients
   * up to 0.6.12 have no such property and know the package's settings only. */
  readonly hybridSettings:ReturnType<typeof rayTracingOptions>|undefined;
  readonly createExposureMeter=createExposureMeter;
  readonly createMotionResolve=createMotionResolve;
  readonly createWhiteBalance=createWhiteBalance;
  get rayTracingEnabled(){return this.rayTracing?.enabled??false;}
  getHybridStats(){return this.rayTracing?.stats??null;}
  reserveGpuTime(milliseconds:number){this.rayTracing?.reserveGpuTime(milliseconds);}
  setViewScale(share:number|null){this.rayTracing?.setViewScale(share);}
  setRayShare(share:number){this.rayTracing?.setRayShare(share);}
  /** Raster only: the project's materials with less to compute (plain.ts). */
  setPlainMaterials:(on:boolean)=>void;
  setIndirectDiffuseVisible(visible:boolean){this.rayTracing?.setIndirectDiffuseVisible(visible);}
  setDirectSpecularVisible(visible:boolean){this.rayTracing?.setDirectSpecularVisible(visible);}
  setIndirectSpecularVisible(visible:boolean){this.rayTracing?.setIndirectSpecularVisible(visible);}
  constructor(parameters:any={}){
    // A page that knows more than its package, such as which data it loads here, gives settings that take the place of the
    // package's. The device's methods come with those it says nothing about, and what the device can afford stays.
    const {forceWebGL:_,hybrid,...settings}=parameters;
    super({...settings,canvas:settings.canvas??host.__threertGpuCanvas});
    // The window's pixels, as a browser page that sets no pixel ratio would not get:
    // the stage is 960×540 logical pixels, the drawable up to the client's resolution.
    this.setPixelRatio(host.devicePixelRatio||1);
    const asked:RayTracingOptions=hybrid?{effects:'world',...device,...hybrid,...budget,...trial}:options;
    host.__hybridSettings.applied=asked;
    try{
      this.hybridSettings=rayTracingOptions(asked);
      this.rayTracing=enableHybridRayTracing(this,asked);
    }
    catch(error){host.__hybridError=String(error);console.warn('Hybrid ray tracing is off: '+String(error));}
    host.__threeRTHybrid=this.rayTracing;
    host.__threeRTRenderer=this;
    if(this.rayTracing&&host.__rayTracingWanted===false)this.rayTracing.enabled=false;
    rasterFallback(this);
    if(characters&&this.rayTracing)simplifyCharacters(this);
    this.setPlainMaterials=plainMaterials(this);
    // What three.js builds beside a running game takes the time of its frames. The statistics must not blame the game.
    const builds=host.__native?.stats?.builds, compile=this.compileAsync;
    let building=0;
    if(builds)this.compileAsync=async function(this:WebGPURenderer,...of:Parameters<typeof compile>){
      if(!building++)builds(true);
      try{return await compile.apply(this,of);}
      finally{if(!--building)builds(false);}
    };
    watchRenderer(this,()=>this.rayTracing?.stats);
  }
  async init(){
    if(!this.initialized) installDrawingPipeline(this, THREE.StandardDrawingPipeline);
    const ready=await super.init();
    // The shell's switch learns whether this GPU traces, and the state the project starts in (dom.ts).
    host.__rayTracingReport?.();
    return ready;
  }
}
// A raster pipeline the GPU's driver cannot build is skipped by three.js. The Adreno 740 (driver 0676.53) cannot link
// three.js's raster lighting for a clearcoat material lit by about twenty point lights, all unrolled into one shader:
// EdinburghRT's player suit vanished with ray tracing off. Such a material is drawn again without its costliest
// optional lobe while ray tracing is off, and gets it back when tracing returns (the traced path builds it).
const LOBES=['clearcoat','sheen','iridescence','anisotropy','transmission'];
const lowered=new Map<any,Record<string,number>>();
function rasterFallback(renderer:any){
  const backend=renderer.backend, utils=backend?.pipelineUtils;
  if(typeof utils?.createRenderPipeline!=='function')return;
  const create=utils.createRenderPipeline;
  utils.createRenderPipeline=function(renderObject:any,promises:any){
    const queued=promises?.length??0;
    const made=create.call(this,renderObject,promises);
    const data=backend.get(renderObject.pipeline), material=renderObject.material;
    const check=()=>{if(data.error===true)lower(material);};
    // three.js marks the pipeline once its error scope resolves: a compile it queued settles its promise after that;
    // otherwise the scope (resolved at once by our binding) settles in a microtask, before any timer.
    if(promises&&promises.length>queued)promises[promises.length-1].then(check,check);
    else setTimeout(check,0);
    return made;
  };
}
function lower(material:any){
  const rt=host.__threeRTHybrid;
  if(!material||(rt?.enabled&&rt?.available))return;
  const saved=lowered.get(material)??{};
  for(const lobe of LOBES){
    const value=material[lobe];
    if(typeof value!=='number'||value<=0||lobe in saved)continue;
    saved[lobe]=value;
    lowered.set(material,saved);
    material[lobe]=0;
    material.needsUpdate=true;
    console.warn(`Ray tracing off: ${material.name||material.type} is drawn without ${lobe}: this GPU's driver could not build its raster shader.`);
    return;
  }
}
// The shell's switch (dom.ts). Lowered materials stay lowered while tracing is off, so switching back and forth does
// not fail their pipelines again.
host.__rayTracingApply=(enabled:boolean)=>{
  const rt=host.__threeRTHybrid;
  if(!rt)return;
  rt.enabled=enabled;
  for(const [material,saved] of lowered)for(const lobe in saved){
    material[lobe]=enabled?saved[lobe]:0;
    material.needsUpdate=true;
  }
};
// With the shell's diagnostic switch (THREERT_DIAGNOSTIC=1, or Diagnostics in the iPhone app's settings): the GPU,
// whether the device opened with ray queries, and whether the main view is ray traced and if not why
// (stats.rasterReason), every two seconds. From the start, so a page that never makes our renderer says so too.
if(diagnostic)setInterval(report,2000);
if(__DEVELOPMENT__&&host.__boot?.frameLog)setInterval(()=>{const s=host.__threeRTHybrid?.stats;console.log('hybrid '+JSON.stringify(s&&{active:s.active,reason:s.rasterReason,visible:s.visibleTriangles,chunks:s.rayChunks,reused:s.prepassReusedDraws,builds:s.prepassBundleBuilds,instances:s.instances,triangles:s.triangles,blas:s.blasBuilds,refits:s.blasRefits,render:s.renderWidth+'x'+s.renderHeight,ms:s.viewGpuMs,dynamic:s.dynamicResolution,sampling:s.raySampling,ray:s.rayWidth+'x'+s.rayHeight,lights:s.lights,skipped:s.skippedMeshes}));},4000);
function report(){
  const gpu=host.__native?.gpu;
  let device='';
  try{device=JSON.parse(gpu?.info?.()??'null')?.info?.device??'';}catch{}
  const rt=host.__threeRTHybrid;
  let hybrid:any=rt?{}:(host.__hybridError?{error:host.__hybridError}:'no hybrid renderer yet');
  if(rt){
    try{
      const s=rt.stats;
      hybrid={available:rt.available,enabled:rt.enabled,active:s?.active,rasterReason:s?.rasterReason,
        size:`${s?.renderWidth}x${s?.renderHeight}`,denoiser:s?.denoiser,upscaler:s?.upscaler,
        instances:s?.instances,skippedMeshes:s?.skippedMeshes,lights:s?.lights};
    }catch(error){hybrid={error:String(error)};}
  }
  host.__androidPost?.(JSON.stringify({type:'diagnostic',gpu:device,rayQueries:typeof gpu?.createRayScene==='function',hybrid}));
}
host.THREE={...THREE,WebGPURenderer};
host.TSL=TSL;
