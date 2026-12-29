// areas3.pak, what stands on the ground, in three levels, and areas4.pak, the grass near the road:
//     node stuff.mjs GAME BAKED OUT [from] [to], tiles; FINE=a,b as for pack.mjs
import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {Areas,VITA} from '../../../ps3/tools/areas.mjs'
const [game,baked,out,from='0',to='180']=process.argv.slice(2)
const {route,TILE,smooth}=await import(pathToFileURL(path.resolve(game,'src/route.js')))
const {createRequire}=await import('node:module')
const {MeshoptEncoder:E,MeshoptSimplifier:S}=createRequire(path.resolve(game)+'/package.json')('meshoptimizer')
await Promise.all([E.ready,S.ready])
if(VITA)S.useExperimentalFeatures=true
const fine=(process.env.FINE||'0,1000').split(';').map(r=>r.split(',').map(Number))
const wanted=(p,k)=>k>1||fine.some(([a,b])=>p>=a&&p<a+(b-a)*(k+1))
const atlas=JSON.parse(fs.readFileSync(baked+'/stuff/atlas.json')),looks=JSON.parse(fs.readFileSync(baked+'/stuff/cards.json')).looks
const stuff=new Areas(out+'/areas3.pak',1080),grass=new Areas(out+'/areas4.pak',360)
const MESH=[16,[[0,0,4,'s16'],[3,8,4,'u8n'],[8,12,2,'s16']]],CARD=[24,[[0,0,4,'s16'],[1,8,4,'s16'],[3,16,4,'u8n'],[8,20,2,'s16']]]
const LIGHT=2,ROCK=1/64
const mesh=stuff.layout(...MESH)
const turned=stuff.layout(...CARD)
// For the first two levels, and for the farthest.
const MATERIAL=['propn','prop'].map((v,i)=>({solid:stuff.material(v,'prop',mesh),sheet:stuff.material(v,'prop',mesh,['two_sided']),
  scrub:stuff.material(v,'scrub',mesh,['two_sided','alpha_test']),sprays:stuff.material(v,'sprays',mesh,['two_sided','alpha_test']),
  shrub:stuff.material(i?'card':'cardn','card',turned,['two_sided','alpha_test'])}))
