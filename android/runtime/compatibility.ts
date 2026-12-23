// How well a project and this client match, from facts the page has collected (report.ts). Pure: no page globals, so
// every client shows the same words for the same facts, and tests can check them. docs/DIAGNOSTICS.md has the format.
import {matchRenderer, type RendererPreference, type ThreeRTCapabilitiesSnapshot} from '../../runtime/js/core/capabilities.ts';
import {admit, inputMode, notice, type Scheme, type TitleInput} from '../catalog/capabilities.ts';

/** The report's own format. A reader must ignore fields it does not know. */
export const REPORT_SCHEMA=1;
/** The files.json format the clients read (docs/HYBRID-PACKAGES.md). */
export const PACKAGE_FORMAT=1;

/** ok: matches · note: worth knowing · warn: runs differently here · fail: cannot run · wait: not known yet */
export type Level='ok'|'note'|'warn'|'fail'|'wait';
export interface Row {label:string; value:string; level?:Level; detail?:string}
/** `reason`: the row in a sentence, for the verdict, where its detail is a list. */
type Judged=Row&{reason?:string};
export interface Section {title:string; rows:Row[]}
export interface Verdict {level:'checking'|'ok'|'limited'|'blocked'|'failed'; title:string; reasons:string[]}
export interface Problem {level:'warn'|'error'; message:string; count:number; at:number}

type Values=Record<string,unknown>;
export interface Client {name:string; version:string; build?:string; os?:string; device?:string; arch?:string; memoryMb?:number}
export interface Project {
  id?:string; title?:string; source?:string; version?:string; build?:number|string; format?:number; renderer?:string;
  files?:string; digest?:string; rendererRequirements?:RendererPreference; builtWith?:{sdk?:string; three?:string};
  /** The package its publisher had when the client last asked (docs/CONTENT-UPDATES.md). */
  published?:{digest:string; version?:string; problem?:string; checked?:string};
}
export interface Gpu {
  name:string; vendor?:string; backend?:string; features:string[]; limits:Record<string,number>;
  rayQueries:boolean; rayLibrary:boolean;
  /** Draws on the processor: no graphics card, or no driver for it. */
  software?:boolean;
}
/** What the GPU reported outside the game's own error scopes, once for each kind, with the first message. */
export interface GpuError {kind:'validation'|'out-of-memory'|'internal'; count:number; message:string}
export interface Rays {
  wanted:boolean; available?:boolean; enabled?:boolean; active?:boolean; rasterReason?:string|null; error?:string;
  denoiser?:string; upscaler?:string; reconstructionFallback?:string|null; size?:string; skippedMeshes?:number; fallbackMaterials?:number;
}
export interface Facts {
  time:string; seconds:number;
  /** starting until the game has a GPU device. */
  state:'starting'|'running'|'stopped';
  client:Client; project:Project;
  input?:{title?:TitleInput; capabilities:string[]; mode?:string; scheme?:string};
  runtime:{api:number; commit?:string; three?:string; pageThree?:string};
  capabilities:ThreeRTCapabilitiesSnapshot;
  gpu:Gpu|null;
  device?:{requiredFeatures:string[]; requiredLimits:Record<string,number>; error?:string};
  requests:{preference:RendererPreference; renderer?:string; error?:string}[];
  rays?:Rays;
  settings?:{asked:Values; applied:Values; ignored:string[]};
  surface?:{width:number; height:number; pixelRatio?:number};
  fps?:number;
  /** The Android library's graphics mode and the preset it chose for this device. */
  graphics?:string;
  web:{present:string[]; missing:string[]};
  problems:Problem[]; dropped?:number;
  gpuErrors?:GpuError[];
  failure?:string;
}
export interface Report {schema:number; verdict:Verdict; sections:Section[]; text:string; data:Facts}

