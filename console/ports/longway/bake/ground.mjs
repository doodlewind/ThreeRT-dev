// Bakes the ground: node ground.mjs OUT [from] [to], tiles. What is there stays.
import fs from 'node:fs'
import {open} from './browser.mjs'
const [out,from='0',to='180']=process.argv.slice(2)
fs.mkdirSync(out,{recursive:true})
const name=(id,half)=>`${out}/${String(id).padStart(3,'0')}${'ab'[half]}`
const jobs=[]
for(let id=+from;id<+to;id++)for(const half of [0,1])if(!fs.existsSync(name(id,half)+'.json'))jobs.push([id,half])
const {browser,page}=await open({extra:'&bake'})
try{
  for(const [id,half] of jobs){
    const t=performance.now()
    const list=await page.evaluate(async([id,half])=>(await bake.piece(id,half)).map(({bytes,place,uv,index,...r})=>({...r,
      data:[bytes,place,uv,index].map(a=>base64(new Uint8Array(a.buffer,a.byteOffset,a.byteLength)))})),[id,half])
    const chunks=[],parts=[]
    let at=0
    for(const {data,...rest} of list){
      const [texels,place,uv,index]=data.map(d=>{const b=Buffer.from(d,'base64'),range=[at,b.length];chunks.push(b);at+=b.length;return range})
      parts.push({...rest,texels,place,uv,index})
    }
    fs.writeFileSync(name(id,half)+'.bin',Buffer.concat(chunks))
    fs.writeFileSync(name(id,half)+'.json',JSON.stringify(parts))
    console.log(id,'ab'[half],Math.round(performance.now()-t),'ms',(at/2**20).toFixed(1),'MiB',parts.map(p=>p.gain.toFixed(2)).join(' '))
  }
}finally{await browser.close()}
