// What moves, as meshes with what their surfaces are in the vertices: colour, roughness, metal, coat.
import * as T from 'three/webgpu'
import {vec4,float,diffuseColor,roughness,metalness,clearcoat} from 'three/tsl'
import {prober} from './probe.js'

export function bodies(world,{camera,LAYER}){
  /**
   * One of them as world.js puts it on the scene: `root`, `body` whose space the parts are in, `nodes`, the objects that move by
   * themselves with a name for each, `mirrors` and `pictures`, meshes that show one of those, and `done` to put it away.
   */
  async function body(name){
    const b=await world.body(name)
    b.root.visible=true
    world.scene.updateMatrixWorld(true)
    const {out,pictures}=await dissect(world,prober(world,camera,LAYER),b),back=b.body.matrixWorld.clone().invert()
    const nodes=Object.fromEntries(b.nodes.map(([n,k])=>[k,back.clone().multiply(n.matrixWorld).toArray()]))
    b.done?.()
    return {parts:out,pictures,nodes}
  }
  return {body}
}

// Every mesh under `root` that shows, in the space of the node it hangs in or else of `body`.
async function dissect(world,probe,{root,body,nodes,mirrors,pictures:drawn}){
  const names=new Map(nodes),out=[],jobs=[]
  const seen=new Map()
  function output(material,which){
    const key=material.uuid+which
    if(seen.has(key))return seen.get(key)
    let m=probe.probed(material,which)
    const lit=material.isMeshStandardMaterial||material.isMeshStandardNodeMaterial||material.isMeshPhysicalNodeMaterial
    m.outputNode=which==='color'?vec4(diffuseColor.rgb,1):lit?vec4(roughness,metalness,material.clearcoat>0?float(material.clearcoat):float(0),1):vec4(1,0,0,1)
    m.emissiveNode=m.normalNode=null;m.map=material.map;m.roughnessMap=material.roughnessMap;m.metalnessMap=material.metalnessMap
    seen.set(key,m)
    return m
  }
  const all=[]
  root.traverse(o=>{if(o.isMesh)all.push(o)})
  for(const o of all){
    let hidden=false,node=null
    for(let p=o;p&&p!==root.parent;p=p.parent){if(!p.visible)hidden=true;if(!node&&names.has(p))node=p}
    if(hidden)continue
    const g=o.geometry,count=g.attributes.position.count,attributes={}
    for(const [k,a] of Object.entries(g.attributes)){
      const d=new Float32Array(count*a.itemSize)
      for(let i=0;i<count;i++)for(let j=0;j<a.itemSize;j++)d[i*a.itemSize+j]=a.getComponent(i,j)
      attributes[k]=new T.BufferAttribute(d,a.itemSize)
    }
    // Skinned ones stay as they are: their own bend is in the material.
    const skinned=Object.keys(g.attributes).some(k=>k.startsWith('_'))
    if(!attributes.uv)attributes.uv=new T.BufferAttribute(new Float32Array(count*2),2)
    const quads=probe.quads(attributes,count,i=>({uv:[attributes.uv.getX(i)-.002,attributes.uv.getY(i)-.002,.004,.004]}),false)
    const info={path:o.name||o.parent?.name||'',node:names.get(node)||'body',material:o.material.name||'',type:o.material.type,transparent:!!o.material.transparent,opacity:o.material.opacity,test:o.material.alphaTest,
      map:!!o.material.map,side:o.material.side,count,skinned,hex:o.material.color?.getHexString?.()||''}
    const matrix=(node||body).matrixWorld.clone().invert().multiply(o.matrixWorld)
    const at=attributes.position.clone().applyMatrix4(matrix),normal=attributes.normal.clone().applyNormalMatrix(new T.Matrix3().getNormalMatrix(matrix))
    if(matrix.determinant()<0)info.mirrored=true
    const index=g.index?Uint32Array.from(g.index.array):Uint32Array.from({length:count},(_,i)=>i)
    if(mirrors?.has(o))info.mirror=mirrors.get(o)
    if(drawn?.has(o)){info.picture=drawn.get(o).name;info.flip=true;info.shift=[1,1,0,0]}
    const rec={info,at:at.array,normal:normal.array,uv:attributes.uv.array,index}
    out.push(rec)
    if(!o.material.isNodeMaterial){
      // Nothing in it changes over a surface but its picture, which goes with it.
      const m=o.material,c=m.color,lit=m.isMeshStandardMaterial
      rec.color=new Float32Array(count*3);rec.finish=new Float32Array(count*3)
      for(let i=0;i<count;i++){rec.color.set([c.r,c.g,c.b],3*i);rec.finish.set([lit?m.roughness:1,lit?m.metalness:0,0],3*i)}
      if(m.map){info.picture=m.map.uuid;info.flip=m.map.flipY;const [a,b]=m.map.repeat.toArray(),[x,y]=m.map.offset.toArray();info.shift=[a,b,x,y]}
      continue
    }
    for(const which of ['color','finish']){
      const mesh=new T.Mesh(quads.g,output(o.material,which))
      o.parent.add(mesh)      // some materials ask what they hang on
      mesh.matrixAutoUpdate=false;mesh.matrix.copy(o.matrix);mesh.matrixWorld.copy(o.matrixWorld)
      const world_=o.matrixWorld.clone()
      jobs.push({mesh,vertices:count,copies:1,start:quads.start,dispose(){},rec,which,world:world_})
    }
  }
  // One after another: the two of a mesh have the same places in the picture.
  for(const j of jobs){
    world.scene.add(j.mesh);j.mesh.matrix.copy(j.world);j.mesh.matrixWorldNeedsUpdate=true
    try{await probe.run([j]);j.rec[j.which]=j.light}catch(e){console.log('no',j.rec.info.path,e.message);j.rec[j.which]=new Float32Array(j.vertices*3)}
  }
  const pictures={}
  for(const {name,image} of drawn?.values()??[])pictures[name]=image.toDataURL('image/png')
  for(const {info} of out)if(info.picture&&!pictures[info.picture]){
    const map=all.map(o=>o.material.map).find(t=>t?.uuid===info.picture),image=map.image,c=document.createElement('canvas')
    c.width=image.width;c.height=image.height
    try{c.getContext('2d').drawImage(image,0,0);pictures[info.picture]=c.toDataURL('image/png')}catch(e){console.log('no picture',info.path,e.message)}
  }
  return {out,pictures}
}