const FEATURES:Record<string,string>={
  'hw-rt':'Hardware ray tracing', meshlet:'Meshlets', tsl:'TSL materials', compute:'Compute shaders',
  'custom-postfx':'Custom post-processing', 'native-scene':'Native scene drawing',
};
const RENDERERS:Record<string,string>={
  hybrid:'three.js WebGPU with ray tracing', webgpu:'three.js WebGPU', webgl:'WebGL, drawn with WebGPU',
};
const SCHEMES:Record<Scheme,string>={gamepad:'Controller', touch:'Touch', keyboard:'Keyboard and mouse'};
/** WebGPU's default limits, which a page may use without asking (https://gpuweb.github.io/gpuweb/#limits). */
export const DEFAULT_LIMITS:Record<string,number>={
  maxTextureDimension1D:8192, maxTextureDimension2D:8192, maxTextureDimension3D:2048, maxTextureArrayLayers:256,
  maxBindGroups:4, maxBindingsPerBindGroup:1000, maxDynamicUniformBuffersPerPipelineLayout:8,
  maxDynamicStorageBuffersPerPipelineLayout:4, maxSampledTexturesPerShaderStage:16, maxSamplersPerShaderStage:16,
  maxStorageBuffersPerShaderStage:8, maxStorageTexturesPerShaderStage:4, maxUniformBuffersPerShaderStage:12,
  maxUniformBufferBindingSize:65536, maxStorageBufferBindingSize:134217728, maxVertexBuffers:8,
  maxBufferSize:268435456, maxVertexAttributes:16, maxVertexBufferArrayStride:2048, maxInterStageShaderVariables:16,
  maxColorAttachments:8, maxColorAttachmentBytesPerSample:32, maxComputeWorkgroupStorageSize:16384,
  maxComputeInvocationsPerWorkgroup:256, maxComputeWorkgroupSizeX:256, maxComputeWorkgroupSizeY:256,
  maxComputeWorkgroupSizeZ:64, maxComputeWorkgroupsPerDimension:65535,
};
/** The optional features a page may ask an adapter for (https://gpuweb.github.io/gpuweb/#gpufeaturename). */
export const WEBGPU_FEATURES=[
  'depth-clip-control','depth32float-stencil8','texture-compression-bc','texture-compression-bc-sliced-3d',
  'texture-compression-etc2','texture-compression-astc','texture-compression-astc-sliced-3d','timestamp-query',
  'indirect-first-instance','shader-f16','rg11b10ufloat-renderable','bgra8unorm-storage','float32-filterable',
  'float32-blendable','clip-distances','dual-source-blending','subgroups',
];

const list=(items:readonly string[])=>items.join(', ');
const revision=(v:string)=>'r'+v.replace(/^0\.(\d+)\..*$/,'$1');
const plural=(n:number,one:string,many=one+'s')=>n+' '+(n===1?one:many);

/** Why a renderer feature is absent, in terms of what the person or the developer can do about it. */
function featureGap(feature:string,f:Facts):{level:Level;detail:string} {
  if(feature==='hw-rt') {
    if(!f.gpu?.rayQueries)return {level:'fail',detail:'This GPU has no ray queries.'};
    if(!f.gpu.rayLibrary)return {level:'fail',detail:'This client has an older ray tracing library. Update ThreeRT.'};
    if(f.project.renderer!=='hybrid')return {level:'fail',detail:'Only a project with "renderer": "hybrid" gets ray tracing.'};
    if(!f.rays?.wanted)return {level:'fail',detail:'Ray tracing is switched off on this device. Turn it on and open the project again.'};
  }
  // The game proves this one with a real draw before it starts (webgpu/js/admission.ts).
  if(feature==='meshlet') {
    const checked=f.requests.some(r=>r.preference.requiredFeatures?.includes('meshlet')&&r.error)||f.failure?.includes('Meshlet unavailable');
    return checked?{level:'fail',detail:"The meshlet test draw did not pass on this GPU."}:{level:'wait',detail:'Checked with a test draw when the game starts.'};
  }
  return {level:'fail',detail:`No renderer in this client reports "${feature}".`};
}

