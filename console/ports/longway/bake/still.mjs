// Reference pictures from the original game: node still.mjs out.png '{"s":305}'
import fs from 'node:fs'
import {open} from './browser.mjs'
const [out,...shots]=process.argv.slice(2)
const {browser,page}=await open({width:+process.env.W||1280,height:+process.env.H||720})
try{for(const text of shots){
  const o=JSON.parse(text)
  const url=await page.evaluate(async({s,n=16,shot={},speed=18,offset=1.63,open=false,color=0,scale=1})=>{
    const dt=1/24;let url
    await lab.stream(s-speed*(n-1)*dt)
    for(let i=0;i<n;i++){
      const station=s+speed*(1+i-n)*dt
      const p=lab.render({s:station,speed,travel:station,time:station/18,offset,color,open,wheel:0,brake:0,cockpit:!!shot.cockpit},shot,dt,!i,!i,1)
      if(i===n-1)url=document.querySelector('canvas').toDataURL('image/png')
      await p
    }
    return url
  },o)
  fs.writeFileSync(`${out}/${o.name||o.s}.png`,Buffer.from(url.split(',')[1],'base64'))
  console.log('wrote',o.name||o.s)
}}finally{await browser.close()}
