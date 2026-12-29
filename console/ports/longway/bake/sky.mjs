// Bakes the sky every 900 metres: node sky.mjs OUT [step] [from] [to]
import fs from 'node:fs'
import {open} from './browser.mjs'
const [out,step='900',from='0',to='32400']=process.argv.slice(2)
fs.mkdirSync(out,{recursive:true})
const {browser,page}=await open({extra:'&bake'})
try{for(let s=+from;s<+to;s+=+step){
  const name=`${out}/${String(s).padStart(5,'0')}`
  if(fs.existsSync(name+'.json'))continue
  const {data,...rest}=await page.evaluate(async s=>{const {base,bytes,...r}=await bake.sky(s);return {...r,data:[base,bytes].map(base64)}},s)
  fs.writeFileSync(name+'.bin',Buffer.concat(data.map(d=>Buffer.from(d,'base64'))))
  fs.writeFileSync(name+'.json',JSON.stringify(rest))
  console.log(s,rest.gain)
}}finally{await browser.close()}
