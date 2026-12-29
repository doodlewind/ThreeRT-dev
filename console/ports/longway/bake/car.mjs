// The car: node car.mjs OUT
import fs from 'node:fs'
import {open} from './browser.mjs'
const [out]=process.argv.slice(2)
fs.mkdirSync(out,{recursive:true})
const {browser,page}=await open({extra:'&bake'})
try{
  for(const which of ['car','cabin','other','flock']){
  const {list,data,nodes,pictures}=await page.evaluate(async which=>{
    const {parts,nodes,pictures}=await bake.vehicle(which==='car'||which==='cabin'?{cockpit:which==='cabin'}:{visitor:which}),data=[],add=a=>{data.push(base64(new Uint8Array(a.buffer,a.byteOffset,a.byteLength)));return a.length}
    return {nodes,pictures,list:parts.map(p=>({...p.info,at:add(p.at),normal:add(p.normal),uv:add(p.uv),color:add(p.color),finish:add(p.finish),index:add(p.index)})),data}
  },which)
  const name=out+'/'+which
  fs.writeFileSync(name+'.bin',Buffer.concat(data.map(d=>Buffer.from(d,'base64'))))
  fs.writeFileSync(name+'.json',JSON.stringify({nodes,parts:list}))
  console.log(list.length,'meshes',list.reduce((n,l)=>n+l.index/3,0),'triangles',Object.keys(nodes).join(' '),Object.keys(pictures).length)
  for(const [k,v] of Object.entries(pictures))fs.writeFileSync(`${out}/${k}.png`,Buffer.from(v.split(',')[1],'base64'))
  }
}finally{await browser.close()}
