// areas0.pak, the ground, from what bake/ made: node pack.mjs GAME BAKED OUT [from] [to], tiles.
// With FINE=a,b only the pieces from a to b have their finest level, and only twice as many the next; a,b;c,d for more.
import fs from 'node:fs'
import {pathToFileURL} from 'node:url'
import path from 'node:path'
import {Areas,VITA} from '../../../ps3/tools/areas.mjs'
import {shape,LIT} from './mesh.mjs'
const [game,baked,out,from='0',to='180']=process.argv.slice(2)
const load=f=>import(pathToFileURL(path.resolve(game,f)))
const {route,TILE}=await load('src/route.js')
fs.mkdirSync(out,{recursive:true})
const file=new Areas(out+'/areas0.pak',1100)
const lit=file.layout(...LIT)
const ground=file.material('ground','ground',lit,['two_sided'])
export const anchor=id=>{const r=route((id+.5)*TILE);return [Math.round(r.x),Math.round(r.h)]}
// Which level of the pictures each distance begins with, and how far its surface may be off, in metres.
const off=(process.env.OFF||'2,5,14').split(',').map(Number)
// Of the farthest the border gives way too, by less than a pixel there.
const LEVELS=VITA?[{mip:1,off:off[0]},{mip:2,off:off[1]},{mip:4,off:off[2],free:true}]:[{mip:0,off:.4},{mip:1,off:1.5},{mip:3,off:6}]
const BANDS={road0:[.004,128],road1:[.004,128],band0:[.02,128],band1:[.035,128],band2:[.09,128],band3:[.35,16],band4:[1.6,16]}
const fine=(process.env.FINE||'0,1000').split(';').map(r=>r.split(',').map(Number))
const wanted=(p,k)=>k>1||fine.some(([a,b])=>p>=a&&p<a+(b-a)*(k+1))
const total=[0,0,0],count=[0,0,0]
function mesh(p,name,[x,y],k){
  const [error,fine]=BANDS[name],n=p.place.length/3
  const at=new Float32Array(n*3)
  for(let i=0;i<n;i++){
    // Where two bands meet both have the coarser one's places.
    const edge=name==='band2'&&Math.abs(p.uv[2*i]*2-1)>.985,q=edge?16:fine
    at[3*i]=Math.round((p.place[3*i]-x)*q)/q
    at[3*i+1]=Math.round((p.place[3*i+1]-y)*q)/q
    at[3*i+2]=Math.round(p.place[3*i+2]*q)/q
  }
  let wide=0
  for(let i=0;i<n;i++)wide=Math.max(wide,Math.abs(at[3*i]))
  // Each half of the baked meshes covers the whole tile. Its own rows are those inside its picture.
  const index=p.index.filter((_,i)=>{const t=i-i%3,v=(p.uv[2*p.index[t]+1]+p.uv[2*p.index[t+1]+1]+p.uv[2*p.index[t+2]+1])/3;return v>0&&v<1})
  const m=shape(at,p.uv,index,{fine,error:error*LEVELS[k].off,lock:!LEVELS[k].free,wide:[Math.min(wide,60),90]})
  count[k]+=m.index.length/3
  return m
}
for(let id=+from;id<+to;id++)for(const half of [0,1]){
  const name=`${baked}/ground/${String(id).padStart(3,'0')}${'ab'[half]}`
  const list=JSON.parse(fs.readFileSync(name+'.json')),bytes=fs.readFileSync(name+'.bin')
  const view=([at,n],T)=>{const b=bytes.subarray(at,at+n);return T===Buffer?b:new T(b.buffer.slice(b.byteOffset,b.byteOffset+n))}
  const a=anchor(id)
  for(const [k,{mip}] of LEVELS.entries()){
    if(!wanted(id*2+half,k))continue
    const parts=[],textures=[]
    for(const p of list){
      const first=Math.min(mip,p.levels.length-1),l=p.levels[first]
      parts.push({...mesh({place:view(p.place,Float32Array),uv:view(p.uv,Float32Array),index:view(p.index,Uint32Array)},p.name,a,k),
        material:ground,value:[1/p.gain],texture:[textures.length]})
      textures.push({format:'dxt1',w:l.w,h:l.h,mips:p.levels.length-first,srgb:true,aniso:k===2?2:p.name.startsWith('road')?8:4,bytes:view(p.texels,Buffer).subarray(l.first*8)})
    }
    total[k]+=file.area((id*2+half)+360*k,parts,textures)
  }
}
const n=2*(to-from)
console.log(`${(file.close()/2**20).toFixed(0)} MiB; a piece: ${total.map((t,k)=>(t/n/2**20).toFixed(2)+' MiB, '+Math.round(count[k]/n)+' triangles').join('; ')}`)
