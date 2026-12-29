// areas7.pak, what is built at one place on the road: node built.mjs GAME BAKED OUT [APP]; built.json for the app says where
import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {Areas} from '../../../ps3/tools/areas.mjs'
import {shape,LIT} from './mesh.mjs'
const [game,baked,out]=process.argv.slice(2)
const {route}=await import(pathToFileURL(path.resolve(game,'src/route.js')))
const names=fs.readdirSync(baked+'/built').filter(f=>f.endsWith('.json')).sort(),file=new Areas(out+'/areas7.pak',16)
const material=file.material('ground','ground',file.layout(...LIT),['two_sided']),lamps=file.material('ground','lamps',file.layout(...LIT),['two_sided']),sites=[]
for(const [n,f] of names.entries()){
  const m=JSON.parse(fs.readFileSync(`${baked}/built/${f}`)),stem=`${baked}/built/${f.slice(0,-5)}`
  const {charts}=JSON.parse(fs.readFileSync(stem+'.charts')),raw=fs.readFileSync(stem+'.raw'),r=route(m.s),base=[Math.round(r.x),Math.round(r.h),-m.s],parts=[]
  let at=0
  m.list.forEach((o,i)=>{
    const p=new Float32Array(raw.buffer.slice(raw.byteOffset+at,raw.byteOffset+at+o.place*4));at+=(o.place+o.index)*4
    const c=charts[i];if(!c)return
    // In stretches of road, for the eye and for indices of 16 bits.
    const groups=new Map()
    for(let k=0;k<c.index.length;k+=3){const key=Math.floor((p[3*c.from[c.index[k]]+2]-base[2]+1000)/40);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(c.index[k],c.index[k+1],c.index[k+2])}
    for(const index of groups.values()){
      const used=new Map(),place=[],uv=[],idx=index.map(v=>{if(!used.has(v)){used.set(v,used.size);for(let k=0;k<3;k++)place.push(p[3*c.from[v]+k]-base[k]);uv.push(c.uv[2*v],c.uv[2*v+1])}return used.get(v)})
      let far=0,mid=[0,0,0];for(let k=0;k<place.length;k++)mid[k%3]+=place[k]/(place.length/3)
      mid=mid.map(Math.round);for(let k=0;k<place.length;k++)far=Math.max(far,Math.abs(place[k]-mid[k%3]))
      parts.push({...shape(Float32Array.from(place),Float32Array.from(uv),Uint32Array.from(idx),{fine:2**Math.floor(Math.log2(32000/(far+1))),error:o.name.includes('ground')?.1:.012,wide:[60,60],origin:mid,lock:true}),
        material:f.startsWith('tunnel')?lamps:material,value:[1/m.gain],texture:[0]})
    }
  })
  file.area(n,parts,[{format:'dxt1',w:m.w,h:m.h,mips:m.levels.length,srgb:true,aniso:4,bytes:fs.readFileSync(stem+'.bc1')}])
  sites.push([m.s,base[0],base[1]]);console.log(f,parts.length,'parts',parts.reduce((s,p)=>s+p.index.length/3,0),'triangles')
}
file.close();fs.writeFileSync((process.argv[5]||out+'/../app')+'/built.json',JSON.stringify(sites))
