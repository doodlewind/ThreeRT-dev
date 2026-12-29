// What the game's own exposure meter reads along the road: node meter.mjs OUT.json [step] [from] [to]
import fs from 'node:fs'
import {open} from './browser.mjs'
const [out,step='100',from='0',to='32400']=process.argv.slice(2)
const {browser,page}=await open({width:640,height:360})
const rows=[]
try{
  for(let s=+from;s<+to;s+=+step)rows.push(await page.evaluate(async s=>{
    const {world,temporal}=lab,device=world.renderer.backend.device
    const read=async shot=>{
      const v={s,speed:18,travel:s,time:s/18,offset:1.63,open:false,color:0,wheel:0,brake:0,cockpit:!!shot.cockpit}
      await lab.stream(s)
      for(let i=0;i<2;i++)await lab.render(v,shot,1/24,true,true,1)
      const b=device.createBuffer({size:256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ}),e=device.createCommandEncoder()
      const t=world.renderer.backend.get(temporal.stock.meter.light).texture
      e.copyTextureToBuffer({texture:t},{buffer:b,bytesPerRow:256},[1,1])
      device.queue.submit([e.finish()]);await b.mapAsync(1)
      const h=new Uint16Array(b.getMappedRange().slice(0,8));b.destroy()
      const f=x=>{const m=x&1023,k=x>>10&31;return (x>>15?-1:1)*(k?2**(k-15)*(1+m/1024):m*2**-24)}
      return [f(h[0]),f(h[3])].map(x=>+x.toFixed(4))
    }
    return [s,...await read({}),...await read({cockpit:true})]
  },s))
  fs.writeFileSync(out,JSON.stringify(rows))
  console.log(rows.length,'stations',rows.slice(0,5).join(' | '))
}finally{await browser.close()}
