// What there is in this world and where, for the bake of ../../world, in the browser beside the game: which of its objects are
// the way, the water, what stands about and what moves. Nothing is drawn here, and no console is in here.
import * as T from 'three/webgpu'
import {vec3} from 'three/tsl'
import {realtime} from '@game/realtime.js'
import {LANE,TILE,route,frame} from '@game/route.js'
import {mountainGrid,ridgeLines,sightlines,U,V,COUNT,BLOCK} from '@game/mountain-grid.js'
import {dialFaces,counters} from '@game/instruments.js'

export async function world(canvas,w,h){
  const lab=await realtime(canvas,w,h,undefined,'high'),{world:g}=lab,{scene,renderer,light,auto,corridor}=g
  const still=s=>({s,speed:0,travel:s,time:0,offset:LANE,color:0,open:false,wheel:0,brake:0,lamps:0,cockpit:false})
  async function stand(s){
    await lab.stream(s)
    auto.car.visible=false
    light.detail=light.work=0
    g.update(still(s),0,undefined,'start')
    auto.car.visible=false
    g.reflect();g.reflect()
  }

  // Shapes by the names the game gives them; one that is new has the rules of a plain thing.
  const things=new Map()
  function thing(shape){
    if(!things.has(shape.name)){
      const is=(...names)=>names.some(n=>shape.name.startsWith(n)),t={name:shape.name,geometry:shape.geometry,proxy:shape.proxy,material:shape.material,tint:shape.tint}
      // Cards stand for the bushes that are farther.
      if(shape.name==='scrub')Object.assign(t,{leaves:'scrub',form:(level,px,off)=>level||px<12||off>22?-1:0})
      else if(is('pine'))Object.assign(t,{leaves:'sprays',whole:true,form:(level,px,off)=>level===0&&off<26?0:level<2?1:-1})
      else if(is('fla','flo'))t.form=level=>level?-1:0
      else if(is('stone'))t.stone=true
      if(shape.material.alphaTest>0)t.leaves??='sprays'
      things.set(shape.name,t)
    }
    return things.get(shape.name)
  }
  const shapeOf=name=>()=>thing(g.props.active.find(p=>p.shape.name.startsWith(name)).shape)

  // The ranges: the valley, and the cirque of limestone.
  const grids=[g.assets.massif,g.assets.needles].map((heights,i)=>({...mountainGrid(heights,!!i),splits:i?null:ridgeLines(heights),heights})),cover=sightlines(g.assets.sight,grids[0].clusters)
  const ranges=grids.map((q,kind)=>({
    mesh:g.peaks.parts[kind],xyz:q.xyz,columns:U,rows:V,clusters:q.clusters,box:id=>[...q.boxes.subarray(id*8,id*8+8)],
    seen:(id,s,row,d)=>d<=14820&&(kind?s>=3950&&s<=27100:cover.mask[row*q.clusters+id]!==0xffffffff),
    triangles(id){
      const join=kind?0:q.heights[id*BLOCK+3],idx=[]
      const post=(x,y)=>{
        if(y===0&&join&1||y===V&&join&2)x-=x&1
        if(x===0&&join&4||x===U&&join&8)y-=y&1
        return x+y*(U+1)
      }
      for(let y=0;y<V;y++)for(let x=0;x<U;x++){
        const a=post(x,y),b=post(x+1,y),c=post(x,y+1),d=post(x+1,y+1)
        idx.push(...(!kind&&q.splits[id*V+y]>>>x&1?[a,b,d,c,a,d]:[a,b,c,c,b,d]))
      }
      return idx
    },
  }))
  if(COUNT!==(U+1)*(V+1))throw Error('the mountains have another grid')

  // What is built where one stands: neither the ground nor what the lists above have.
  function built(){
    const list=[],skip=new Set([auto.car,g.reflection.group,...[...corridor.values()].map(t=>t.group),...g.peaks.parts])
    for(const top of scene.children){
      if(!top.visible||skip.has(top)||!top.layers.isEnabled(0))continue
      top.traverse(o=>{
        if(!o.isMesh||!o.visible||o.renderOrder>=9||o.material.blending===T.CustomBlending||o.geometry.attributes.site||o.geometry.isInstancedBufferGeometry)return
        for(let p=o;p;p=p.parent)if(!p.visible||p!==o&&p.isMesh)return
        if(g.props.active.some(b=>b.levels.some(l=>l.mesh===o)))return
        const a=o.geometry.attributes
        list.push({mesh:o,name:a.details?'wall':a.veil||a.pasture?'ground':a.chute?'pool':'part'})
      })
    }
    return list
  }

  // The car, open to look at from everywhere or from its seat, and those one meets.
  async function car(cockpit){
    await stand(305)
    const {car,body,wheels,dash}=auto,nodes=[[body,'body']],mirrors=new Map(),pictures=new Map(),named=name=>body.getObjectByName(name)
    car.visible=true
    auto.update({...still(305),travel:0,cockpit},frame(305))
    for(const w of wheels)w.pivot.rotation.x=0
    wheels.forEach((w,i)=>nodes.push([w.pivot,'wheel'+i],[w.steering,'upright'+i]))
    for(const [name,as] of [['steering','steering'],['Gear lever','lever']])if(named(name))nodes.push([named(name),as])
    if(cockpit){
      // The gauges' hands turn about their own places, the wheel about its column.
      dash.wheel.rotation.z=0
      nodes.push([dash.wheel,'rim'])
      const hands=[]
      dash.group.traverse(o=>{if(o.geometry?.type==='ExtrudeGeometry'&&o.material.type==='MeshBasicMaterial')hands.push(o)})
      hands.forEach((o,i)=>{o.rotation.z=0;nodes.push([o,'hand'+i])})
      if(hands.length!==7)throw Error('the gauges have '+hands.length+' hands')
      // The drums of the odometer stay where they are.
      const image=dialFaces().image,c=image.getContext('2d'),[total,trip]=counters(0)
      for(const [n,value,y] of [[5,total,-74],[4,trip,74]])for(let i=0;i<n;i++){
        const digit=Math.floor(value/10**(n-1-i))%10+(n===4&&i===3?10:0)
        c.drawImage(image,2608+96*(digit%5)-15,56+112*Math.floor(digit/5)-17,30,34,3*512+256-n*15+i*30,256+y-17,30,34)
      }
      car.traverse(o=>{if(o.isMesh&&o.material.type==='MeshBasicNodeMaterial'&&(o.geometry.index?.count??o.geometry.attributes.position.count)===1200)pictures.set(o,{name:'dials',image})})
      // The one over the dash, and the one on the door.
      mirrors.set(dash.mirror,0).set(dash.left,1)
    }
    return {root:car,body,nodes,mirrors,pictures,done(){car.visible=false}}
  }
  async function visitor(kind){
    await stand(305)
    const {create}=await(kind==='other'?import('@game/encounters/traveller.js'):import('@game/encounters/flock.js')),actor=await create(g),{group}=actor,nodes=[[group,'body']]
    scene.add(group)
    const at=305+20,v={s:305,offset:LANE,time:0,origin:light.origin.value}
    if(kind==='other'){
      actor.pose({s:at,offset:-LANE,age:0,speed:0,reply:null,beam:0,wave:0},v);actor.rest()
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
    return {root:group,body:group,nodes,done(){group.removeFromParent()}}
  }

  const float=x=>T.DataUtils.fromHalfFloat(x)
  return {
    scene,renderer,stand,ranges,built,
    /** An eye there, and the middle of one's lane and of the way. */
    eye:s=>{const r=frame(s);return [r.x+LANE,r.h+1.45]},
    lane:s=>{const r=route(s);return [r.x+LANE,r.h]},
    middle:s=>route(s).x,
    origin:()=>light.origin.value,
    /** After so many metres the pictures of the ground begin again. */
    around:2880,
    tile(id){
      const t=corridor.get(id)
      return {road:t.road,ground:t.ground,z:t.group.position.z,things:t.items.map(({bucket,values})=>({thing:thing(bucket.shape),values})),plants:[t.grass,t.shrubs,t.conifers]}
    },
    card:scene.children.find(o=>o.isMesh&&o.geometry.attributes.species&&o.geometry.attributes.place).material,
    /** One of each picture of the plants: width, height, what it is, seed and cover, and leaves with the numbers their material asks for. */
    looks:{at:400,cards:[0,1,2,3,8,9,10,11,24,25,26,27,4,5,6,7].map(code=>[1,1,code,.5,.5]),leaves:{
      scrub:{at:400,find:shapeOf('scrub'),set(a,i){a.habit?.setXYZ(i,.6,0,.6)}},
      sprays:{at:95.5*TILE,find:shapeOf('pine'),set(a,i){a.canopy?.setXYZ(i,.7,.6,i===1?0:i===0?2:1)}},
    }},
    water:()=>g.reflection.group.children.filter(m=>m.userData.id<=1&&!m.userData.lap).map(mesh=>({mesh,id:mesh.userData.id})),
    /** How much of what the water mirrors is in its light: facts.js puts it into the game's program. */
    get mirrors(){return window.waterMirrors},
    get cube(){return g.cube.texture},
    sunlight:at=>light.foliage(at,vec3(0,1,0)),
    dome:()=>scene.children.find(o=>o.isMesh&&o.renderOrder===3&&o.material.blending===T.CustomBlending),
    /** Metres to it, or a little less. */
    domeAt:37000,
    body:name=>name==='car'||name==='cabin'?car(name==='cabin'):visitor(name),
    /** Half a second of the game's own pictures, for its meter and its haze: the last is what one sees. */
    async picture(s,view){
      const n=16,speed=18,dt=1/24,cockpit=view===1
      let url
      await lab.stream(s-speed*(n-1)*dt)
      for(let i=0;i<n;i++){
        const at=s+speed*(1+i-n)*dt,p=lab.render({...still(at),speed,time:at/18,cockpit},cockpit?{cockpit}:{},dt,!i,!i,1)
        if(i===n-1)url=canvas.toDataURL('image/png')
        await p
      }
      return url
    },
    /** What the game's own exposure meter reads there, for the views that light.ts tells apart. */
    async meter(s,view){
      const cockpit=view===1,v={s,speed:18,travel:s,time:s/18,offset:LANE,open:false,color:0,wheel:0,brake:0,cockpit},device=renderer.backend.device
      await lab.stream(s)
      for(let i=0;i<2;i++)await lab.render(v,cockpit?{cockpit}:{},1/24,true,true,1)
      const b=device.createBuffer({size:256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ}),e=device.createCommandEncoder()
      e.copyTextureToBuffer({texture:renderer.backend.get(lab.temporal.stock.meter.light).texture},{buffer:b,bytesPerRow:256},[1,1])
      device.queue.submit([e.finish()]);await b.mapAsync(1)
      const h=new Uint16Array(b.getMappedRange().slice(0,8));b.destroy()
      return [float(h[0]),float(h[3])].map(x=>+x.toFixed(4))
    },
  }
}
