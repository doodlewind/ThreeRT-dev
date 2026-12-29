// Bakes lakes and the sea: node water.mjs OUT [from] [to], pieces of 90 m
import fs from 'node:fs'
import {open} from './browser.mjs'
const [out,from='0',to='360']=process.argv.slice(2)
fs.mkdirSync(out,{recursive:true})
const {browser,page}=await open({extra:'&bake'})
try{for(let i=+from;i<+to;i++){
  const name=out+'/'+String(i).padStart(3,'0')
  if(fs.existsSync(name+'.json'))continue
  const {list,data}=await page.evaluate(async i=>{
    const data=[],add=a=>{data.push(base64(new Uint8Array(a.buffer,a.byteOffset,a.byteLength)));return a.byteLength}
    return {list:(await bake.water(i)).map(({bytes,weight,place,uv,index,...r})=>({...r,bytes:add(bytes),weight:add(weight),place:add(place),uv:add(uv),index:add(index)})),data}
  },i)
  fs.writeFileSync(name+'.bin',Buffer.concat(data.map(d=>Buffer.from(d,'base64'))))
  fs.writeFileSync(name+'.json',JSON.stringify(list))
  if(list.length&&i%10===0)console.log(i,list.map(l=>`${l.id}/${l.band} ${l.index/12} ${l.gain.toFixed(1)}`).join(', '))
}}finally{await browser.close()}
