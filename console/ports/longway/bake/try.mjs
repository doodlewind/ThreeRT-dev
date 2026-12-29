import fs from 'node:fs'
import {open} from './browser.mjs'
import {dds} from './dds.mjs'
const [out,id='1',which='1']=process.argv.slice(2)
const {browser,page}=await open({extra:'&bake'})
try{
  const t=performance.now()
  const list=await page.evaluate(async([id,which])=>(await bake.piece(id,which)).map(({bytes,...r})=>({...r,data:base64(bytes)})),[+id,+which])
  console.log('baked in',Math.round(performance.now()-t))
  for(const p of list){
    const b=Buffer.from(p.data,'base64')
    fs.writeFileSync(`${out}/${p.name}.dds`,dds(p.w,p.h,b.subarray(0,p.w*p.h/2)))
    console.log(p.name,p.w,p.h,p.levels.length,b.length)
  }
}finally{await browser.close()}
