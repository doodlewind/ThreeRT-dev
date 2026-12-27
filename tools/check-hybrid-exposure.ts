// node tools/check-hybrid-exposure.ts [path/to/threert-hybrid]
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {PNG} from "pngjs";

const root=resolve(import.meta.dirname,"..");
const host=resolve(process.argv[2]??join(root,"out/hybrid/threert-hybrid"+(process.platform==="win32"?".exe":"")));
const dir=join(root,"out/exposure");
mkdirSync(dir,{recursive:true});
const app=mkdtempSync(join(dir,"meter-"));
function run(exe:string,args:string[],cwd:string) {
  const result=spawnSync(exe,args,{cwd,encoding:"utf8",windowsHide:true,timeout:180000});
  if(result.error)throw result.error;
  const log=result.stdout+result.stderr;
  assert.equal(result.status,0,log.slice(-1800));
  assert.doesNotMatch(log,/validation error|panicked|\[error\]/i);
  return log;
}
run(process.execPath,["tools/build.ts","--renderer","hybrid","--js-only","--entry",
  "webgpu/tests/entries/exposure.ts","--out",app],root);
writeFileSync(join(app,"test.js"),"globalThis.exposureTest="+JSON.stringify(app.replaceAll("\\","/"))+";\n"+
  readFileSync(join(app,"sample.js"),"utf8"));
const log=run(host,["--live","--runtime","runtime.js","--script","test.js","--frames","12","--size","128x72","--timeout","150"],app);
writeFileSync(join(app,"exposure.log"),log);
const decode=(n:number)=>n<=10?n/(255*12.92):((n/255+.055)/1.055)**2.4;
const actual=Array.from({length:10},(_,i)=>{
  const picture=PNG.sync.read(readFileSync(join(app,i+".png")));
  const at=4*(36*picture.width+64);
  assert.ok(Math.abs(decode(picture.data[at])*5-decode(picture.data[at+2])*8)<.05,"Changed constant region");
  return [decode(picture.data[at])*5, decode(picture.data[at+1])];
});
console.log("Exposure sequence",actual.map(a=>a[0].toFixed(3)).join(" "));
const gains=[1,2,2,2**1.5,2**.75,2**.375,4,64/255,1,1];
const input=[64,8,8,8,64,64,1,255,64,64];
for(const [i,[gain,base]] of actual.entries()) {
  assert.ok(Math.abs(gain-gains[i])<.038,"Gain at frame "+i+" was "+gain);
  assert.ok(Math.abs(base-input[i]/255)<.006,"Invalid linear input at frame "+i);
}
for(const frame of [10,11]){
  const picture=PNG.sync.read(readFileSync(join(app,frame+".png")));
  for(const x of [8,32,60,63,64,67,96,120]){
    const at=4*(36*picture.width+x);
    const ratio=decode(picture.data[at+2])*8/(decode(picture.data[at])*5);
    const desired=2**((x<64)===(frame===10)?.875:-.625);
    assert.ok(Math.abs(ratio-desired)<.127,"Local gain at "+x+" after cut "+frame+": "+ratio);
  }
}
console.log("Verified metering, adaptation, isolated highlights, local limits and a reversing edge in",app);

// A grey wall in bluish light, alone and beside a red shop front, on the way
// back to neutral light, and with a cast beyond the limit: the gains of red
// and blue, in stops between them.
const second=mkdtempSync(join(dir,"balance-"));
run(process.execPath,["tools/build.ts","--renderer","hybrid","--js-only","--entry",
  "webgpu/tests/entries/white-balance.ts","--out",second],root);
writeFileSync(join(second,"test.js"),"globalThis.whiteBalanceTest="+JSON.stringify(second.replaceAll("\\","/"))+";\n"+
  readFileSync(join(second,"sample.js"),"utf8"));
run(host,["--live","--runtime","runtime.js","--script","test.js","--frames","5","--size","128x72","--timeout","150"],second);
const casts=Array.from({length:5},(_,i)=>{
  const picture=PNG.sync.read(readFileSync(join(second,i+".png")));
  const at=4*(36*picture.width+64),[red,green,blue]=[0,1,2].map(c=>decode(picture.data[at+c])*4);
  assert.ok(Math.abs(green-1)<.02,"Green keeps its exposure at frame "+i+": "+green);
  assert.ok(Math.abs(Math.log2(red*blue))<.05,"Red and blue share the correction at frame "+i);
  return Math.log2(red/blue);
});
console.log("White balance in stops",casts.map(c=>c.toFixed(3)).join(" "));
for(const [i,wanted] of [.375,.375,.375,.1875,.5].entries())
  assert.ok(Math.abs(casts[i]-wanted)<.04,"Correction at frame "+i+" was "+casts[i]);
console.log("Verified the cast, a sign that does not count, adaptation and the limit in",second);
