import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {build,type Plugin} from 'esbuild';
import {packageProject} from '../../cli/src/package.ts';
import {nativeThree} from '../tools/three-plugin.ts';
import {buildReport,DEFAULT_LIMITS,scrubText,type Facts,type Report} from '../runtime/compatibility.ts';

const raster={id:'raster',paradigm:'raster' as const,priority:80,installed:true,features:['tsl','compute','custom-postfx','native-scene'],label:'ThreeRT Raster'};
function facts(change:Partial<Facts>={}):Facts {
  return {
    time:'2026-12-22T00:00:00.000Z',seconds:12,state:'running',
    client:{name:'ThreeRT for Mac',version:'0.6.8',os:'macOS 27.2'},
    project:{id:'github.com/a/b',title:'Game',format:1,renderer:'webgpu',version:'1.2'},
    runtime:{api:1,three:'188'},
    capabilities:{platform:'macos',renderers:[raster],installedRenderers:['raster'],compute:{backend:'webgpu-compute',workers:1},extensions:[],os:[],audio:[],storage:[],network:[],streaming:[],memory:[]},
    gpu:{name:'Apple M5',backend:'metal',features:['shader-f16'],limits:{...DEFAULT_LIMITS},rayQueries:true,rayLibrary:true},
    requests:[],web:{present:['fetch'],missing:['WebTransport']},problems:[],...change,
  };
}
const row=(r:Report,label:string)=>r.sections.flatMap(s=>s.rows).find(x=>x.label===label);

test('a project whose needs are met is compatible',()=>{
  const r=buildReport(facts({project:{...facts().project,rendererRequirements:{requiredFeatures:['tsl','compute']},builtWith:{sdk:'0.2.1',three:'0.188.0'}},
    input:{title:{keyboard:{needs:['input.text']}},capabilities:['input.text','input.pointer'],mode:'keyboard'}}));
  assert.equal(r.schema,1);
  assert.deepEqual(r.verdict,{level:'ok',title:'Compatible',reasons:[]});
  assert.equal(row(r,'Needs TSL materials')?.level,'ok');
  assert.equal(row(r,'Needs compute shaders')?.level,'ok');
  assert.equal(row(r,'Controls')?.value,'Keyboard and mouse');
  assert.equal(row(r,'three.js')?.level,'ok');
  assert.match(r.text,/^ThreeRT compatibility report/);
  assert.match(r.text,/Compatible: Game 1\.2 on ThreeRT for Mac 0\.6\.8/);
});

test('says whether this copy of the package is the published one',()=>{
  const digest='a'.repeat(64),other='b'.repeat(64),checked='2026-12-22T00:00:00Z';
  const of=(published?:Facts['project']['published'])=>buildReport(facts({project:{...facts().project,digest,published}}));
  assert.equal(row(of(),'Published package'),undefined);
  assert.equal(row(of({digest,checked}),'Published package')?.value,'This one');
  const behind=of({digest:other,version:'2.0',problem:'This package needs a newer ThreeRT (format 2)',checked});
  assert.equal(row(behind,'Published package')?.value,'2.0 (bbbbbbbbbbbb), newer than this copy');
  assert.match(row(behind,'Published package')!.detail!,/newer ThreeRT \(format 2\)\. Checked 2026/);
  // An old copy that plays is still a match.
  assert.equal(behind.verdict.level,'ok');
});

