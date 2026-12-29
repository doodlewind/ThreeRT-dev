// Bakes what stands on the ground: node stuff.mjs OUT [from] [to], tiles; node stuff.mjs OUT atlas
import fs from 'node:fs'
import {open} from './browser.mjs'
const [out,from='0',to='180']=process.argv.slice(2)
fs.mkdirSync(out,{recursive:true})
const {browser,page}=await open({extra:'&bake'})
try{
  if(from==='atlas'){
    const all=await page.evaluate(async()=>Object.entries(await bake.atlas()).map(([name,v])=>({name,mean:v.mean,looks:v.looks,size:v.size,data:base64(new Uint8Array(v.texels.buffer))})))
    for(const {data,...a} of all){fs.writeFileSync(`${out}/${a.name}.half`,Buffer.from(data,'base64'));fs.writeFileSync(`${out}/${a.name}.json`,JSON.stringify(a))}
    console.log(all.map(a=>a.name))
  }else for(let id=+from;id<+to;id++)for(const half of [0,1]){
    const name=`${out}/${String(id).padStart(3,'0')}${'ab'[half]}`
    if(fs.existsSync(name+'.json'))continue
    const t=performance.now()
    const {data,list}=await page.evaluate(async([id,half])=>{
      const list=[],data=[],add=a=>{data.push(base64(new Uint8Array(a.buffer,a.byteOffset,a.byteLength)));return a.length}
      for(let level=0;level<3;level++)for(const [kind,o] of Object.entries(await bake.things(id,half,level)))list.push({level,kind,place:add(o.place),light:add(o.light),uv:add(o.uv),index:add(o.index)})
      list.push({kind:'cards',rows:add(await bake.plants(id,half))})
      return {list,data}
    },[id,half])
    const chunks=data.map(d=>Buffer.from(d,'base64'))
    fs.writeFileSync(name+'.bin',Buffer.concat(chunks))
    fs.writeFileSync(name+'.json',JSON.stringify(list))
    console.log(id,'ab'[half],Math.round(performance.now()-t),'ms',list.map(l=>l.rows?'cards '+l.rows/12:l.kind+l.level+' '+l.index/3).join(', '))
  }
}finally{await browser.close()}
