// areas6.pak, lakes and the sea for each 90 m: node water.mjs GAME BAKED OUT [from] [to], pieces
import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {Areas,swizzle} from '../../../ps3/tools/areas.mjs'
import {LIT} from './mesh.mjs'
import {bc1} from './bc1.mjs'
import {createRequire} from 'node:module'
const {MeshoptSimplifier:S,MeshoptEncoder:E}=createRequire(path.resolve(process.env.LONGWAY)+'/package.json')('meshoptimizer')
await Promise.all([S.ready,E.ready])
// It is flat, and around rocks as fine as its waves were: as many triangles as its picture and the shore need. Metres.
const WIDE=[24,71,405,3100],ERROR=[.12,.3,.8,4]
function simpler(p,uv,index,band){
  const where=new Float32Array(uv.length);for(let k=0;k<uv.length;k+=2){where[k]=uv[k]*WIDE[band];where[k+1]=uv[k+1]*102}
  const w=.5/S.getScale(p,3),[less]=S.simplifyWithAttributes(index,p,3,where,2,[w,w],null,0,ERROR[band],['ErrorAbsolute','LockBorder'])
  const [remap,used]=E.reorderMesh(less,true,true),place=new Float32Array(used*3),to=new Float32Array(used*2)
  for(let i=0;i<p.length/3;i++){const j=remap[i];if(j<used){place.set(p.subarray(3*i,3*i+3),3*j);to.set(uv.subarray(2*i,2*i+2),2*j)}}
  return [place,to,less]
}
let before=0,after=0
const [game,baked,out,from='0',to='360']=process.argv.slice(2)
const {route,TILE}=await import(pathToFileURL(path.resolve(game,'src/route.js')))
const file=new Areas(out+'/areas6.pak',360),water=file.material('water','water',file.layout(...LIT),['two_sided'])
// Slopes of small waves that repeat: a sum of whole numbers of waves over the picture, the short ones weaker.
const N=128,waves=[]
let seed=9
const random=()=>(seed=Math.imul(seed^seed>>>15,0x2c1b3c6d)+0x3c6ef372>>>0)/2**32
for(let k=0;k<70;k++){const a=random()*6.283,f=2+Math.floor(26*random()**1.5),x=Math.round(f*Math.cos(a)),y=Math.round(f*Math.sin(a));if(x||y)waves.push([x,y,random()*6.283,1/Math.hypot(x,y)**.55])}
let level=new Float32Array(N*N*2)
for(let y=0;y<N;y++)for(let x=0;x<N;x++)for(const [i,j,p,a] of waves){const s=a*Math.cos(6.283185*(i*x+j*y)/N+p),l=Math.hypot(i,j);level[(y*N+x)*2]+=s*i/l;level[(y*N+x)*2+1]+=s*j/l}
const most=level.reduce((m,v)=>Math.max(m,Math.abs(v)),0),slopes=[]
let mips=0
for(let n=N;n>=1;n>>=1,mips++){
  const b=Buffer.alloc(n*n*4,255)
  for(let i=0;i<n*n;i++){b[4*i+1]=Math.round(127.5+127.5*level[2*i]/most);b[4*i+2]=Math.round(127.5+127.5*level[2*i+1]/most)}
  slopes.push(swizzle(n,n,4,b))
  if(n>1){const m=n/2,next=new Float32Array(m*m*2);for(let y=0;y<m;y++)for(let x=0;x<m;x++)for(let k=0;k<2;k++)next[(y*m+x)*2+k]=(level[(2*y*n+2*x)*2+k]+level[(2*y*n+2*x+1)*2+k]+level[((2*y+1)*n+2*x)*2+k]+level[((2*y+1)*n+2*x+1)*2+k])/4;level=next}
}
const ripples={format:'argb8',w:N,h:N,mips,repeat:true,bytes:Buffer.concat(slopes)}
let pieces=0,size=0
for(let i=+from;i<+to;i++){
  const name=baked+'/water/'+String(i).padStart(3,'0')
  if(!fs.existsSync(name+'.json'))continue
  const list=JSON.parse(fs.readFileSync(name+'.json')),b=fs.readFileSync(name+'.bin')
  if(!list.length)continue
  const id=i>>1,r=route((id+.5)*TILE),x0=Math.round(r.x),y0=Math.round(r.h),parts=[],textures=[ripples]
  let at=0
  const take=(n,T)=>{const v=T?new T(b.buffer.slice(b.byteOffset+at,b.byteOffset+at+n)):b.subarray(at,at+n);at+=n;return v}
  for(const l of list){
    const texels=take(l.bytes),weight=take(l.weight),all=[take(l.place,Float32Array),take(l.uv,Float32Array),take(l.index,Uint32Array)]
    const [p,uv,index]=simpler(...all,l.band)
    before+=all[2].length/3;after+=index.length/3
    const mirror=[]
    let w=l.w,h=l.h,m=Float32Array.from(weight,v=>v/255),n=0
    for(;n<l.levels.length;n++){
      const rgb=new Float32Array(w*h*3);for(let k=0;k<w*h;k++)rgb.fill(m[k],3*k,3*k+3)
      if(n)mirror.push(bc1(rgb,w,h))                 // half as fine as its colours
      const a=w>>1,c=h>>1,next=new Float32Array(a*c);for(let y=0;y<c;y++)for(let x=0;x<a;x++)next[y*a+x]=(m[2*y*w+2*x]+m[2*y*w+2*x+1]+m[(2*y+1)*w+2*x]+m[(2*y+1)*w+2*x+1])/4
      w=a;h=c;m=next
    }
    const count=p.length/3,vertices=Buffer.alloc(count*12),low=[1e9,1e9,1e9],high=[-1e9,-1e9,-1e9]
    let mid=0;for(let k=0;k<count;k++)mid+=p[3*k]/count
    // Its edge is the next one's too, to the bit: both on the coarser grid of the two.
    const sides=new Map(),edge=new Set()
    for(let k=0;k<index.length;k++){const a=index[k],b=index[k%3===2?k-2:k+1],e=a<b?a+','+b:b+','+a;sides.set(e,(sides.get(e)||0)+1)}
    for(const [e,n] of sides)if(n===1)for(const v of e.split(','))edge.add(+v)
    const origin=[Math.round(mid)-x0,Math.round(p[1])-y0,-(i%2*90+45)],unit=l.band<2?1/128:1/8
    for(let k=0;k<count;k++){
      const q=[p[3*k]-x0,p[3*k+1]-y0,p[3*k+2]+id*TILE]
      if(edge.has(k))for(let c=0;c<3;c++)q[c]=Math.round(q[c]*8)/8
      q.forEach((v,c)=>{vertices.writeInt16BE(Math.max(-32768,Math.min(32767,Math.round((v-origin[c])/unit))),k*12+2*c);low[c]=Math.min(low[c],v);high[c]=Math.max(high[c],v)})
      for(let c=0;c<2;c++)vertices.writeInt16BE(Math.round(Math.min(1,Math.max(0,uv[2*k+c]))*32767),k*12+8+2*c)
    }
    parts.push({origin,unit,low,high,vertices,index:Array.from(index),material:water,value:[1/l.gain,l.id],texture:[textures.length,textures.length+1,0]})
    textures.push({format:'dxt1',w:l.w,h:l.h,mips:l.levels.length,srgb:true,aniso:4,bytes:texels},{format:'dxt1',w:l.w>>1,h:l.h>>1,mips:mirror.length,aniso:4,bytes:Buffer.concat(mirror)})
  }
  size+=file.area(i,parts,textures);pieces++
}
file.close();console.log(pieces,'pieces of',Math.round(size/pieces/1024),'KiB,',before,'triangles made',after)