test('each unmet need says why, and what would change it',()=>{
  const hybrid=(change:Partial<Facts>)=>buildReport(facts({
    project:{...facts().project,renderer:'hybrid',rendererRequirements:{requiredFeatures:['hw-rt']}},...change}));
  const off=hybrid({rays:{wanted:false}});
  assert.equal(off.verdict.level,'blocked');
  assert.match(off.verdict.reasons[0],/switched off on this device/);
  const old=hybrid({rays:{wanted:true},gpu:{...facts().gpu!,rayQueries:false}});
  assert.match(old.verdict.reasons[0],/no ray queries/);
  const library=hybrid({rays:{wanted:true},gpu:{...facts().gpu!,rayLibrary:false}});
  assert.match(library.verdict.reasons[0],/Update ThreeRT/);
  // A name from a later SDK stays a plain miss.
  const later=buildReport(facts({project:{...facts().project,rendererRequirements:{requiredFeatures:['neural-shading']}}}));
  assert.match(later.verdict.reasons[0],/No renderer in this client reports "neural-shading"/);
  const meshlet={requiredFeatures:['meshlet']};
  const before=buildReport(facts({state:'starting',project:{...facts().project,rendererRequirements:meshlet}}));
  assert.equal(before.verdict.level,'checking');
  assert.equal(row(before,'Needs meshlets')?.level,'wait');
  const failed=buildReport(facts({failure:'Error: Meshlet unavailable: probe timed out',project:{...facts().project,rendererRequirements:meshlet}}));
  assert.equal(failed.verdict.level,'blocked');
  const path=buildReport(facts({project:{...facts().project,rendererRequirements:{paradigm:'path-tracing',fallback:'throw'}}}));
  assert.equal(path.verdict.level,'blocked');
  assert.equal(buildReport(facts({project:{...facts().project,rendererRequirements:{prefer:['path']}}})).verdict.level,'ok');
  assert.equal(buildReport(facts({project:{...facts().project,format:2}})).verdict.level,'blocked');
  assert.equal(buildReport(facts({device:{requiredFeatures:['texture-compression-bc'],requiredLimits:{},error:"feature 'texture-compression-bc' is not supported"}})).verdict.level,'blocked');
  const touch=buildReport(facts({input:{title:{touch:{needs:['input.touch'],controls:'page'}},capabilities:['input.text','input.pointer'],mode:'keyboard'}}));
  assert.match(touch.verdict.reasons[0],/Needs a touchscreen/);
});

test('a project that runs with less than it asked for says what it lost',()=>{
  const at=(rays:Facts['rays'],settings?:Facts['settings'],gpu=facts().gpu)=>buildReport(facts({project:{...facts().project,renderer:'hybrid'},rays,settings,gpu}));
  const on={wanted:true,available:true,enabled:true,active:true,rasterReason:null,upscaler:'metalfx',denoiser:'temporal'};
  assert.equal(at(on,{asked:{reflections:true},applied:{reflections:true},ignored:[]}).verdict.level,'ok');
  assert.equal(at({...on,enabled:false,active:false,rasterReason:'disabled'}).verdict.level,'ok');
  assert.equal(at({...on,active:false,rasterReason:'pipeline-compiling'}).verdict.level,'checking');
  assert.equal(at({wanted:true},undefined,{...facts().gpu!,rayQueries:false}).verdict.level,'limited');
  assert.match(at({...on,active:false,rasterReason:'storage-limit'}).verdict.reasons[0],/buffer limits/);
  assert.match(at({...on,active:false,rasterReason:'something-new'}).verdict.reasons[0],/something-new/);
  const lowered=at(on,{asked:{reflections:true,shadowSamples:4},applied:{reflections:false,shadowSamples:4},ignored:[]});
  assert.equal(row(lowered,'Lighting for this device')?.value,'Without reflections');
  assert.equal(row(lowered,'Lighting for this device')?.detail,'1 of 2 settings changed: reflections true → false');
  assert.equal(lowered.verdict.level,'limited');
  // The AYN Thor with EdinburghRT 2 (HybridProfile.java): effects the package never names are on, except those it gives no samples.
  const thor={asked:{aoSamples:0,diffuseSamples:6,reflectionSamples:4,shadowSamples:10},ignored:[],
    applied:{aoSamples:0,diffuseSamples:6,reflectionSamples:4,shadowSamples:1,quality:'low',ambientOcclusion:false,globalIllumination:false,reflections:false}};
  assert.deepEqual(at(on,thor).verdict.reasons,['This device gets lighter ray tracing than the project asks for: without bounce light and reflections, 1 of 4 settings changed.']);
  assert.doesNotMatch(JSON.stringify(at(on,thor).sections),/lighter ray tracing/);
  assert.equal(at({...on,enabled:false,active:false,rasterReason:'disabled'},thor).verdict.level,'ok');
  const ignored=at(on,{asked:{},applied:{},ignored:['unknown field hybrid.caustics']});
  assert.match(ignored.verdict.reasons[0],/newer ThreeRT.*caustics/);
  const other=at({...on,upscaler:'temporal',reconstructionFallback:'DLSS needs an RTX GPU'},{asked:{upscaler:'dlss'},applied:{upscaler:'dlss'},ignored:[]});
  assert.match(other.verdict.reasons[0],/Asked for dlss\. DLSS needs/);
});

