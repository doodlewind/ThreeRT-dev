// Opens the bake page in a headless Chrome. GAME=~/code/3rt/longway
import {createRequire} from 'node:module'
import path from 'node:path'
const require=createRequire(path.resolve(process.env.LONGWAY)+'/package.json')
const {chromium}=await import(require.resolve('playwright').replace(/index\.js$/,'index.mjs'))
export async function open({width=1280,height=720,quality='high',port=process.env.PORT||4190,extra=''}={}){
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-webgpu','--enable-dawn-features=allow_unsafe_apis']})
  const page=await browser.newPage({viewport:{width,height}})
  await page.routeWebSocket(/./,()=>{})
  let n=0
  page.on('console',m=>{if(m.type()!=='debug'&&n++<8)console.log('['+m.type()+']',m.text().slice(0,900))})
  page.on('pageerror',e=>console.log('[pageerror]',e.stack))
  await page.goto(`http://localhost:${port}/bake.html?w=${width}&h=${height}&quality=${quality}${extra}`)
  await page.waitForFunction(()=>window.ready!=null,null,{timeout:60000})
  await page.evaluate(()=>window.ready)
  return {browser,page}
}
