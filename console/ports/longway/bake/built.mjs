// Tunnels, galleries and the pools under the falls, which stand once on the road: node built.mjs OUT
import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import {open} from './browser.mjs'
const [out]=process.argv.slice(2)
fs.mkdirSync(out,{recursive:true})
// Stations between which each is, and what a picture of it may have.
const SITES=[['falls0',6970],['tunnel0',12160],['falls1',13054],['falls2',18408],['tunnel1',18934],['tunnel2',28268]]
const {browser,page}=await open({extra:'&bake'})
const pull=r=>r.map(d=>Buffer.from(d,'base64'))
try{for(const [name,s] of SITES){
  if(fs.existsSync(`${out}/${name}.json`))continue
  const {list,data}=await page.evaluate(async s=>{
    const data=[],add=a=>{data.push(base64(new Uint8Array(a.buffer,a.byteOffset,a.byteLength)));return a.length}
    return {list:(await bake.builtAt(s)).map(o=>({name:o.name,place:add(o.place),index:add(o.index)})),data}
  },s)
  fs.writeFileSync(`${out}/${name}.raw`,Buffer.concat(pull(data)));fs.writeFileSync(`${out}/${name}.list`,JSON.stringify({s,list}))
  execFileSync('uv',['run','-q','--python','3.12','--with','xatlas','--with','numpy','python',import.meta.dirname+'/unwrap.py',`${out}/${name}`],{stdio:'inherit'})
  const {w,h,charts}=JSON.parse(fs.readFileSync(`${out}/${name}.charts`))
  // Its light, from the middle of what the road passes there.
  const r=await page.evaluate(async([s,charts,w,h])=>{const r=await bake.builtLight(s,charts,w,h);return {levels:r.levels,gain:r.gain,data:base64(r.bytes)}},[s,charts,w,h])
  fs.writeFileSync(`${out}/${name}.bc1`,Buffer.from(r.data,'base64'))
  fs.writeFileSync(`${out}/${name}.json`,JSON.stringify({s,w,h,gain:r.gain,levels:r.levels,list}))
  console.log(name,list.map(l=>l.name+' '+l.index/3).join(', '),w,h,r.gain.toFixed(2))
}}finally{await browser.close()}
