// What stands on a piece of ground, as meshes with their light in the vertices, and the plants that are cards.
import * as T from 'three/webgpu'
import {attribute,vec2,vec4} from 'three/tsl'
import {MeshoptSimplifier as S} from 'three/addons/libs/meshopt_simplifier.module.js'
import {LANE,TILE,route} from '@game/route.js'
import {prober} from './probe.js'

// Radians of a pixel, and the smallest that is worth a triangle, in pixels.
const PIXEL=.0008,SMALL=6
export const NEAREST=[3,60,360]       // metres from the eye that each level of the pieces is for
export function props(lab,baker){
  const {world}=lab,{camera,LAYER,stand}=baker,probe=prober(world,camera,LAYER)
  const shapes=new Map()
  // A shape with fewer and fewer triangles, each with only the vertices it uses.
  function shape(token,s){
    if(shapes.has(token))return shapes.get(token)
    const g=s.geometry,full=g.index?Uint32Array.from(g.index.array):Uint32Array.from({length:g.attributes.position.count},(_,i)=>i)
    const p=Float32Array.from(g.attributes.position.array),list=[]
    const stone=token.startsWith('stone')
    const add=index=>{
      const at=new Map(),from=[]
      const idx=Array.from(index,i=>{if(!at.has(i)){at.set(i,from.length);from.push(i)}return at.get(i)})
      const attributes={}
      for(const [name,a] of Object.entries(g.attributes)){
        const d=new Float32Array(from.length*a.itemSize)
        from.forEach((i,j)=>{for(let k=0;k<a.itemSize;k++)d[j*a.itemSize+k]=a.getComponent(i,k)})
        attributes[name]=new T.BufferAttribute(d,a.itemSize)
      }
      // Half the mean length of the edges at each vertex.
      const P=attributes.position,span=new Float32Array(from.length),n=new Float32Array(from.length),v=new T.Vector3(),w=new T.Vector3()
      for(let i=0;i<idx.length;i++){const a=idx[i],b=idx[i-i%3+(i+1)%3],d=v.fromBufferAttribute(P,a).distanceTo(w.fromBufferAttribute(P,b));span[a]+=d;span[b]+=d;n[a]++;n[b]++}
      const patch=i=>{
        const q=v.fromBufferAttribute(attributes.normal,i).normalize(),r=.4*span[i]/n[i]
        const a=Math.abs(q.y)<.9?new T.Vector3(0,1,0).cross(q).normalize():new T.Vector3(1,0,0).cross(q).normalize(),b=q.clone().cross(a)
        const tex=attributes.uv,leaf=s.material.alphaTest>0
        return {a:a.multiplyScalar(leaf?0:r).toArray(),b:b.multiplyScalar(leaf?0:r).toArray(),
          uv:leaf?[Math.floor(tex.getX(i)*2)*.5+.05,Math.floor(tex.getY(i)*2)*.5+.05,.4,.4]:tex?[tex.getX(i),tex.getY(i),.02,.02]:null}
      }
      list.push({index:idx,attributes,count:from.length,triangles:idx.length/3,...probe.quads(attributes,from.length,patch,false)})
    }
    if(stone){
      const N=g.attributes.normal.array
      const less=n=>S.simplifyWithAttributes(full,p,3,Float32Array.from(N),3,[.12,.12,.12],null,n*3,1,['Permissive'])[0]
      for(const n of [420,120,44,14])if(full.length/3>n*1.3||!list.length)add(full.length/3>n?less(n):full)
    }else{
      if(token.startsWith('pine'))add(full)
      add(s.proxy?Uint32Array.from(s.proxy.index.array):full)
    }
    const value={list,stone,leaf:s.material.alphaTest>0,both:s.material.side===T.DoubleSide&&!stone,material:s.material}
    shapes.set(token,value)
    return value
  }
  const v=new T.Vector3(),m=new T.Matrix4()
  // Which form of a thing is good enough for a level, -1 for none.
  function form(s,token,size,off,level){
    const d=Math.max(NEAREST[level],Math.abs(off)-2),px=size/(PIXEL*d)
    if(px<SMALL)return -1
    if(s.stone){const want=px>320?0:px>140?1:px>45?2:3;return Math.min(want,s.list.length-1)}
    if(token==='scrub')return level||px<12||Math.abs(off)>22?-1:0          // cards stand for those that are farther
    if(token.startsWith('pine'))return level===0&&Math.abs(off)<26?0:level<2?1:-1
    if(token.startsWith('fla')||token.startsWith('flo'))return level?-1:0
    return level<2?0:-1
  }
  // Everything of half a tile for one level, by what it is drawn with.
  async function things(id,half,level){
    const kinds={},SLICE=30
    for(let k=0;k<3;k++){
      const from=half*90+k*SLICE
      await stand(id*TILE+from+SLICE/2)
      const tile=world.corridor.get(id),jobs=[]
      for(const {bucket,values} of tile.items){
        const token=bucket.shape.name,s=shape(token,bucket.shape),by=new Map()
        for(let j=0;j<values.length;j+=20){
          const z=-values[j+14]
          if(z<from||z>=from+SLICE)continue
          const size=Math.max(...[0,4,8].map(a=>Math.hypot(values[j+a],values[j+a+1],values[j+a+2])))
          const f=form(s,token,size,values[j+12]-route(id*TILE+z).x,level)
          if(f<0)continue
          if(!by.has(f))by.set(f,[])
          by.get(f).push(j)
        }
        for(const [f,rows] of by){
          const l=s.list[f],most=Math.floor(3e6/l.count)
          for(let first=0;first<rows.length;first+=most){
            const some=rows.slice(first,first+most),mesh=new T.InstancedMesh(l.g,probe.probed(s.material),some.length)
            if(bucket.shape.tint)mesh.instanceColor=new T.InstancedBufferAttribute(new Float32Array(some.length*3),3)
            some.forEach((j,i)=>{
              mesh.instanceMatrix.array.set(values.subarray(j,j+16),i*16)
              if(mesh.instanceColor)mesh.instanceColor.array.set(values.subarray(j+16,j+19),i*3)
            })
            mesh.receiveShadow=true
            // Two batches of a shape in one picture begin at different texels: each has its own copy of where.
            const own=mesh.geometry=new T.BufferGeometry()
            own.index=l.g.index;Object.assign(own.attributes,l.g.attributes)
            const start=new T.BufferAttribute(new Float32Array(l.count*4),1);own.setAttribute('start',start)
            mesh.position.z=tile.group.position.z
            jobs.push({mesh,vertices:l.count,copies:some.length,s,l,token,rows:some,values,start(n){start.array.fill(n)},dispose(){own.attributes={};own.index=null;own.dispose();mesh.dispose()}})
          }
        }
      }
      await probe.run(jobs)
      for(const j of jobs){
        const {s,l}=j,name=s.leaf?(j.token==='scrub'?'scrub':'sprays'):s.both?'sheet':'solid'
        const o=kinds[name]??={place:[],light:[],uv:[],index:[]}
        const P=l.attributes.position,N=l.attributes.normal,U=l.attributes.uv
        j.rows.forEach((row,c)=>{
          m.fromArray(j.values,row)
          const base=o.place.length/3,sx=[0,4,8].map(a=>Math.hypot(...j.values.subarray(row+a,row+a+3)))
          for(let i=0;i<l.count;i++){
            v.fromBufferAttribute(P,i)
            if(s.leaf)o.uv.push(U.getX(i),U.getY(i))
            else{
              // Across the side it faces, in metres, elsewhere for every stone.
              const n=[0,1,2].map(k=>Math.abs(N.getComponent(i,k))),q=[v.x*sx[0],v.y*sx[1],v.z*sx[2]],t=row*.37%4
              n[0]>n[1]&&n[0]>n[2]?o.uv.push(q[2]+t,q[1]):n[1]>n[2]?o.uv.push(q[0]+t,q[2]):o.uv.push(q[0]+t,q[1])
            }
            v.applyMatrix4(m);o.place.push(v.x,v.y,v.z)
          }
          for(let k=c*l.count*3;k<(c+1)*l.count*3;k++)o.light.push(j.light[k])
          for(const i of l.index)o.index.push(base+i)
        })
      }
    }
    return Object.fromEntries(Object.entries(kinds).map(([k,o])=>[k,{place:new Float32Array(o.place),light:new Float32Array(o.light),uv:new Float32Array(o.uv),index:new Uint32Array(o.index)}]))
  }

  // Cards. The game has one mesh with two attributes a card; its material turns it to the eye.
  const card=world.scene.children.find(o=>o.isMesh&&o.geometry.attributes.species&&o.geometry.attributes.place)
  function cards(rows,box){
    const n=rows.length/8,g=new T.BufferGeometry(),place=new Float32Array(n*16),species=new Float32Array(n*16),position=new Float32Array(n*12),uv=new Float32Array(n*8),slot=new Float32Array(n*16),start=new Float32Array(n*4),index=[]
    for(let i=0;i<n;i++){
      for(let c=0;c<4;c++){
        const x=c&1,y=c>>1,o=4*i+c
        place.set(rows.subarray(8*i,8*i+4),4*o);species.set(rows.subarray(8*i+4,8*i+8),4*o)
        position.set([x-.5,y,0],3*o);uv.set([x,y],2*o);slot.set([i,x,y,n],4*o)
      }
      index.push(4*i,4*i+2,4*i+1,4*i+1,4*i+2,4*i+3)
    }
    for(const [k,a,s] of [['place',place,4],['species',species,4],['position',position,3],['uv',uv,2],['slot',slot,4],['start',start,1]])g.setAttribute(k,new T.BufferAttribute(a,s))
    g.setIndex(index)
    const mesh=new T.Mesh(g,probe.probed(card.material))
    return {mesh,vertices:n,copies:1,start(k){start.fill(k)},dispose(){g.dispose()}}
  }
  async function plants(id,half){
    const out=[],SLICE=30
    for(let k=0;k<3;k++){
      const from=half*90+k*SLICE
      await stand(id*TILE+from+SLICE/2)
      const tile=world.corridor.get(id)
      for(const [kind,list] of [tile.grass,tile.shrubs,tile.conifers].entries()){
        if(!list?.length)continue
        const rows=[]
        for(let j=0;j<list.length;j+=8)if(-list[j+2]>=from&&-list[j+2]<from+SLICE)for(let i=0;i<8;i++)rows.push(list[j+i])
        if(!rows.length)continue
        const data=new Float32Array(rows),job=cards(data)
        job.mesh.position.z=tile.group.position.z
        // The material adds its sites to nothing but the mesh's own place.
        await probe.run([job])
        const all=new Float32Array(data.length/8*12)
        for(let i=0;i<data.length/8;i++){all.set(data.subarray(8*i,8*i+8),12*i);all.set(job.light.subarray(3*i,3*i+3),12*i+8);all[12*i+11]=kind}
        out.push(all)
      }
    }
    const all=new Float32Array(out.reduce((n,a)=>n+a.length,0))
    let at=0
    for(const a of out){all.set(a,at);at+=a.length}
    return all
  }

  // The pictures all of them share, each cell as bright as its own mean is 1: what a texel is, over what a probe of it says.
  const LOOKS=[...[0,1,2,3].map(i=>[i,.5]),...[8,9,10,11].map(i=>[i,.5]),...[24,25,26,27].map(i=>[i,.5]),...[4,5,6,7].map(i=>[i,.5])]
  async function atlas(){
    await stand(400)
    const {renderer,scene}=world,out={},size=2048
    // Every level is drawn by itself: the game's colours are not what the mean of a finer level would be.
    const sizes=[];for(let n=size;n>=16;n>>=1)sizes.push(n)
    const tos=sizes.map(n=>new T.RenderTarget(n,n,{type:T.HalfFloatType,depthBuffer:false,generateMipmaps:false}))
    async function picture(meshes){
      const auto=renderer.autoClear,hook=scene.onBeforeRender
      renderer.autoClear=false;scene.onBeforeRender=()=>{}
      for(const m of meshes){m.frustumCulled=false;m.layers.set(LAYER);scene.add(m)}
      const out=new Uint16Array(sizes.reduce((n,s)=>n+s*s*4,0))
      let at=0
      for(const [i,to] of tos.entries()){
        renderer.setRenderTarget(to);renderer.clear();renderer.updateFrame(1/24);renderer.render(scene,camera);renderer.setRenderTarget(null)
        const n=sizes[i],t=new Uint16Array(await renderer.readRenderTargetPixelsAsync(to,0,0,n,n)),wide=t.length/n
        for(let y=0;y<n;y++){out.set(t.subarray(y*wide,y*wide+n*4),at);at+=n*4}
      }
      for(const m of meshes)m.removeFromParent()
      renderer.autoClear=auto;scene.onBeforeRender=hook
      return out
    }
    function seen(material){
      const m=material.clone()
      for(const k of ['colorNode','opacityNode'])m[k]=material[k]
      m.positionNode=material.positionNode;m.alphaTest=0;m.map=null
      const slot=attribute('slot','vec4')
      m.vertexNode=vec4(slot.xy.mul(2).sub(1),.5,1)
      m.depthTest=m.depthWrite=false;m.blending=T.NoBlending;m.side=T.DoubleSide
      return m
    }
    const row=new Float32Array(LOOKS.length*8)
    LOOKS.forEach(([code,cover],i)=>row.set([camera.position.x,camera.position.y-.6,camera.position.z-20,1,1,code,.5,cover],8*i))
    const job=cards(row),shown=cards(row)
    LOOKS.forEach((_,i)=>{const x=i%4,y=i>>2;for(let c=0;c<4;c++)shown.mesh.geometry.attributes.slot.array.set([(x+(c&1))/4,(y+(c>>1))/4,0,0],16*i+4*c)})
    shown.mesh.material=seen(card.material)
    out.cards={size,looks:LOOKS.map(l=>l[0]),texels:await picture([shown.mesh])}
    await probe.run([job]);out.cards.mean=Array.from(job.light)
    // The bushes' and the conifers': their whole picture on a wall ten metres away.
    for(const [name,token] of [['scrub','scrub'],['sprays','pine']]){
      if(token==='pine')await stand(95.5*TILE)
      const s=world.props.active.find(p=>p.shape.name.startsWith(token)).shape
      const cells=[0,1,2,3].map(i=>[(i&1)/2,(i>>1)/2])
      const attributes=wood=>{
        const a={},n=cells.length
        for(const [k,q] of Object.entries(s.geometry.attributes))a[k]=new T.BufferAttribute(new Float32Array(n*q.itemSize),q.itemSize)
        for(let i=0;i<n;i++){
          a.normal.setXYZ(i,0,0,1);a.position.setXYZ(i,0,.6,0)
          if(a.habit)a.habit.setXYZ(i,.6,0,.6)
          if(a.canopy)a.canopy.setXYZ(i,.7,.6,i===1?0:i===0?2:1)
          a.uv.setXY(i,...cells[i])
        }
        return a
      }
      const at=m=>{m.setMatrixAt(0,new T.Matrix4().makeTranslation(camera.position.x,camera.position.y-.6,camera.position.z-10));return m}
      const whole=probe.quads(attributes(),4,i=>({uv:[...cells[i],.5,.5]}),false),part=probe.quads(attributes(),4,i=>({uv:[cells[i][0]+.05,cells[i][1]+.05,.4,.4]}),false)
      const slots=whole.g.attributes.slot,b=slots.data
      cells.forEach(([x,y],i)=>{for(let c=0;c<4;c++)b.array.set([x+(c&1)/2,y+(c>>1)/2],(4*i+c)*b.stride+slots.offset)})
      const big=at(new T.InstancedMesh(whole.g,seen(s.material),1))
      const small=at(new T.InstancedMesh(part.g,probe.probed(s.material),1))
      out[name]={size,texels:await picture([big])}
      await probe.run([{mesh:small,vertices:4,copies:1,start:part.start,dispose(){}}].map(j=>(out[name].job=j)))
      out[name].mean=Array.from(out[name].job.light);delete out[name].job
    }
    for(const t of tos)t.dispose()
    return out
  }
  return {things,plants,atlas}
}
