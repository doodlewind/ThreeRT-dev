// What a car on the road has around it: node around.mjs OUT [from] [to], stations. Cubes every 90 m, the sun every 2.5 m.
import fs from 'node:fs'
import {open} from './browser.mjs'
const [out,from='0',to='32400']=process.argv.slice(2)
fs.mkdirSync(out,{recursive:true})
const {browser,page}=await open({extra:'&bake'})
try{for(let s=+from;s<+to;s+=90){
  const name=`${out}/${String(s).padStart(5,'0')}`
  if(fs.existsSync(name+'.json'))continue
  const r=await page.evaluate(async s=>{const sun=[];for(let k=0;k<3;k++)sun.push(...await bake.sunshine(s+15+30*k));return {sun,cube:base64(new Uint8Array((await bake.environment(s)).buffer))}},s)
  fs.writeFileSync(name+'.half',Buffer.from(r.cube,'base64'));fs.writeFileSync(name+'.json',JSON.stringify(r.sun.map(v=>+v.toFixed(3))))
  if(s%900===0)console.log(s,r.sun.map(v=>v.toFixed(1)).join(' '))
}}finally{await browser.close()}
