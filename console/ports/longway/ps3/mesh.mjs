// Meshes of areas.pak with a picture on them, as simple as an error allows.
import {createRequire} from 'node:module'
import path from 'node:path'
const require=createRequire(path.resolve(process.env.LONGWAY)+'/package.json')
const {MeshoptSimplifier:S,MeshoptEncoder:E}=require('meshoptimizer')
await Promise.all([S.ready,E.ready])
export const LIT=[12,[[0,0,4,'s16'],[8,8,2,'s16n']]]
// at: places; uv: in the picture, which is `wide` metres; fine: steps in a metre; error: metres.
// The border stays, so that neighbours of any level meet; or, `lock: false`, it gives way too and a skirt of `skirt` metres
// hangs down behind it, so that one does not see through where they do not.
function hang(at,uv,index,depth){
  const once=new Map(),key=(a,b)=>a*2**21+b
  for(let t=0;t<index.length;t+=3)for(let k=0;k<3;k++){
    const a=index[t+k],b=index[t+(k+1)%3]
    if(!once.delete(key(b,a)))once.set(key(a,b),[a,b,t])
  }
  const down=new Map(),n=at.length/3
  for(const [a,b,t] of once.values()){
    const [p,q,r]=[0,1,2].map(k=>at.subarray(index[t+k]*3,index[t+k]*3+3)),u=[0,1,2].map(c=>q[c]-p[c]),v=[0,1,2].map(c=>r[c]-p[c])
    const w=[u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]],l=Math.hypot(...w)||1
    for(const i of [a,b]){const d=down.get(i)??down.set(i,[n+down.size,0,0,0]).get(i);for(let c=0;c<3;c++)d[c+1]-=w[c]/l}
  }
  const places=new Float32Array(at.length+down.size*3),pictures=new Float32Array(uv.length+down.size*2),more=[]
  places.set(at);pictures.set(uv)
  for(const [i,[j,...w]] of down){
    const l=Math.hypot(...w)||1
    for(let c=0;c<3;c++)places[3*j+c]=at[3*i+c]+depth*.7*(w[c]/l-(c===1?1:0))
    pictures.set(uv.subarray(2*i,2*i+2),2*j)
  }
  for(const [a,b] of once.values()){const c=down.get(a)[0],d=down.get(b)[0];more.push(b,a,c,b,c,d)}
  const all=new Uint32Array(index.length+more.length)
  all.set(index);all.set(more,index.length)
  return [places,pictures,all]
}
export function shape(at,uv,index,{fine,error,wide,origin=[0,0,0],lock=true,skirt=0}){
  const n=at.length/3,where=new Float32Array(2*n)
  for(let i=0;i<n;i++){where[2*i]=uv[2*i]*wide[0];where[2*i+1]=uv[2*i+1]*wide[1]}
  // The simplifier measures places in the size of the whole and what goes with them as it is.
  const size=S.getScale(at,3),w=.25/size
  let [less]=S.simplifyWithAttributes(index,at,3,where,2,[w,w],null,0,error,[...(lock?['LockBorder']:[]),'ErrorAbsolute'])
  if(skirt)[at,uv,less]=hang(at,uv,less,skirt)
  const [remap,used]=E.reorderMesh(less,true,true)
  const vertices=Buffer.alloc(used*12),low=[1e9,1e9,1e9],high=[-1e9,-1e9,-1e9]
  for(let i=0;i<at.length/3;i++){
    const j=remap[i]
    if(j===undefined||j===0xffffffff)continue
    for(let c=0;c<3;c++){
      const v=Math.round((at[3*i+c]-origin[c])*fine)
      vertices.writeInt16BE(v,j*12+c*2)
      low[c]=Math.min(low[c],origin[c]+v/fine);high[c]=Math.max(high[c],origin[c]+v/fine)
    }
    for(let c=0;c<2;c++)vertices.writeInt16BE(Math.round(Math.max(-1,Math.min(1,uv[2*i+c]))*32767),j*12+8+c*2)
  }
  return {origin,unit:1/fine,low,high,vertices,index:less}
}