const tuft=grass.material('cardn','tuft',grass.layout(...CARD),['two_sided','alpha_test','fringe'])
const clampByte=v=>Math.max(0,Math.min(255,Math.round(v))),paint=(v,most)=>clampByte(255*Math.sqrt(Math.max(0,v)/most))
const s16=v=>Math.max(-32768,Math.min(32767,Math.round(v)))
// Pieces of a mesh of at most 65535 vertices that lie together: 30 metres of one side of the road, near it or not.
function split(o,centre,kind,level){
  const groups=new Map(),n=o.index.length
  for(let i=0;i<n;i+=3){
    const a=o.index[i]*3,x=o.place[a]-centre[0],z=o.place[a+2]-centre[2]
    const near=Math.abs(x)<36&&Math.abs(o.place[a+1]-centre[1])<40
    const key=(near?0:12)+Math.min(2,Math.max(0,Math.floor((z+45)/30)))*2+(x>0?1:0)+(near?0:Math.min(3,Math.floor(Math.abs(x)/90))*6)
    if(!groups.has(key))groups.set(key,[])
    groups.get(key).push(o.index[i],o.index[i+1],o.index[i+2])
  }
  // A rock's picture lies on the side that a triangle faces, so that no triangle has it from two sides, smeared.
  const rock=kind==='solid'||kind==='sheet',side=i=>{
    if(!rock)return 0
    const [a,b,c]=[0,1,2].map(k=>3*i[k]),P=o.place,u=[0,1,2].map(k=>P[b+k]-P[a+k]),v=[0,1,2].map(k=>P[c+k]-P[a+k])
    const n=[u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]].map(Math.abs)
    return n[0]>n[1]&&n[0]>n[2]?0:n[1]>n[2]?1:2
  }
  const parts=[]
  for(const [key,all] of groups)for(let first=0;first<all.length;){
    const unit=key<12?1/512:1/32,at=new Map(),index=[],low=[1e9,1e9,1e9],high=[-1e9,-1e9,-1e9],rows=[]
    while(first<all.length&&at.size<65000){
      const f=side([all[first],all[first+1],all[first+2]])
      for(let k=0;k<3;k++){
        const i=all[first+k]*3+f
        if(!at.has(i)){at.set(i,at.size);rows.push(i)}
        index.push(at.get(i))
      }
      first+=3
    }
    const order=Uint32Array.from(index),[remap,used]=E.reorderMesh(order,true,true),b=Buffer.alloc(used*16)
    rows.forEach((row,j)=>{
      const q=remap[j]*16,i=Math.floor(row/3),f=row%3,p=o.place.subarray(3*i,3*i+3)
      const uv=rock?[[p[2]-centre[2],p[1]-centre[1]],[p[0]-centre[0],p[2]-centre[2]],[p[0]-centre[0],p[1]-centre[1]]][f]:o.uv.subarray(2*i,2*i+2)
      for(let k=0;k<3;k++){const v=o.place[3*i+k]-centre[k];b.writeInt16BE(s16(v/unit),q+2*k);low[k]=Math.min(low[k],v+centre[k]);high[k]=Math.max(high[k],v+centre[k])}
      for(let k=0;k<3;k++)b[q+8+k]=paint(o.light[3*i+k],LIGHT)
      b[q+11]=255
      const step=rock?1/ROCK:4096
      b.writeInt16BE(s16(uv[0]*step),q+12);b.writeInt16BE(s16(uv[1]*step),q+14)
    })
    parts.push({origin:centre,unit,low,high,vertices:b,index:order,material:MATERIAL[level>>1][kind],value:rock?[LIGHT,ROCK]:[LIGHT*atlas[kind],1/4096]})
  }
  return parts
}
// For the Vita, which draws a fifth of what the PS3 does. Of leaves some go, whole sprays at a time, and the others grow into
// their place; stones get fewer triangles. MOST: triangles of a piece, for each level.
const MOST={scrub:[7000,0,0],sprays:[17000,5000,0],solid:[9000,3000,1100],sheet:[2500,900,300],cards:[9000,4500,1800],grass:[5200]}
const chance=n=>{const x=Math.sin(n*127.1+31.7)*43758.5453;return x-Math.floor(x)}
function fewer(o,kind,level){
  const most=MOST[kind][level],count=o.index.length/3
  if(count<=most)return o
  if(!most)return null
  if(kind==='solid'||kind==='sheet'){
    const [index]=S.simplifyWithAttributes(o.index,o.place,3,o.light,3,[.3,.3,.3],null,most*3,1,['Prune'])
    return {...o,index}
  }
  const n=o.place.length/3,up=Int32Array.from({length:n},(_,i)=>i),top=i=>{while(up[i]!==i)i=up[i]=up[up[i]];return i}
  for(let i=0;i<o.index.length;i+=3){const a=top(o.index[i]);up[top(o.index[i+1])]=a;up[top(o.index[i+2])]=a}
  const share=most/count,grow=Math.min(1.9,share**-.42),mid=new Float64Array(n*4)
  for(let i=0;i<n;i++){const t=top(i)*4;for(let k=0;k<3;k++)mid[t+k]+=o.place[3*i+k];mid[t+3]++}
  const place=Float32Array.from(o.place)
  for(let i=0;i<n;i++){const t=top(i)*4;for(let k=0;k<3;k++){const m=mid[t+k]/mid[t+3];place[3*i+k]=m+(place[3*i+k]-m)*grow}}
  const index=[]
  for(let i=0;i<o.index.length;i+=3)if(chance(top(o.index[i]))<share)index.push(o.index[i],o.index[i+1],o.index[i+2])
  return {...o,place,index:Uint32Array.from(index)}
}
function sparser(rows,most){
  const n=rows.length/12
  if(!VITA||n*2<=most)return rows
  const share=most/2/n,grow=Math.min(1.8,share**-.45),keep=[]
  for(let i=0;i<n;i++)if(chance(rows[12*i+6]*977+i)<share){const r=Array.from(rows.subarray(12*i,12*i+12));r[3]*=grow;r[4]*=1+(grow-1)*.25;keep.push(...r)}
  return new Float32Array(keep)
}
function cards(rows,centre,material,start){
  const groups=new Map(),list=rows.length/12
  for(let i=0;i<list;i++){
    const x=rows[12*i]-centre[0],z=rows[12*i+2]-centre[2]
    const near=Math.abs(x)<60,key=(near?0:12)+Math.min(2,Math.max(0,Math.floor((z+45)/30)))*2+(x>0?1:0)
    if(!groups.has(key))groups.set(key,[])
    groups.get(key).push(i)
  }
  const parts=[]
  for(const [key,ids] of groups)for(let first=0;first<ids.length;first+=16000){
    const some=ids.slice(first,first+16000),unit=key<12?1/256:1/64,b=Buffer.alloc(some.length*96),index=[],low=[1e9,1e9,1e9],high=[-1e9,-1e9,-1e9]
    some.forEach((i,j)=>{
      const [x,y,z,w,h,code,seed,cover,r,g,bl]=rows.subarray(12*i,12*i+12),alpine=code>15.5
      const style=code>=16?2:code>=8?1:0,look=code>=4&&code<8?12+code-4:style*4+code%4,cell=[look%4,look>>2]
      const fract=v=>v-Math.floor(v)
      const tilt=alpine?.356+.507*(fract(seed*35.456)-.25):0,flip=fract(seed*43.225)<.5
      const reach=code>=32?356:alpine||code<4||code>=8?97:code===6&&h>2.6?1550:830
      for(let c=0;c<4;c++){
        const u=c&1,v=c>>1,o=(4*j+c)*24
        ;[x-centre[0],y-centre[1],z-centre[2]].forEach((p,k)=>b.writeInt16BE(s16(p/unit),o+2*k))
        b.writeInt16BE(reach,o+6)
        const skew=(fract(seed*35.456)-.5)*.26*(v-.28)*w
        ;[(u-.5)*w+skew,v*h*(1-.271*tilt),tilt*h*v,Math.sin(seed-.5)].forEach((p,k)=>b.writeInt16BE(s16(p*1024),o+8+2*k))
        ;[r,g,bl].forEach((q,k)=>{b[o+16+k]=paint(q,LIGHT)})
        b[o+19]=clampByte(255*v)
        const s=(cell[0]+.016+.968*(flip?1-u:u))/4,t=(cell[1]+.01+.96*v)/4
        b.writeInt16BE(s16(s*4096),o+20);b.writeInt16BE(s16(t*4096),o+22)
      }
      ;[[x-w,x+w+h],[y,y+h],[z-w,z+w+h]].forEach(([p,q],k)=>{low[k]=Math.min(low[k],p);high[k]=Math.max(high[k],q)})
      index.push(4*j,4*j+1,4*j+2,4*j+1,4*j+3,4*j+2)
    })
    parts.push({origin:centre,unit,low,high,vertices:b,index,material,value:[LIGHT*atlas.cards,1/4096,1/1024]})
  }
  return parts
}
const sum=[0,0,0,0],size=[0,0,0,0]
let pieces=0
for(let id=+from;id<+to;id++)for(const half of [0,1]){
  const name=`${baked}/stuff/${String(id).padStart(3,'0')}${'ab'[half]}`
  if(!fs.existsSync(name+'.json')){console.log('no',name);continue}
  const list=JSON.parse(fs.readFileSync(name+'.json')),bytes=fs.readFileSync(name+'.bin'),a=route((id+.5)*TILE),mid=route((id+.25+half*.5)*TILE)
  // Places are the tile's, as for the ground.
  const base=[Math.round(a.x),Math.round(a.h),0],centre=[Math.round(mid.x)-base[0],Math.round(mid.h)-base[1],-45-90*half]
  let at=0
  const take=(n,T=Float32Array)=>{const v=new T(bytes.buffer.slice(bytes.byteOffset+at,bytes.byteOffset+at+n*4));at+=n*4;return v}
  const local=p=>{for(let i=0;i<p.length;i+=3){p[i]-=base[0];p[i+1]-=base[1]}return p}
  const parts=[[],[],[]]
  let all
  for(const l of list){
    if(l.kind==='cards'){all=take(l.rows);for(let i=0;i<all.length;i+=12){all[i]-=base[0];all[i+1]-=base[1]}continue}
    const o={place:local(take(l.place)),light:take(l.light),uv:take(l.uv),index:take(l.index,Uint32Array)}
    if(!VITA){parts[l.level].push(...split(o,centre,l.kind,l.level));continue}
    // Its levels are one coarser, where there is a coarser one.
    const last=!list.some(q=>q.kind===l.kind&&q.level===l.level+1)
    for(const k of [0,1,2])if(l.level===k+1||last&&k>=l.level){const f=fewer(o,l.kind,k);if(f)parts[k].push(...split(f,centre,l.kind,k))}
  }
  const pick=f=>{const keep=[];for(let i=0;i<all.length;i+=12)if(f(all.subarray(i,i+12)))keep.push(...all.subarray(i,i+12));return new Float32Array(keep)}
  for(const [k,least] of [0,.45,1.7].entries())parts[k].push(...cards(sparser(pick(r=>r[11]>0&&Math.max(r[3],r[4])>=least&&(r[5]===6||r[11]===2||r[5]>=4)),MOST.cards[k]),centre,MATERIAL[k>>1].shrub))
  const p=id*2+half
  for(const k of [0,1,2])if(wanted(p,k)&&parts[k].length){size[k]+=stuff.area(p+360*k,parts[k],[]);sum[k]+=parts[k].reduce((n,p)=>n+p.index.length/3,0)}
  const blades=cards(sparser(pick(r=>r[11]===0),MOST.grass[0]),centre,tuft)
  if(wanted(p,0)&&blades.length){size[3]+=grass.area(p,blades,[]);sum[3]+=blades.reduce((n,p)=>n+p.index.length/3,0)}
  pieces++
}
stuff.close();grass.close()
console.log(`${pieces} pieces; of each, by level and the grass: triangles ${sum.map(v=>Math.round(v/pieces))}, KiB ${size.map(v=>Math.round(v/pieces/1024))}`)