/** What the project declares it needs, one row each, against the renderers this client has installed. */
export function requirementRows(pref:RendererPreference,f:Facts):Row[] {
  const installed=f.capabilities.renderers.filter(r=>r.installed), rows:Row[]=[];
  for(const feature of pref.requiredFeatures??[]) {
    const by=installed.filter(r=>r.features.includes(feature));
    const label='Needs '+(FEATURES[feature]?.replace(/^[A-Z](?=[a-z])/,c=>c.toLowerCase())??feature);
    if(by.length)rows.push({label,value:'Yes',level:'ok',detail:`${feature}, from ${list(by.map(r=>r.label??r.id))}`});
    else {
      const gap=featureGap(feature,f);
      rows.push({label,value:gap.level==='wait'?'Not checked yet':'No',...gap});
    }
  }
  if(pref.prefer?.length||pref.paradigm&&pref.paradigm!=='auto') {
    const want=[pref.prefer?.length?list(pref.prefer):'',pref.paradigm&&pref.paradigm!=='auto'?pref.paradigm:''].filter(Boolean).join(' · ');
    // Features have rows of their own: judge only the choice here.
    const {requiredFeatures:_,...choice}=pref;
    try {
      const match=matchRenderer(f.capabilities.platform,f.capabilities.renderers,choice);
      const other=match.matchedBy==='fallback';
      rows.push({label:'Preferred renderer',value:match.descriptor.id,level:other?'note':'ok',detail:other?`Asked for ${want}. ${match.reason}`:match.reason});
    } catch(error) {
      rows.push({label:'Preferred renderer',value:'None',level:'fail',detail:`Asked for ${want}. ${(error as Error).message}`});
    }
  }
  return rows;
}

const RASTER:Record<string,[Level,string]>={
  disabled:['note','Switched off'],
  'ray-query-unavailable':['warn','This GPU has no ray queries, so the project is drawn without ray tracing.'],
  'native-library':['warn','This client has an older ray tracing library. Update ThreeRT.'],
  'storage-limit':['warn',"The scene is larger than this GPU's buffer limits allow for ray tracing."],
  'shadow-layers':['warn','The scene has more shadow layers than this GPU supports for ray tracing.'],
  'pipeline-compiling':['wait','The ray tracing pipelines are still being built.'],
  'pipeline-error':['warn',"This GPU's driver could not build the ray tracing pipelines."],
  'no-geometry':['note','This view has nothing to trace.'],
  'no-effects':['note','This view has no ray traced effect turned on.'],
};
/** The effects a device can turn off as a whole, with the setting that already turns each off when it is 0. */
const EFFECTS=[['ambientOcclusion','aoSamples','ambient occlusion'],['globalIllumination','diffuseSamples','bounce light'],['reflections','reflectionSamples','reflections']] as const;
function rayRows(f:Facts):Judged[] {
  const r=f.rays, rows:Judged[]=[], label='Ray tracing';
  if(!r)return rows;
  if(r.error)rows.push({label,value:'Off',level:'warn',detail:r.error});
  else if(f.gpu&&!f.gpu.rayQueries)rows.push({label,value:'Not on this GPU',level:'warn',detail:RASTER['ray-query-unavailable'][1]});
  else if(r.available===undefined)rows.push({label,value:r.wanted?'Asked for':'Switched off',level:r.wanted?'wait':'note'});
  else if(!r.available)rows.push({label,value:'Unavailable',level:'warn',detail:RASTER[r.rasterReason??'']?.[1]??'The renderer could not start ray tracing on this device.'});
  else if(!r.enabled)rows.push({label,value:'Switched off',level:'note'});
  else if(r.active)rows.push({label,value:'On',level:'ok',detail:r.size&&'Lighting at '+r.size});
  else if(!r.rasterReason)rows.push({label,value:'On',level:'wait',detail:'No frame has been traced yet.'});
  else {
    const [level,detail]=RASTER[r.rasterReason]??['warn',`The game draws this view in a way ray tracing does not support (${r.rasterReason}).`];
    rows.push({label,value:level==='wait'?'Starting':'Not in this view',level,detail});
  }
  // Settings of a pass that does not run change nothing here.
  const s=f.gpu&&!f.gpu.rayQueries||r.available===false||r.enabled===false?undefined:f.settings;
  if(s) {
    const asked=Object.keys(s.asked), changed=asked.filter(k=>s.applied[k]!==s.asked[k]);
    if(s.ignored.length)rows.push({label:'Ray tracing settings',value:plural(s.ignored.length,'setting')+' not understood',level:'warn',
      detail:`The project may be made for a newer ThreeRT. Ignored: ${list(s.ignored)}`});
    // What the device turned off that the project left on: a missing effect matters more than a lower sample count.
    const off=EFFECTS.filter(([key,samples])=>s.applied[key]===false&&s.asked[key]!==false&&s.asked[samples]!==0).map(([,,name])=>name);
    if(off.length||changed.length) {
      const count=changed.length?`${changed.length} of ${asked.length} settings changed`:'';
      rows.push({label:'Lighting for this device',value:off.length?'Without '+off.join(' and '):count,level:'warn',
        detail:[off.length?count:'',list(changed.map(k=>`${k} ${s.asked[k]} → ${s.applied[k]??'default'}`))].filter(Boolean).join(': ')||undefined,
        reason:'This device gets lighter ray tracing than the project asks for: '+[off.length?'without '+off.join(' and '):'',count].filter(Boolean).join(', ')+'.'});
    }
    if(!s.ignored.length&&!off.length&&!changed.length&&asked.length)rows.push({label:'Ray tracing settings',value:'All '+asked.length+' applied',level:'ok'});
    if(r.active)for(const [key,name] of [['upscaler','Upscaler'],['denoiser','Denoiser']] as const) {
      const want=s.applied[key], have=r[key];
      if(!have)continue;
      const other=typeof want==='string'&&want!=='auto'&&want!==have;
      rows.push({label:name,value:have,level:other?'warn':undefined,detail:other?`Asked for ${want}. ${r.reconstructionFallback??''}`.trim():undefined});
    }
  }
  if(r.active&&r.skippedMeshes)rows.push({label:'Meshes not traced',value:String(r.skippedMeshes),level:'note',detail:'They are drawn, but cast no traced shadows or reflections.'});
  return rows;
}