test('an error is not blamed on compatibility, and low limits are only a note',()=>{
  const stopped=buildReport(facts({failure:"TypeError: undefined is not an object",state:'stopped'}));
  assert.equal(stopped.verdict.level,'failed');
  const low=buildReport(facts({gpu:{...facts().gpu!,limits:{...DEFAULT_LIMITS,maxTextureDimension2D:4096}}}));
  assert.equal(low.verdict.level,'ok');
  assert.match(row(low,'WebGPU limits')!.detail!,/maxTextureDimension2D 4096 \(default 8192\)/);
  const logged=buildReport(facts({problems:[{level:'error',message:'boom',count:3,at:4}]}));
  assert.equal(logged.verdict.level,'ok');
  assert.match(logged.text,/Error at 4 s × 3: boom/);
});

test('a match on paper is not Compatible when the GPU itself says otherwise',()=>{
  const full=buildReport(facts({gpuErrors:[{kind:'out-of-memory',count:11,message:'In Queue::submit Not enough memory left.'}]}));
  assert.equal(full.verdict.level,'limited');
  assert.match(full.verdict.reasons[0],/ran out of memory/);
  assert.match(row(full,'GPU memory')!.detail!,/Not enough memory left/);
  const refused=buildReport(facts({gpuErrors:[{kind:'validation',count:1,message:'Validation Error'}]}));
  assert.match(refused.verdict.reasons[0],/refused some of what the project draws/);
  const processor=buildReport(facts({gpu:{...facts().gpu!,name:'Microsoft Basic Render Driver',software:true}}));
  assert.equal(processor.verdict.level,'limited');
  assert.match(processor.verdict.reasons[0],/on the processor, not a graphics card \(Microsoft Basic Render Driver\)/);
});

test('the report leaves out who and where the person is',()=>{
  assert.equal(scrubText('open /Users/jane doe/Library/x.bin failed'),'open ~/Library/x.bin failed');
  assert.equal(scrubText('at C:\\Users\\Jane Doe\\AppData\\Local\\ThreeRT'),'at ~\\AppData\\Local\\ThreeRT');
  assert.equal(scrubText('file:///Users/jane/game.js:3'),'file:~/game.js:3');
  assert.equal(scrubText('HTTP 403 https://user:pw@cdn.example.org/a.bin?token=abc#t (x)'),'HTTP 403 https://cdn.example.org/a.bin?… (x)');
  assert.equal(scrubText('mail jane@example.org about three@0.188.0'),'mail <email> about three@0.188.0');
  assert.equal(scrubText('https://a.github.io/home/b/files.json'),'https://a.github.io/home/b/files.json');
  assert.equal(scrubText('/private/var/mobile/Containers/Data/Application/01234567-89AB-CDEF-0123-456789ABCDEF/x'),'<app>/x');
  const r=buildReport(facts({failure:'no /Users/jane/x'}));
  assert.doesNotMatch(JSON.stringify(r),/jane/);
});

const root=resolve(import.meta.dirname,'..');
async function bundle(file:string,plugins:Plugin[]=[]) {
  const {outputFiles}=await build({entryPoints:[resolve(root,file)],plugins,bundle:true,format:'iife',write:false,target:'es2020',
    define:{__ANDROID_HOST__:'true',__DEVELOPMENT__:'false',__THREERT_COMMIT__:'"abc1234567"'}});
  return outputFiles[0].text;
}

