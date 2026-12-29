// Bakes the mountains: node ranges.mjs OUT [share] [of], for several at once. What is there stays.
import fs from 'node:fs'
import {open} from './browser.mjs'
const [out,share='0',of='1']=process.argv.slice(2)
// Radians of a pixel: 36 degrees over 810 lines.
const FINE=+process.env.FINE||.0008
fs.mkdirSync(out,{recursive:true})
const {browser,page}=await open({extra:'&bake'})
try{
  const list=(await page.evaluate(()=>bake.ranges())).filter(r=>r.seen.length)
  if(share==='0')fs.writeFileSync(out+'/list.json',JSON.stringify(list))
  const name=r=>`${out}/${r.kind}-${String(r.id).padStart(4,'0')}`
  // Those next to one stretch of the road together: the light goes with it.
  const rows=Map.groupBy(list.filter(r=>!fs.existsSync(name(r)+'.json')),r=>Math.floor(r.row/3)*3+1)
  const order=[...rows.keys()].sort((a,b)=>a-b).filter((_,i)=>i%of===+share)
  let n=0,bytes=0
  for(const row of order){
    const t=performance.now()
    await page.evaluate(s=>bake.stand(s),row*100+50)
    for(const r of rows.get(row)){
      const {data,...rest}=await page.evaluate(async([r,fine])=>{
        const {bytes,place,uv,index,...rest}=await bake.range(r,fine)
        return {...rest,data:[bytes,place,uv,index].map(a=>base64(new Uint8Array(a.buffer,a.byteOffset,a.byteLength)))}
      },[r,FINE])
      const chunks=data.map(d=>Buffer.from(d,'base64'))
      let at=0
      const [texels,place,uv,index]=chunks.map(b=>{const range=[at,b.length];at+=b.length;return range})
      fs.writeFileSync(name(r)+'.bin',Buffer.concat(chunks))
      fs.writeFileSync(name(r)+'.json',JSON.stringify({...rest,texels,place,uv,index}))
      n++;bytes+=texels[1]
    }
    console.log(row,rows.get(row).length,Math.round(performance.now()-t),'ms',n,(bytes/2**20).toFixed(0),'MiB')
    if(process.env.ONLY)break
  }
}finally{await browser.close()}
