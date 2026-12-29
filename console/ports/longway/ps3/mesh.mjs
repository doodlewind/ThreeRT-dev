// Meshes of areas.pak with a picture on them, as simple as an error allows.
import {createRequire} from 'node:module'
import path from 'node:path'
const require=createRequire(path.resolve(process.env.LONGWAY)+'/package.json')
const {MeshoptSimplifier:S,MeshoptEncoder:E}=require('meshoptimizer')
await Promise.all([S.ready,E.ready])
export const LIT=[12,[[0,0,4,'s16'],[8,8,2,'s16n']]]
// at: places; uv: in the picture, which is `wide` metres; fine: steps in a metre; error: metres.
// The border stays, so that neighbours of any level meet.
export function shape(at,uv,index,{fine,error,wide,origin=[0,0,0],lock=true}){
  const n=at.length/3,where=new Float32Array(2*n)
  for(let i=0;i<n;i++){where[2*i]=uv[2*i]*wide[0];where[2*i+1]=uv[2*i+1]*wide[1]}
  // The simplifier measures places in the size of the whole and what goes with them as it is.
  const size=S.getScale(at,3),w=.25/size
  const [less]=S.simplifyWithAttributes(index,at,3,where,2,[w,w],null,0,error,[...(lock?['LockBorder']:[]),'ErrorAbsolute'])
  const [remap,used]=E.reorderMesh(less,true,true)
  const vertices=Buffer.alloc(used*12),low=[1e9,1e9,1e9],high=[-1e9,-1e9,-1e9]
  for(let i=0;i<n;i++){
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
