// Deterministic, headless comparison of identical rays and animation.
// Run the normal frame timer, CPU sampling and split GPU markers separately.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { verifyRefit, type Frame } from "./refit-checks.ts";

function option(name:string, fallback:string) {
  const i=process.argv.indexOf("--"+name);
  return i<0 ? fallback : process.argv[i+1];
}
const root=join(import.meta.dirname,"..");
const out=resolve(option("out",join(root,"out/hybrid")));
const exe=join(out,"threert-hybrid"+(process.platform==="win32"?".exe":""));
const dir=resolve(option("results",join(out,"refit")));
const size=option("size","1280x720");
const scenario=option("scenario","cruise");
const counts=option("counts","10,50,100").split(",").map(Number);
const warm=Number(option("warmup","48")), measure=Number(option("frames","180"));
const trials=Number(option("trials","3")), frames=scenario==="events"?76:warm+measure+1;
const kinds=option("profiles","bench,cpu-profile,gpu-profile").split(",");
const modes=option("modes","build,blas,all").split(",");
assert.ok(["cruise","strain","events"].includes(scenario));
assert.ok(counts.every(n=>Number.isSafeInteger(n)&&n>=3));
assert.ok([warm,measure,trials].every(n=>Number.isSafeInteger(n)&&n>=1));
assert.ok(kinds.every(k=>["bench","cpu-profile","gpu-profile"].includes(k)));
assert.ok(modes.every(k=>["build","blas","all"].includes(k)));
mkdirSync(dir,{recursive:true});
type Pass = {kind:string;labels:string[];ns:number};
type DevicePoint = {frame:number;ns:number|null;batches:number;passes:Pass[]};
type HostPoint = Record<string,number> & {js:{views:number;sceneMs:number;nestedMs:number;nativeMs:number;bulkMs:number;phases: Record<string,number>}};
type Ms = Record<string,number>;
type Run = {kind:string; mode:string; trial:number; count:number; first:number; rows:Ms[]; samples:Frame[]; sizes?:Ms};