/** Every need can be met and the picture still lack parts: what the GPU itself said while the game ran. */
function deviceRows(f:Facts):Judged[] {
  const rows:Judged[]=[];
  if(f.gpu?.software)rows.push({label:'Graphics card',value:'None',level:'warn',detail:`${f.gpu.name||'The GPU'} draws on the processor.`,
    reason:`This device draws on the processor, not a graphics card (${f.gpu.name||'unnamed'}), so it is very slow. Its graphics driver may be missing.`});
  for(const {kind,message} of f.gpuErrors??[])rows.push(kind==='out-of-memory'
    ?{label:'GPU memory',value:'Ran out',level:'warn',detail:message,reason:'The GPU ran out of memory while it ran, so parts of the picture can be missing.'}
    :{label:'Drawing',value:'Refused in part',level:'warn',detail:message,reason:'The GPU refused some of what the project draws, so parts of the picture can be missing.'});
  return rows;
}

function matchRows(f:Facts):Judged[] {
  const p=f.project, rows:Judged[]=[], installed=f.capabilities.installedRenderers;
  if(p.format!==undefined)rows.push(p.format===PACKAGE_FORMAT
    ?{label:'Package format',value:String(p.format),level:'ok'}
    :{label:'Package format',value:String(p.format),level:'fail',detail:`This client reads format ${PACKAGE_FORMAT}. Update ThreeRT.`});
  const known=p.renderer===undefined||p.renderer in RENDERERS;
  rows.push({label:'Renderer',value:RENDERERS[p.renderer??'webgpu']??p.renderer!,level:known&&installed.length?'ok':'fail',
    detail:!known?'This client does not have that renderer. Update ThreeRT.':installed.length?undefined:'The client could not open a GPU device.'});
  if(p.rendererRequirements)rows.push(...requirementRows(p.rendererRequirements,f));
  else rows.push({label:'Required features',value:'None declared'});
  // What the game itself asked for while it ran, when its package did not declare the same.
  const declared=JSON.stringify(p.rendererRequirements??null);
  for(const r of f.requests)if(r.error&&JSON.stringify(r.preference)!==declared)
    rows.push({label:'Renderer request',value:'Refused',level:'fail',detail:r.error});
  if(f.device?.error)rows.push({label:'WebGPU device',value:'Refused',level:'fail',detail:f.device.error});
  else if(f.device)rows.push({label:'WebGPU device',value:'Granted',level:'ok',
    detail:f.device.requiredFeatures.length?'With '+list(f.device.requiredFeatures):undefined});
  rows.push(...deviceRows(f),...rayRows(f));
  const {three,pageThree}=f.runtime, built=p.builtWith?.three;
  if(three) {
    const older=built&&revision(built)!==revision(three);
    rows.push({label:'three.js',value:`${revision(three)}, from ThreeRT`,level:older?'note':'ok',
      detail:older?`The project was built with ${revision(built)}.`:undefined});
  } else if(pageThree)rows.push({label:'three.js',value:`${revision(pageThree)}, the game's own copy`});
  if(f.input) {
    const {title,capabilities,mode}=f.input, a=admit(title,capabilities,inputMode(capabilities,mode)), said=notice(a);
    rows.push(a.ok
      ?{label:'Controls',value:SCHEMES[a.scheme],level:a.declared&&a.preferred?'ok':'note',detail:a.declared?said?.detail:'The project does not say how it is played.'}
      :{label:'Controls',value:said!.badge,level:'fail',detail:said!.detail});
  }
  return rows;
}

