// Independent native scenes. No assets, image baselines or viewer code.
// node tools/check-hybrid-relight.ts [path/to/threert-hybrid] [--path] [--only room,turn,glass,furnace,range]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { build as bundle } from "esbuild";
import { PNG } from "pngjs";

const root = join(import.meta.dirname, "..");
const { values: options, positionals } = parseArgs({ allowPositionals: true, options: { path: { type: "boolean" }, only: { type: "string" } } });
const compare = !!options.path;
assert.ok(positionals.length<=1,"Expected [hybrid executable] [--path] [--only parts]");
const exe = resolve(positionals[0] ?? join(root, "out/hybrid/threert-hybrid" + (process.platform==="win32"?".exe":"")));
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
// A few hosts at a time share the GPU.
let running=0;
const waiting:(()=>void)[]=[];
async function launch(bin:string,args:string[],cwd:string) {
  if(running>=3) await new Promise<void>(start=>waiting.push(start));
  running++;
  try{
    const child=spawn(bin,args,{cwd,windowsHide:true,timeout:600000,
      env:{...process.env,THREERT_HWRT:"1",THREERT_STORAGE_DIR:mkdtempSync(join(run,"storage-"))}});
    let text="";
    for(const stream of [child.stdout,child.stderr]) stream.setEncoding("utf8").on("data",(part:string)=>{text+=part;});
    const status=await new Promise<number|null>((done,fail)=>child.on("error",fail).on("close",done));
    assert.equal(status,0,text.slice(-2400));
    assert.doesNotMatch(text,/validation error|panicked|\[error\]/i);
    return text;
  } finally {
    running--;
    waiting.shift()?.();
  }
}
async function build(entry:string){
  const out=join(run,entry);
  await launch(process.execPath,[
    "tools/build.ts","--renderer","hybrid","--js-only","--entry","webgpu/tests/entries/"+entry+".ts",
    "--out",out,...profile,
  ],root);
  return out;
}
// Every part reports all that is wrong with it.
const wrong:string[]=[];
function expect(holds:boolean,message:string){ if(!holds) wrong.push(message); }
const stride=28;
async function capture(app:string,name:string,fixture:"room"|"glass"|"turn"|"furnace"|"range"="room",reverse=false){
  const directory=join(run,name).replaceAll("\\","/");
  mkdirSync(directory,{recursive:true});
  const count={room:12,glass:9,turn:6,furnace:3,range:4}[fixture];
  const turn=fixture==="turn";
  const frames=turn?5*stride+8:count*stride;
  const prefix="globalThis."+(turn?"room":fixture)+"Test="+JSON.stringify({directory,stride,reverse,turn})+";\n";
  const entry=name+".js";
  writeFileSync(join(app,entry),prefix+readFileSync(join(app,"sample.js"),"utf8"));
  const log=await launch(exe,[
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
function difference({data}:PNG,{data:reference}:PNG){
  assert.equal(data.length,reference.length);
  let sum=0;
  for(let j=0;j<data.length;j++) sum+=Math.abs(data[j]-reference[j]);
  return sum/data.length*4/3;
}
const apps=new Map<string,Promise<string>>();
function app(entry:string){
  let made=apps.get(entry);
  if(!made) apps.set(entry,made=build(entry));
  return made;
}
async function room(){
  const made=await app("relight");
  const [forward,again,reversed]=await Promise.all([capture(made,"gallery"),capture(made,"again"),capture(made,"reversed","room",true)]);
  const bounce=forward.map(returnRed);
  expect(bounce[1]>bounce[0]+60 && bounce[1]>bounce[2]+60 && bounce[3]>bounce[2]+60,"Expected a red return and a closing shutter "+bounce);
  expect(bounce[1]>bounce[10]+60,"Return must disappear without diffuse GI "+bounce);
  // Two runs are never quite the same, least of all while light is on its way out.
  const noise=forward.map((image,i)=>difference(image,again[i])), differences=forward.map((image,i)=>difference(image,reversed[i]));
  expect(differences.every((delta,i)=>delta<0.25+1.5*noise[i]),"Changing light order changed the result "+differences.map((delta,i)=>delta.toFixed(3)+"/"+noise[i].toFixed(3)));
  return {bounce,noise,differences,path:compare?await comparePath(forward,bounce):undefined};
}
async function turn(){
  const turn=await capture(await app("relight"),"turn","turn");
  const wall=turn.map(returnRed);
  expect(Math.abs(wall[1]-wall[3])<8,"The wall came back without its indirect light "+wall);
  // Its light goes by way of the room, so it takes a while to fade, seen or not.
  expect(wall[4]<wall[3]+3 && wall[5]<wall[3]-80,"A lamp switched off behind the camera left its light on the wall "+wall);
  // The first frame back beside the settled view. The second row repeats the
  // turn with the light switched off out of sight, and has the wall once dark.
  const {width,height}=turn[1];
  const sheet=new PNG({width:width*2,height:height*2});
  for(const [i,shot] of [turn[1],turn[3],turn[4],turn[5]].entries())
    PNG.bitblt(shot,sheet,0,0,width,height,(i%2)*width,Math.floor(i/2)*height);
  writeFileSync(join(run,"turn.png"),PNG.sync.write(sheet));
  return {wall};
}
async function glass(){
  const panes=await capture(await app("relight-glass"),"glass","glass");
  const glass=panes.map(image=>red(image,0.482,0.475,0.518,0.525));
  const stripe=panes.map(image=>red(image,0.405,0.48,0.415,0.52));
  expect([1,6,8].every(i=>glass[i]>140),"Expected a reflected source behind the camera, including against the sky "+glass);
  expect([0,2,4].every(i=>glass[i]<3),"Reflection leaked through a shutter or remained when disabled "+glass);
  expect(glass[1]>glass[3]+40 && glass[3]>glass[7]+60 && glass[7]>3,"Roughness failed to broaden the reflected lobe "+glass);
  expect(glass[5]<80 && stripe[5]>50,"Foreground geometry must occlude only its own part of the reflection "+glass);
  return {glass,stripe};
}
// Direction and strength of a *change* in the blocked wall. The measured
// region, inputs and thresholds are independent of a device-specific image.
async function comparePath(forward:PNG[],bounce:number[]){
  const {width,height}=forward[0];
  const runtime=join(run,"path-runtime.js");
  await bundle({entryPoints:[join(root,"path/js/index.ts")],bundle:true,platform:"neutral",format:"iife",
    target:"es2022",outfile:runtime});
  const entry=await bundle({entryPoints:[join(root,"webgpu/tests/entries/relight-reference.ts")],
    bundle:true,target:"es2022",format:"iife",write:false});
  const sheet=new PNG({width:width*2,height:height*3});
  const reference:number[]=[];
  for(let step=0;step<3;step++){
    const script=join(run,"reference-"+step+".js");
    writeFileSync(script,"const roomStep="+step+";\n"+entry.outputFiles[0].text);
    const shot=join(run,"reference-"+step+".png");
    const log=await launch(host,["--runtime",runtime,"--script",script,"--assets",run,"--presets",join(root,"presets"),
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
    expect(response>60,"Expected a visible indirect return in the path reference "+reference);
    expect(Math.abs(bounce[1]-bounce[dark]-response)<response*0.25,
      "Indirect response differs from the reference by over 25% on the shaded wall "+reference);
  }
  return {samples,reference,hybrid:bounce.slice(0,3)};
}
async function furnace(){
  const furnace=await capture(await app("relight-furnace"),"furnace","furnace");
  const uniform=furnace.map(image=>red(image,0.25,0.25,0.75,0.75));
  const corner=furnace.map(image=>red(image,0,0,0.01,0.01));
  for(const values of [uniform,corner]){
    expect(values[0]>60 && values[0]<240 && values[2]<3,"Expected a diffuse-only environment "+values);
    expect(Math.abs(values[1]-values[0])<=2,"Clipped a uniform HDR environment "+values);
  }
  return {uniform,corner};
}
// Compare small patches within each tilted and front-facing receiver.
// An average over the frame could hide alternating false shadow bands.
async function range(){
  const range=await capture(await app("relight-range"),"range","range");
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
      const lo=Math.min(...levels), hi=Math.max(...levels), where=` in step ${step}, panel ${col} ${row?"below":"above"}: `;
      expect(hi>170 && hi<205,"Invalid lit control"+where+levels);
      if(step===0 && col===2) expect(lo>50 && lo<125,"Invalid cast shadow"+where+levels);
      else expect(lo>165,"Unexpected occlusion"+where+levels);
    }
    expect(worst<6,`Moving the near plane changed surface visibility in step ${step} by ${worst}`);
    return worst;
  });
  return {rangeError};
}
const parts={room,turn,glass,furnace,range};
const only=options.only?.split(",") ?? Object.keys(parts);
const results=await Promise.all(only.map(name=>{
  const part=parts[name as keyof typeof parts];
  assert.ok(part,"No part "+name);
  return part();
}));
const report=Object.assign({profile},...results);
writeFileSync(join(run,"results.json"),JSON.stringify(report,null,2));
console.log(run,JSON.stringify(report));
for(const message of wrong) console.error("not ok "+message);
process.exitCode=wrong.length?1:0;
