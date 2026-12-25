// Independent native scenes. No assets, image baselines or viewer code.
// node tools/check-hybrid-relight.ts [path/to/threert-hybrid] [--path]
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build as bundle } from "esbuild";
import { PNG } from "pngjs";

const root = join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const compare = args.includes("--path");
const inputs = args.filter(a=>a!=="--path");
assert.ok(inputs.length<=1 && !inputs[0]?.startsWith("--"),"Expected [hybrid executable] [--path]");
const exe = resolve(inputs[0] ?? join(root, "out/hybrid/threert-hybrid" + (process.platform==="win32"?".exe":"")));
const built = process.platform==="win32" ? join(root,"out/path/threert-path-sample.exe") :
  join(resolve(root,"path",process.env.CARGO_TARGET_DIR??"target"),"release/threert-path-sample");
const host = resolve(process.env.THREERT_PATH_HOST??built);
const samples = Number(process.env.THREERT_REFERENCE_SPP??512);
if(compare){
  assert.ok(existsSync(host),"Build --renderer path first or set THREERT_PATH_HOST");
  assert.ok(Number.isSafeInteger(samples) && samples>0 && samples<=0xffffffff,"Invalid THREERT_REFERENCE_SPP");
}
const base = join(root, "out/relight");
mkdirSync(base,{recursive:true});
const run = mkdtempSync(join(base,"run-"));
const profile = [
  "--effects","world","--quality","medium","--upscaler","off","--shadow-lights","11","--bounces","2",
  "--render-scale","0.75","--ray-sampling","sobol","--diffuse-bounces","2","--denoiser","temporal",
];
function launch(bin:string,args:string[],cwd:string) {
  const result=spawnSync(bin,args,{
    cwd,encoding:"utf8",windowsHide:true,timeout:600000,maxBuffer:32*1024*1024,
    env:{...process.env,THREERT_HWRT:"1",THREERT_STORAGE_DIR:join(run,"storage")},
  });
  const text=result.stdout+result.stderr;
  if(result.error) throw result.error;
  assert.equal(result.status,0,text.slice(-2400));
  assert.doesNotMatch(text,/validation error|panicked|\[error\]/i);
  return text;
}
function build(entry:string){
  const out=join(run,entry);
  launch(process.execPath,[
    "tools/build.ts","--renderer","hybrid","--js-only","--entry","webgpu/tests/entries/"+entry+".ts",
    "--out",out,...profile,
  ],root);
  return out;
}
const stride=28;
function capture(app:string,name:string,fixture:"room"|"fog"|"glass"|"turn"|"furnace"|"range"="room",reverse=false){
  const directory=join(run,name).replaceAll("\\","/");
  mkdirSync(directory,{recursive:true});
  const count={room:12,fog:6,glass:9,turn:6,furnace:3,range:4}[fixture];
  const turn=fixture==="turn";
  const frames=turn?3*stride+8:count*stride;
  const prefix="globalThis."+(turn?"room":fixture)+"Test="+JSON.stringify({directory,stride,reverse,turn})+";\n";
  const entry=name+".js";
  writeFileSync(join(app,entry),prefix+readFileSync(join(app,"sample.js"),"utf8"));
  const log=launch(exe,[
    "--live","--runtime","runtime.js","--script",entry,"--size","768x432",
    "--frames",String(frames),"--timeout","540",
  ],app);
  writeFileSync(join(run,name+".log"),log);
  assert.ok(log.includes("frames="+frames+" "));
  if(fixture==="room"){
    const checkpoints=log.split("\n").filter(line=>line.includes("[log] room ")).map(line=>JSON.parse(line.slice(line.indexOf("{"))));
    assert.equal(checkpoints.length,36);
    assert.ok(checkpoints.every(row=>row.cacheBytes>0));
    assert.ok(checkpoints[3].age>1 && checkpoints[3].regions===1,"A local switch discarded distant history");
    assert.ok(checkpoints[7].moving>0,"The occluder did not move");
  }
  return Array.from({length:count},(_,i)=>PNG.sync.read(readFileSync(join(directory,String(i).padStart(2,"0")+".png"))));
}
function red(image:PNG,left:number,top:number,right:number,bottom:number){
  const {width,height,data}=image;
  let sum=0,count=0;
  for(let y=Math.round(top*height);y<Math.round(bottom*height);y++)
    for(let x=Math.round(left*width);x<Math.round(right*width);x++){
      sum+=data[4*(x+width*y)];
      count++;
    }
  return Math.round(sum/count);
}
const returnRed=(image:PNG)=>red(image,0.435,0.435,0.514,0.553);
const gallery=build("relight");
const forward=capture(gallery,"gallery");
const reversed=capture(gallery,"reversed","room",true);
const bounce=forward.map(returnRed);
assert.ok(bounce[1]>bounce[0]+60 && bounce[1]>bounce[2]+60 && bounce[3]>bounce[2]+60,"Expected a red return and a closing shutter");
assert.ok(bounce[1]>bounce[10]+60,"Return must disappear without diffuse GI");
function difference({data}:PNG,{data:reference}:PNG){
  assert.equal(data.length,reference.length);
  let sum=0;
  for(let j=0;j<data.length;j++) sum+=Math.abs(data[j]-reference[j]);
  return sum/data.length*4/3;
}
const differences=forward.map((image,i)=>difference(image,reversed[i]));
assert.ok(differences.every(delta=>delta<0.5),"Changing light order changed the result");
const turn=capture(gallery,"turn","turn");
const wall=turn.map(returnRed);
const back=[difference(turn[1],turn[3]),difference(turn[4],turn[5])];
assert.ok(Math.abs(wall[1]-wall[3])<8,"The wall came back without its indirect light "+wall);
assert.ok(wall[4]<wall[3]-60 && Math.abs(wall[4]-wall[5])<3,
  "A lamp switched off behind the camera left its light on the wall "+wall);