test('the page reports a real package: what it asked for, what it got, and a failure before the error',async t=>{
  const project=mkdtempSync(join(tmpdir(),'threert-report-'));
  t.after(()=>rmSync(project,{recursive:true,force:true}));
  writeFileSync(join(project,'main.ts'),'globalThis.entered=true;');
  const {out}=await packageProject(project,{name:'Game',id:'org.example.game',version:'1.0',build:7,entry:'main.ts',resolution:720,
    input:{keyboard:{needs:['input.text']}},renderer:'hybrid',rendererRequirements:{requiredFeatures:['hw-rt']},hybrid:{reflections:true,shadowSamples:2}});
  const plan=JSON.parse(readFileSync(join(out,'files.json'),'utf8'));
  assert.equal(plan.builtWith.three,'0.188.0');
  assert.match(plan.builtWith.sdk,/^\d+\.\d+\.\d+$/);
  const game='(async()=>{\n'+readFileSync(join(out,'game.js'),'utf8')+'\n})()';
  const boot=await bundle('runtime/boot.ts'), three=await bundle('runtime/three-hybrid.ts',[nativeThree()]);
  const info=JSON.stringify({features:['core-features-and-limits','shader-f16'],limits:DEFAULT_LIMITS,info:{vendor:'apple',architecture:'metal',device:'Apple M5'}});
  const logs:string[]=[];
  function page(native:object,session:object) {
    const events:any[]=[];
    const host:any={__native:{sys:{now:()=>0,requestFrame(){},wakeAt(){},log:(...a:unknown[])=>logs.push(a.join(' '))},gpu:{info:()=>info,windowInfo:()=>[1280,720,960,540],windowCanvas:()=>1,canvasResize(){},...native}},setTimeout:()=>1,clearTimeout(){},
      __threertGpuCanvas:{width:1280,height:720,style:{},addEventListener(){},removeEventListener(){}},
      __androidPost:(m:string)=>events.push(JSON.parse(m)),
      __boot:{width:960,height:540,dpr:1,tune:'stock',url:'https://example.org/',desktop:'macos',
        client:{name:'ThreeRT for Mac',version:'0.6.8'},input:{capabilities:['input.text','input.pointer'],mode:'keyboard'},
        game:{id:'github.com/a/b',title:'Game',renderer:'hybrid',hybrid:plan.hybrid},
        package:{format:plan.format,version:plan.version,rendererRequirements:plan.rendererRequirements,builtWith:plan.builtWith,hybrid:plan.hybrid},...session}};
    runInNewContext(boot,host);
    runInNewContext(three,host);
    return {host,events,last:()=>events.filter(e=>e.type==='compatibility').at(-1)};
  }
  const rays={createRayScene(){},rayLibrary:'fn clearcoat_ggx('};

  const good=page(rays,{rayTracing:true});
  assert.deepEqual(logs.filter(l=>l.includes('report failed')),[]);
  assert.equal(good.last().verdict.level,'checking');
  await runInNewContext(game,good.host);
  assert.equal(good.host.entered,true);
  const device=await (await good.host.navigator.gpu.requestAdapter()).requestDevice();
  good.host.__androidEvent({type:'compatibility'},null);
  const report=good.last();
  assert.equal(report.asked,true);
  assert.equal(row(report,'Needs hardware ray tracing')?.level,'ok');
  assert.equal(row(report,'Page runtime')?.value,'abc1234567 · API 1');
  assert.equal(row(report,'Drawn at')?.value,'1280 × 720');
  assert.equal(row(report,'Ray tracing settings')?.value,'All 2 applied');
  assert.deepEqual(report.data.requests.map((r:any)=>r.renderer),['raster']);
  assert.equal(report.data.gpuErrors,undefined);
  // The native queue's error, as it reaches the page: its kind survives, and so does its cause.
  Object.assign(good.host.__native.gpu,{submit:()=>1,takeErrors:()=>[1,'In Queue::submit\n  Not enough memory left.']});
  device.queue.submit([]);
  good.host.__androidEvent({type:'compatibility'},null);
  assert.deepEqual(good.last().data.gpuErrors,[{kind:'out-of-memory',count:1,message:'In Queue::submit Not enough memory left.'}]);
  assert.equal(good.last().verdict.title,'Runs with limits');

  // Switched off: the package refuses to start, and the last report says why.
  const bad=page(rays,{rayTracing:false});
  await assert.rejects(runInNewContext(game,bad.host),/hw-rt/);
  bad.host.__androidPost(JSON.stringify({type:'error',message:'Error: refused'}));
  assert.deepEqual(bad.events.slice(-2).map(e=>e.type),['compatibility','error']);
  assert.equal(bad.last().verdict.level,'blocked');
  assert.match(bad.last().verdict.reasons[0],/switched off/);
  assert.equal(bad.last().data.failure,'Error: refused');

  // Repeats count once, and a device the adapter cannot give is on record.
  const loud=page({},{rayTracing:true});
  for(let i=0;i<100;i++)loud.host.console.error('GPU: bad thing',{at:'/Users/jane/x'});
  for(let i=0;i<60;i++)loud.host.console.warn('w'+i);
  const adapter=await loud.host.navigator.gpu.requestAdapter();
  await assert.rejects(adapter.requestDevice({requiredFeatures:['texture-compression-bc']}));
  await new Promise(done=>setImmediate(done));
  loud.host.__androidEvent({type:'compatibility'},null);
  const noisy=loud.last();
  assert.equal(noisy.data.problems.length,40);
  assert.equal(noisy.data.problems[0].count,100);
  assert.equal(noisy.data.dropped,21);
  assert.doesNotMatch(JSON.stringify(noisy),/jane/);
  assert.equal(row(noisy,'WebGPU device')?.level,'fail');
  assert.equal(row(noisy,'Ray tracing')?.value,'Not on this GPU');

  // A shell that keeps no reports hears nothing.
  const silent=page(rays,{client:undefined,rayTracing:true});
  silent.host.__androidEvent({type:'compatibility'},null);
  assert.equal(silent.events.length,0);
});