const megabytes=(n:number)=>n>=1073741824?`${+(n/1073741824).toFixed(1)} GB`:`${Math.round(n/1048576)} MB`;
function gpuRows(f:Facts):Row[] {
  const g=f.gpu;
  if(!g)return [{label:'GPU',value:'None opened',level:'fail'}];
  const rows:Row[]=[{label:'GPU',value:[g.name||'Unnamed',g.backend&&g.backend[0].toUpperCase()+g.backend.slice(1)].filter(Boolean).join(' · ')}];
  rows.push({label:'Ray queries',value:g.rayQueries?'Yes':'No',detail:g.rayQueries&&!g.rayLibrary?'Without a matching ray tracing library':undefined});
  const missing=WEBGPU_FEATURES.filter(x=>!g.features.includes(x));
  rows.push({label:'WebGPU features',value:`${WEBGPU_FEATURES.length-missing.length} of ${WEBGPU_FEATURES.length}`,detail:missing.length?'Without '+list(missing):undefined});
  const low=Object.keys(DEFAULT_LIMITS).filter(k=>typeof g.limits[k]==='number'&&g.limits[k]<DEFAULT_LIMITS[k]);
  rows.push(low.length
    ?{label:'WebGPU limits',value:plural(low.length,'limit')+' below the default',level:'note',detail:list(low.map(k=>`${k} ${g.limits[k]} (default ${DEFAULT_LIMITS[k]})`))}
    :{label:'WebGPU limits',value:'At or above the defaults',level:'ok'});
  const l=g.limits;
  if(l.maxTextureDimension2D)rows.push({label:'Largest texture',value:`${l.maxTextureDimension2D} px`});
  if(l.maxStorageBufferBindingSize)rows.push({label:'Largest storage binding',value:megabytes(l.maxStorageBufferBindingSize)});
  return rows;
}
function runtimeRows(f:Facts):Row[] {
  const c=f.capabilities, rows:Row[]=c.renderers.map(r=>({label:r.label??r.id,value:r.installed?'Installed':'Not in this client',detail:list(r.features)}));
  rows.push({label:'Compute',value:c.compute.backend});
  rows.push({label:'Web Audio',value:c.audio.includes('output')?'Installed':c.audio.length?'Silent':'Not in this client',detail:c.audio.length?list(c.audio):undefined});
  if(c.extensions.length)rows.push({label:'Extensions',value:list(c.extensions.map(e=>e.id))});
  rows.push({label:'Web APIs',value:`${f.web.present.length} of ${f.web.present.length+f.web.missing.length}`,detail:f.web.missing.length?'Without '+list(f.web.missing):undefined});
  rows.push({label:'Page runtime',value:[f.runtime.commit??'development build','API '+f.runtime.api].join(' · ')});
  return rows;
}
function sessionRows(f:Facts):Row[] {
  const p=f.project,c=f.client,rows:Row[]=[];
  const add=(label:string,value:unknown,detail?:string)=>{if(value!==undefined&&value!=='')rows.push({label,value:String(value),detail});};
  add('Project',p.title??p.id,p.id===p.title?undefined:p.id);
  add('Project version',p.version&&p.version+(p.build?` (${p.build})`:''));
  add('Built with',p.builtWith&&[p.builtWith.sdk&&'ThreeRT SDK '+p.builtWith.sdk,p.builtWith.three&&'three.js '+revision(p.builtWith.three)].filter(Boolean).join(', '));
  add('Package',p.digest&&p.digest.slice(0,12),p.files);
  const now=p.published;
  if(now&&p.digest)add('Published package',now.digest===p.digest?'This one':`${now.version??'Another'} (${now.digest.slice(0,12)}), newer than this copy`,
    [now.problem,now.checked&&'Checked '+now.checked].filter(Boolean).join('. ')||undefined);
  add('Client',`${c.name} ${c.version}`+(c.build?` (${c.build})`:''));
  add('Device',[c.device,c.arch,c.memoryMb&&(c.memoryMb/1024).toFixed(c.memoryMb<10240?1:0)+' GB'].filter(Boolean).join(' · '));
  add('System',c.os);
  add('Graphics mode',f.graphics);
  add('Drawn at',f.surface&&`${f.surface.width} × ${f.surface.height}`);
  add('Frame rate',f.fps===undefined?undefined:Math.round(f.fps)+' fps');
  add('Open for',f.seconds<90?Math.round(f.seconds)+' s':Math.round(f.seconds/60)+' min');
  return rows;
}