// The first frame back beside the settled view. The second row repeats the
// turn with the light switched off out of sight.
const {width,height}=turn[1];
const turnSheet=new PNG({width:width*2,height:height*2});
for(const [i,shot] of [turn[1],turn[3],turn[4],turn[5]].entries())
  PNG.bitblt(shot,turnSheet,0,0,width,height,(i%2)*width,Math.floor(i/2)*height);
writeFileSync(join(run,"turn.png"),PNG.sync.write(turnSheet));
const fog=capture(build("relight-fog"),"fog","fog");
const beam=fog.map(image=>red(image,0.59,0.475,0.78,0.525));
const near=fog.map(image=>red(image,0.28,0.48,0.36,0.52));
assert.ok(beam[1]>20 && beam[4]>20 && near[2]>20,"Expected scattered light, including an offscreen source");
assert.ok([0,2,3,5].every(i=>beam[i]<2),"Scattered light leaked through the shutter");
assert.ok(Math.abs(near[1]-near[2])<2 && Math.abs(near[4]-near[5])<2,"The shutter affected the wrong side");
const panes=capture(build("relight-glass"),"glass","glass");
const glass=panes.map(image=>red(image,0.482,0.475,0.518,0.525));
const stripe=panes.map(image=>red(image,0.405,0.48,0.415,0.52));
assert.ok([1,6,8].every(i=>glass[i]>140),"Expected a reflected source behind the camera, including against the sky");
assert.ok([0,2,4,7].every(i=>glass[i]<3),"Reflection leaked through a shutter, remained when disabled or on rough glass");
assert.ok(glass[3]>5 && glass[3]<glass[1]/2,"Roughness failed to broaden the reflected lobe");
assert.ok(glass[5]<80 && stripe[5]>50,"Foreground geometry must occlude only its own part of the reflection");
// Direction and strength of a *change* in the blocked wall. The measured
// region, inputs and thresholds are independent of a device-specific image.
async function comparePath(){
  const runtime=join(run,"path-runtime.js");
  await bundle({entryPoints:[join(root,"path/js/index.ts")],bundle:true,platform:"neutral",format:"iife",
    target:"es2022",outfile:runtime});
  const script=join(run,"reference.js");
  const entry=await bundle({entryPoints:[join(root,"webgpu/tests/entries/relight-reference.ts")],
    bundle:true,target:"es2022",format:"iife",write:false});
  const sheet=new PNG({width:width*2,height:height*3});
  const reference:number[]=[];
  for(let step=0;step<3;step++){
    writeFileSync(script,"const roomStep="+step+";\n"+entry.outputFiles[0].text);
    const shot=join(run,"reference-"+step+".png");
    const log=launch(host,["--runtime",runtime,"--script",script,"--assets",run,"--presets",join(root,"presets"),
      "--shot",shot,"--size",width+"x"+height,"--frames","1","--spp","1","--reference-spp",String(samples),
      "--bounces","4","--scale","1","--timeout","540"],root);
    writeFileSync(shot+".log",log);
    assert.ok(log.includes("offline reference spp="+samples+" denoiser=off"),log);
    const image=PNG.sync.read(readFileSync(shot));
    assert.deepEqual([image.width,image.height],[width,height]);
    reference.push(returnRed(image));
    PNG.bitblt(forward[step],sheet,0,0,width,height,0,step*height);
    PNG.bitblt(image,sheet,0,0,width,height,width,step*height);
  }
  writeFileSync(join(run,"room.png"),PNG.sync.write(sheet,{colorType:2}));
  for(const dark of [0,2]){
    const response=reference[1]-reference[dark];
    assert.ok(response>60,"Expected a visible indirect return in the path reference");
    assert.ok(Math.abs(bounce[1]-bounce[dark]-response)<response*0.25,
      "Indirect response differs from the reference by over 25% on the shaded wall");
  }
  return {samples,reference,hybrid:bounce.slice(0,3)};
}
const furnace=capture(build("relight-furnace"),"furnace","furnace");
const uniform=furnace.map(image=>red(image,0.25,0.25,0.75,0.75));
const corner=furnace.map(image=>red(image,0,0,0.01,0.01));
for(const values of [uniform,corner]){
  assert.ok(values[0]>60 && values[0]<240 && values[2]<3,"Expected a diffuse-only environment "+values);
  assert.ok(Math.abs(values[1]-values[0])<=2,"Clipped a uniform HDR environment "+values);
}
// Compare small patches within each tilted and front-facing receiver.
// An average over the frame could hide alternating false shadow bands.
const range=capture(build("relight-range"),"range","range");
const rangeError=[0,2].map(step=>{
  let worst=0;
  for(let col=0;col<7;col++) for(const row of [0,0.5]){
    const levels:number[]=[];
    for(let j=0;j<6;j++){
      const top=row+0.072+j*0.058;
      const level=(p:PNG)=>red(p,(col+0.28)/7,top,(col+0.72)/7,top+0.053);
      const a=level(range[step]), b=level(range[step+1]);
      levels.push(a);
      worst=Math.max(worst,Math.abs(a-b));
    }
    // The parallel lamp projects the 32 m panels onto the 73 m pair.
    // Check both the real cast shadow and the unoccluded grey surface.
    const lo=Math.min(...levels), hi=Math.max(...levels);
    assert.ok(hi>170 && hi<205,"Invalid lit control "+levels);
    if(step===0 && col===2) assert.ok(lo>50 && lo<125,"Invalid cast shadow "+levels);
    else assert.ok(lo>165,"Unexpected occlusion "+levels);
  }
  assert.ok(worst<6,"Moving the near plane changed surface visibility by "+worst);
  return worst;
});
const report={profile,bounce,differences,beam,near,glass,stripe,wall,back,uniform,corner,rangeError,path:compare?await comparePath():undefined};
writeFileSync(join(run,"results.json"),JSON.stringify(report,null,2));
console.log(run,JSON.stringify(report));