function host(s:HostPoint) {
  assert.ok(s.js.views);
  const read=s.writeReadNs+s.commandReadNs+s.submitReadNs+s.rayReadNs;
  return {turn:s.turnNs/1e6,scene:s.js.sceneMs-s.js.nestedMs,read:read/1e6,
    readPercent:100*read/s.frameNs,rayRead:s.rayReadNs/1e6,rayWork:(s.rayWorkNs-s.rayStagingNs)/1e6,
    staging:s.stageNs/1e6,bytes:s.writeBytes+s.commandBytes+s.submitBytes+s.rayBytes,
    rayBytes:s.rayBytes,uploadBytes:s.uploadBytes,submitWork:s.submitWorkNs/1e6,...s.js.phases};
}
function device(s:DevicePoint) {
  const sum=(name:string)=>s.passes.reduce((t,p)=>t+(p.kind===name || p.labels.some(l=>l.startsWith(name))?p.ns:0),0)/1e6;
  const rays=["ThreeRT shadows","ThreeRT occlusion","ThreeRT indirect light"];
  const traces=s.passes.filter(p=>rays.some(l=>p.labels.includes(l)));
  assert.ok(traces.length,"Missing ray passes at frame "+s.frame);
  assert.ok(s.ns!=null && s.ns>0,"Incomplete GPU interval at frame "+s.frame+" after "+s.batches+" batches");
  return {queue:s.ns/1e6,skin:sum("tslv_"),faces:sum("ThreeRT deformed faces"),blas:sum("blas"),
    tlas:sum("tlas"),raster:sum("render"),trace:traces.reduce((t,p)=>t+p.ns,0)/1e6,
    resolve:sum("ThreeRT resolve"),temporal:sum("ThreeRT reproject")};
}
function summary(rows:Ms[]) {
  const result: Record<string, Record<string,number>>={};
  for(const key of Object.keys(rows[0])) {
    const values=rows.map(r=>r[key]).filter(Number.isFinite).sort((a,b)=>a-b);
    const p=(q:number)=>values[Math.ceil(q*values.length)-1];
    result[key]={p50:p(.5),p95:p(.95),p99:p(.99),mean:values.reduce((a,b)=>a+b,0)/values.length};
  }
  return result;
}
let adapter="";
const runs:Run[]=[];
const report:Record<string,unknown>={};
for(const count of counts) {
  const script=join(dir,"school-"+count+".js");
  await build({entryPoints:[join(root,"webgpu/sample/refit-test.ts")],outfile:script,bundle:true,
    format:"iife",target:"es2022",define:{__THREERT_REFIT__:JSON.stringify({count,frames,scenario})}});
  for(const kind of kinds) {
    for(let trial=0;trial<(kind==="bench"?trials:1);trial++) {
      // Rotate ordering to avoid making one mode always pay for the cold driver cache.
      for(let m=0;m<modes.length;m++) {
        const mode=modes[(m+trial)%modes.length];
        const result=spawnSync(exe,["--"+kind,"--script",script,"--timeout","180","--fps","1000",
          "--size",size,"--frames",String(frames)],{cwd:root,windowsHide:true,encoding:"utf8",
          timeout:200000,maxBuffer:256<<20,env:{...process.env,THREERT_HWRT:"1",
            THREERT_RT_UPDATE:mode,THREERT_RT_PROFILE_SPLIT:kind==="gpu-profile"?"1":"0"}});
        if(result.error)throw result.error;
        const log=result.stdout+result.stderr;
        const name=[count,kind,trial,mode].join("-");
        if(process.argv.includes("--logs") || result.status!==0) writeFileSync(join(dir,name+".log"),log);
        assert.equal(result.status,0,log.slice(-2000));
        assert.doesNotMatch(log,/uncaptured|device lost|validation error|\[error\]/i);
        const match=log.match(/\[hybrid\] (.+), hardware ray queries: true/);
        assert.ok(match,"A ray query adapter is required");
        assert.ok(kind!=="gpu-profile" || match[1].includes("Vulkan"),"Only Vulkan times the levels apart: --profiles bench,cpu-profile");
        adapter ||= match[1];
        assert.equal(adapter,match[1]);
        const samples:Frame[]=JSON.parse(log.match(/\[log\] refit (\[.*\])/)![1]);
        assert.equal(samples.length,frames);
        verifyRefit(scenario,samples,mode,count);
        const elapsed:number[]=JSON.parse(log.match(/\[frame-us\] (\[.*\])/)![1]);
        // The host may run several RAF callbacks while compileAsync resolves.
        // Align by the fixture's last frame, and omit its teardown frame.
        const start=elapsed.length-frames;
        assert.ok(start>=0);
        const points=new Map<number,Ms>();
        if(kind!=="bench") {
          for(const line of log.split("\n")) {
            if(!line.startsWith("["+kind+"] "))continue;
            const data=JSON.parse(line.slice(kind.length+3));
            if(data.frame<start || data.frame>=elapsed.length-1)continue;
            points.set(data.frame-start,kind==="cpu-profile"?host(data):device(data));
          }
        }
        const rows:Ms[]=[];
        for(let i=scenario==="events"?0:warm;i<frames-1;i++) {
          const point=points.get(i);
          if(kind!=="bench")assert.ok(point,"Missing profile frame "+i);
          if(kind==="gpu-profile" && scenario!=="events")assert.ok(point!.blas && point!.tlas);
          const sample=samples[i];
          assert.equal(sample.i,i);
          rows.push({i,ms:elapsed[start+i]/1000,...point,blasRebuilds:sample.full,blasRefits:sample.refits,
            blasQualityRebuilds:sample.quality});
        }
        const first=elapsed[start]/1000;
        const sizes=log.match(/\[rt-sizes\] (\{.*\})/);
        runs.push({count,kind,mode,trial,first,rows,samples,...(sizes?{sizes:JSON.parse(sizes[1])}:{})});
        const s=summary(rows);
        console.log(name,"first",first,"p50",s.ms.p50,"p95",s.ms.p95,"p99",s.ms.p99);
        writeFileSync(join(dir,name+".json"),JSON.stringify(runs.at(-1)));
      }
    }
    for(const mode of modes) {
      const group=runs.filter(r=>r.count===count && r.kind===kind && r.mode===mode);
      const rows=group.flatMap(r=>r.rows);
      report[[count,kind,mode].join("-")]={frames:rows.length,first:group.map(r=>r.first),
        overBudget:rows.filter(r=>r.ms>1000/60).length,metrics:summary(rows),sizes:group[0].sizes};
    }
    writeFileSync(join(dir,"summary.json"),JSON.stringify({adapter,size,scenario,warm,measure,trials,report},null,2));
  }
}