export function verdict(match:Judged[],f:Facts):Verdict {
  const say=(r:Judged)=>r.reason?r.reason:r.detail?`${r.label}: ${r.detail}`:`${r.label}: ${r.value}`;
  const of=(level:Level)=>match.filter(r=>r.level===level).map(say);
  const fails=of('fail'),errors=f.problems.filter(p=>p.level==='error').length;
  if(fails.length)return {level:'blocked',title:'Not compatible',reasons:fails};
  if(f.failure)return {level:'failed',title:'Stopped by an error',reasons:[f.failure,...of('warn')]};
  if(f.state==='starting')return {level:'checking',title:'Starting',reasons:of('warn')};
  const reasons=of('warn'),limited=reasons.length>0;
  if(!limited&&match.some(r=>r.level==='wait'))return {level:'checking',title:'Checking',reasons:of('wait')};
  if(errors)reasons.push(plural(errors,'error was','errors were')+' logged while it ran.');
  return {level:limited?'limited':'ok',title:limited?'Runs with limits':'Compatible',reasons};
}

const MARK:Record<Level,string>={ok:'[ok]  ',note:'[note]',warn:'[!]   ',fail:'[no]  ',wait:'[?]   '};
export function reportText(v:Verdict,sections:Section[],f:Facts):string {
  const out=[`ThreeRT compatibility report · ${f.time}`,'',`${v.title}: ${f.project.title??f.project.id??'Project'}${f.project.version?' '+f.project.version:''} on ${f.client.name} ${f.client.version}`];
  for(const r of v.reasons)out.push('- '+r);
  for(const s of sections) {
    out.push('',s.title);
    for(const r of s.rows)out.push(`${r.level?MARK[r.level]:'      '} ${r.label}: ${r.value}${r.detail?` (${r.detail})`:''}`);
  }
  return out.join('\n')+'\n';
}

export function buildReport(facts:Facts):Report {
  const data=scrub(facts), match=matchRows(data), v=verdict(match,data);
  const sections:Section[]=[
    {title:'Project and client',rows:match.map(({reason:_,...row})=>row)},
    {title:'Runtime',rows:runtimeRows(data)},
    {title:'GPU',rows:gpuRows(data)},
    {title:'Session',rows:sessionRows(data)},
  ];
  if(data.problems.length)sections.push({title:'Messages',rows:data.problems.map(p=>({
    label:`${p.level==='error'?'Error':'Warning'} at ${Math.round(p.at)} s${p.count>1?` × ${p.count}`:''}`,value:p.message,level:p.level==='error'?'warn' as const:undefined,
  }))});
  return {schema:REPORT_SCHEMA,verdict:v,sections,text:reportText(v,sections,data),data};
}

/** The person reads and sends this report themselves; it still leaves out what identifies them. */
export function scrubText(s:string):string {
  return s
    .replace(/(https?:\/\/)[^\/\s@"']+@/g,'$1')
    .replace(/(https?:\/\/[^\s"'<>?#)]+)[?#][^\s"'<>)]*/g,'$1?…')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,m=>/^[\w.-]+@\d/.test(m)?m:'<email>')
    // A name can have spaces: up to the next separator when there is one. No lookbehind: iOS 16's JavaScriptCore has none.
    .replace(/(^|[^\w.])(?:[A-Za-z]:)?[\\/]+(?:Users|home)[\\/]+(?:[^\\/"'<>|:*?\r\n]+(?=[\\/])|[^\\/\s"'<>|:*?)]+)/g,'$1~')
    .replace(/(?:\/private)?\/var\/(?:mobile\/)?Containers\/\w+\/\w+\/[0-9A-F-]{36}/g,'<app>');
}
function scrub<T>(value:T):T {
  if(typeof value==='string')return scrubText(value) as T;
  if(Array.isArray(value))return value.map(scrub) as T;
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,scrub(v)])) as T;
  return value;
}
