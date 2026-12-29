// The car as meshes with what their surfaces are in the vertices: colour, roughness, metal, coat.
import * as T from 'three/webgpu'
import {vec4,vec3,float,diffuseColor,roughness,metalness,clearcoat} from 'three/tsl'
import {prober} from './probe.js'
import {dialFaces,counters} from '@game/instruments.js'
import {mod} from '@game/math.js'
// What moves by itself, by the group it hangs in.
export async function vehicle(lab,baker,state={}){
  if(state.visitor)return visitor(lab,baker,state.visitor)
  const {world}=lab,{camera,LAYER,stand}=baker,probe=prober(world,camera,LAYER),{car,body,wheels,dash,occupant}=world.auto
  await stand(305)
  car.visible=true
  world.auto.update({s:305,offset:1.63,wheel:0,travel:0,time:0,color:0,open:false,brake:0,lamps:0,cockpit:!!state.cockpit,...state},lab.frameOf(305))
  for(const w of wheels)w.pivot.rotation.x=0
  world.scene.updateMatrixWorld(true)
  const nodes=[[body,'body']]
  wheels.forEach((w,i)=>nodes.push([w.pivot,'wheel'+i],[w.steering,'upright'+i]))
  const steering=body.getObjectByName('steering');if(steering)nodes.push([steering,'steering'])
  const lever=body.getObjectByName('Gear lever');if(lever)nodes.push([lever,'lever'])
  // The gauges' hands turn about their own places, the wheel about its column.
  let faces
  if(state.cockpit){
    nodes.push([dash.wheel,'rim'])
    dash.wheel.rotation.z=0
    const hands=[]
    dash.group.traverse(o=>{if(o.geometry?.type==='ExtrudeGeometry'&&o.material.type==='MeshBasicMaterial')hands.push(o)})
    hands.forEach((o,i)=>{o.rotation.z=0;nodes.push([o,'hand'+i])})
    if(hands.length!==7)throw Error('the gauges have '+hands.length+' hands')
    world.scene.updateMatrixWorld(true)
    // The drums of the odometer stay where they are.
    faces=dialFaces().image
    const c=faces.getContext('2d'),[total,trip]=counters(0)
    for(const [n,value,y] of [[5,total,-74],[4,trip,74]])for(let i=0;i<n;i++){
      const digit=Math.floor(value/10**(n-1-i))%10+(n===4&&i===3?10:0)
      c.drawImage(faces,2608+96*(digit%5)-15,56+112*Math.floor(digit/5)-17,30,34,3*512+256-n*15+i*30,256+y-17,30,34)
    }
  }
  const {out,pictures}=await dissect(lab,baker,probe,car,body,nodes,state,dash,faces)
  const place=n=>{const m=body.matrixWorld.clone().invert().multiply(n.matrixWorld);return m.toArray()}
  car.visible=false
  return {pictures,parts:out,nodes:Object.fromEntries(nodes.map(([n,k])=>[k,place(n)]))}
}

// Every mesh under `root` that shows, in the space of the node it hangs in or else of `body`.
async function dissect(lab,baker,probe,root,body,nodes,state={},dash,faces){
  const {world}=lab,car=root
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
  car.traverse(o=>{if(o.isMesh)all.push(o)})
  for(const o of all){
    let hidden=false,node=null
    for(let p=o;p&&p!==car.parent;p=p.parent){if(!p.visible)hidden=true;if(!node&&names.has(p))node=p}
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
    // What shows the road behind: the one over the dash and the one on the door.
    if(state.cockpit&&(o===dash?.left||o===dash.mirror))info.mirror=o===dash.left?1:0
    if(faces&&index.length===1200&&o.material.type==='MeshBasicNodeMaterial'){info.picture='dials';info.flip=true;info.shift=[1,1,0,0]}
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
  if(faces)pictures.dials=faces.toDataURL('image/png')
  for(const {info} of out)if(info.picture&&!pictures[info.picture]){
    const map=all.map(o=>o.material.map).find(t=>t?.uuid===info.picture),image=map.image,c=document.createElement('canvas')
    c.width=image.width;c.height=image.height
    try{c.getContext('2d').drawImage(image,0,0);pictures[info.picture]=c.toDataURL('image/png')}catch(e){console.log('no picture',info.path,e.message)}
  }
  return {out,pictures}
}
// Those one meets on the road: the other car, and the sheep with their legs apart.
async function visitor(lab,baker,kind){
  const {world}=lab,{camera,LAYER,stand}=baker,probe=prober(world,camera,LAYER)
  await stand(305)
  const {create}=await(kind==='other'?import('@game/encounters/traveller.js'):import('@game/encounters/flock.js')),actor=await create(world),{group}=actor,nodes=[[group,'body']]
  world.scene.add(group)
  const at=305+20,v={s:305,offset:1.63,time:0,origin:world.light.origin.value}
  if(kind==='other'){
    actor.pose({s:at,offset:-1.63,age:0,speed:0,reply:null,beam:0,wave:0},v);actor.rest()
    let n=0
    group.traverse(o=>{if(o!==group&&o.children.length===1&&o.children[0].isMesh&&o.parent===group&&o.position.y>.2&&o.position.y<.5&&Math.abs(o.position.x)>.5)nodes.push([o,'wheel'+n++])})
    if(n!==4)throw Error('the other car has '+n+' wheels')
  }else{
    actor.pose({sheep:[[5.24,1,.37],[6.53,.85,0],[7.37,.95,.19]].map(([x,size,phase])=>({start:x,x,s:at,size,phase,travel:0,look:0,rest:1}))},v)
    group.children.forEach((ewe,i)=>{
      const [torso,contact,...legs]=ewe.children
      contact.visible=false
      nodes.push([torso,`torso${i}`],[torso.children.find(o=>o.name==='Ewe head'),`head${i}`])
      // All sheep have the same legs: twelve pieces, four times three.
      legs.forEach((o,k)=>{if(i)o.visible=false;else nodes.push([o,`leg${k}`])})
    })
  }
  world.scene.updateMatrixWorld(true)
  const {out,pictures}=await dissect(lab,baker,probe,group,group,nodes)
  const place=n=>group.matrixWorld.clone().invert().multiply(n.matrixWorld).toArray()
  const result={pictures,parts:out,nodes:Object.fromEntries(nodes.map(([n,k])=>[k,place(n)]))}
  group.removeFromParent()
  return result
}
