// Bakes what stands still: the light that leaves every surface, drawn with the
// game's own materials into the plane of a texture.
import * as T from 'three/webgpu'
import * as TSL from 'three/tsl'
const {attribute,float,vec2,vec3,vec4}=TSL
import {LANE,TILE,LENGTH,route,frame} from '@game/route.js'
import {compressor} from './bc1.js'
import {props} from './props.js'
import {mountainGrid,ridgeLines,sightlines,U,V,COUNT,BLOCK} from '@game/mountain-grid.js'

export const HALF=TILE/2        // metres of road in one piece
// From where to where beside the road, and texels across one side and along a piece.
export const BANDS=[[3.18,9,256,4096],[9,24,256,2048],[24,80,256,1024],[80,300,256,512],[300,1930,256,256]]
const SLICE=30
const LAYER=5

export async function baker(lab){
  const {world}=lab,{renderer,scene,light}=world,{device}=renderer.backend
  const compress=compressor(device)
  const camera=new T.PerspectiveCamera(50,1,.1,50000)
  camera.layers.set(LAYER)
  scene.traverse(o=>{if(o.isLight)o.layers.enable(LAYER)})
  const flat=new Map(),whole_=new Map(),fade=TSL.uniform(new T.Vector2(-2,1))
  // The game's material, drawn where the attribute `bake` says.
  // Without what depends on where the eye is, unless it is `whole`.
  function flattened(material,whole=false){
    if(whole?whole_.has(material):flat.has(material))return (whole?whole_:flat).get(material)
    const m=material.clone()
    for(const k of ['colorNode','outputNode','receiverNode','emissiveNode','roughnessNode','normalNode'])if(material[k])m[k]=material[k]
    if(!whole&&(m.isMeshPhysicalMaterial||m.isMeshPhysicalNodeMaterial)){m.specularIntensityNode=float(0);m.emissiveNode=null}
    m.receiverNode=null
    m.positionNode=material.positionNode
    m.vertexNode=vec4(attribute('bake','vec2').mul(vec2(2,-2)).add(vec2(-1,1)),.5,1)
    m.depthTest=m.depthWrite=false
    // The light around it is that of one place for each slice: one goes over into the next.
    const base=material.outputNode??TSL.output
    m.outputNode=vec4(base.rgb,base.a.mul(attribute('bake','vec2').y.sub(fade.x).div(fade.y).clamp(0,1)))
    m.transparent=true;m.blending=T.NormalBlending
    m.side=T.FrontSide
    ;(whole?whole_:flat).set(material,m)
    return m
  }
  const targets=new Map()
  function target(w,h,which=''){
    const key=w+'x'+h+which
    if(!targets.has(key)){
      const t=new T.RenderTarget(w,h,{type:T.HalfFloatType,depthBuffer:false,generateMipmaps:false})
      t.scissorTest=true
      targets.set(key,t)
    }
    return targets.get(key)
  }
  async function stand(s,shot={}){
    // Everything the materials read: shadows, probes, the road's pages.
    await lab.stream(s)
    world.auto.car.visible=false
    const state={s,speed:0,travel:s,time:0,offset:LANE,color:0,open:false,wheel:0,brake:0,lamps:0,cockpit:false}
    world.light.detail=world.light.work=0
    world.update(state,0,undefined,'start')
    world.auto.car.visible=false
    world.reflect();world.reflect()
    const r=frame(s-12)
    camera.position.set(r.x+LANE,r.h+1.45,12)
    camera.updateMatrixWorld()
  }
  // Columns of a strip of ground between two distances on one side. No column need be where a strip begins:
  // it begins with the last one of the strip before.
  function columns(uv,cols,from,to,side){
    const list=[]
    if(from>5){
      let last=0
      for(let c=0;c<cols;c++){const x=uv[2*c]*side;if(x<=from+.0001)last=Math.max(last,x)}
      from=last
    }
    for(let c=0;c<cols;c++){
      const x=uv[2*c]*side
      if(x>=from-.0001&&x<=to+.0001)list.push(c)
    }
    if(side<0)list.reverse()
    return list            // from the road outwards
  }
  // Both sides of a band next to each other in one texture, each texel as many
  // metres as its distance asks for, on cliffs too.
  function strip(mesh,band,start){
    const g=mesh.geometry,p=g.attributes.position.array,uv=g.attributes.uv.array,n=p.length/3
    let cols=1
    while(uv[2*cols+1]===uv[1])cols++
    const rows=n/cols,[from,to,across]=band
    const row=k=>k===rows-1&&uv[2*k*cols+1]<uv[2*(k-1)*cols+1]?uv[2*k*cols+1]+2880:uv[2*k*cols+1]
    const s0=uv[1],bake=new Float32Array(n*2).fill(-9),idx=[],used=[]
    for(const side of [-1,1]){
      const list=columns(uv,cols,from,to,side)
      const at=[0]
      for(let i=1;i<list.length;i++){
        const widths=[]
        for(let k=0;k<rows;k++){
          const a=(k*cols+list[i-1])*3,b=(k*cols+list[i])*3
          widths.push(Math.hypot(p[a]-p[b],p[a+1]-p[b+1]))
        }
        widths.sort((a,b)=>a-b)
        const w=widths[Math.floor(rows*.8)],x=Math.abs(uv[2*list[i]]+uv[2*list[i-1]])*.5
        at.push(at.at(-1)+w/x)
      }
      const pad=2/across
      list.forEach((c,i)=>{
        const u=pad+(1-2*pad)*at[i]/at.at(-1)
        for(let k=0;k<rows;k++){
          bake[2*(k*cols+c)]=side<0?(1-u)*.5:.5+u*.5
          bake[2*(k*cols+c)+1]=(row(k)-s0-start)/HALF
        }
      })
      const sorted=side<0?[...list].reverse():list
      for(let k=0;k<rows-1;k++)for(let i=1;i<sorted.length;i++){
        const a=k*cols+sorted[i-1],b=k*cols+sorted[i],c=a+cols,d=b+cols
        idx.push(a,b,c,b,d,c)
      }
      used.push(sorted)
    }
    return {bake,idx,cols,rows,sides:used}
  }
  // The road is a band by itself, straight across, between two of its rows.
  function carriageway(mesh,start,first,last){
    const uv=mesh.geometry.attributes.uv.array,n=uv.length/2,bake=new Float32Array(n*2)
    let cols=1
    while(uv[2*cols+1]===uv[1])cols++
    const half=uv[2*(cols-1)],s0=uv[1],rows=n/cols,step=TILE/(rows-1),idx=[]
    const top=first*step,long=(last-first)*step
    for(let i=0;i<n;i++){
      const s=Math.floor(i/cols)*step
      bake[2*i]=uv[2*i]/half*.5+.5
      bake[2*i+1]=(s-top)/long
    }
    for(let k=first;k<last;k++)for(let i=1;i<cols;i++){
      const a=k*cols+i-1,b=a+1,c=a+cols,d=b+cols
      idx.push(a,b,c,b,d,c)
    }
    return {bake,idx,cols,rows,from:(top-start)/HALF,to:(top-start+long)/HALF}
  }
  // What was drawn, as the packer wants it: places in the tile and in the picture.
  function geometry(source,part){
    const p=source.geometry.attributes.position.array,at=new Map(),place=[],uv=[]
    const index=Uint32Array.from(part.idx,i=>{
      if(!at.has(i)){at.set(i,at.size);place.push(p[3*i],p[3*i+1],p[3*i+2]);uv.push(part.bake[2*i],part.bake[2*i+1])}
      return at.get(i)
    })
    return {place:new Float32Array(place),uv:new Float32Array(uv),index}
  }
  function flatMesh(source,part,whole){
    return meshOf(source,part,0,part.bake.length/2,whole)
  }
  // `count` vertices from `first` on, drawn into the picture.
  function meshOf(source,part,first,count,whole){
    const g=new T.BufferGeometry()
    // In one buffer: a pipeline has room for eight.
    const list=[...Object.entries(source.geometry.attributes),['bake',new T.BufferAttribute(part.bake,2)]]
    const stride=list.reduce((n,[,a])=>n+a.itemSize,0)
    const data=new Float32Array(stride*count),buffer=new T.InterleavedBuffer(data,stride)
    let at=0
    for(const [name,a] of list){
      for(let i=0;i<count;i++)for(let k=0;k<a.itemSize;k++)data[i*stride+at+k]=a.getComponent(name==='bake'?i:first+i,k)
      g.setAttribute(name,new T.InterleavedBufferAttribute(buffer,a.itemSize,at))
      at+=a.itemSize
    }
    // Seen from above, and the texture runs downwards: turned round, its front stays its front.
    const turned=new Uint32Array(part.idx)
    for(let i=0;i<turned.length;i+=3){const a=turned[i];turned[i]=turned[i+1];turned[i+1]=a}
    g.setIndex(new T.BufferAttribute(turned,1))
    const m=new T.Mesh(g,flattened(source.material,whole))
    m.receiveShadow=source.receiveShadow??true
    m.frustumCulled=false
    m.layers.set(LAYER)
    if(source.parent!==scene)m.position.copy(source.parent.position)
    m.visible=false
    scene.add(m)
    return m
  }
  function draw(mesh,to,from,until,clear){
    const h=to.height,y0=Math.max(0,Math.floor(from*h)),y1=Math.min(h,Math.ceil(until*h))
    if(y1<=y0)return
    // Row 0 of the texture is v = 0.
    to.scissor.set(0,y0,to.width,y1-y0)
    const auto=renderer.autoClear,hook=scene.onBeforeRender
    renderer.autoClear=clear
    scene.onBeforeRender=()=>{}
    renderer.setRenderTarget(to)
    renderer.updateFrame(1/24)            // the game turned that off, and three's own lights wait for it
    renderer.render(scene,camera)
    renderer.setRenderTarget(null)
    scene.onBeforeRender=hook
    renderer.autoClear=auto
  }
  function clear(to){
    const enc=device.createCommandEncoder()
    renderer.initTexture(to.texture)
    renderer.setRenderTarget(to);renderer.clearColor();renderer.setRenderTarget(null)
    enc.beginRenderPass({colorAttachments:[{view:renderer.backend.get(to.texture).texture.createView(),loadOp:'clear',storeOp:'store',clearValue:[0,0,0,0]}]}).end()
    device.queue.submit([enc.finish()])
  }
  // One piece of ground: pictures of the road and of every band.
  async function piece(id,which){
    const start=which*HALF,jobs=[]
    const mid=id*TILE+start+HALF/2
    const slices=HALF/SLICE
    for(let k=0;k<slices;k++){
      const s=id*TILE+start+(k+.5)*SLICE
      await stand(s)
      const {ground,road}=world.corridor.get(id)
      if(!k){
        // Two pictures, for 45 texels a metre are too few right before the car.
        const n=road.geometry.attributes.uv.count/carriageway(road,start,0,1).cols-1,first=which*n/2,mid=first+Math.round(n/4)
        jobs.push({name:'road0',part:carriageway(road,start,first,mid),source:road,to:target(1024,4096)})
        jobs.push({name:'road1',part:carriageway(road,start,mid,first+n/2),source:road,to:target(1024,4096,'b')})
        for(const [i,b] of BANDS.entries())jobs.push({name:'band'+i,part:strip(ground,b,start),source:ground,to:target(b[2]*2,b[3])})
        for(const j of jobs)clear(j.to)
      }
      for(const j of jobs){
        // What the road mirrors hardly changes with the way one looks along it (`sheen`), so it is part of its picture.
        const m=j.mesh??=flatMesh(j.source,j.part,true)
        m.visible=true;m.position.copy(j.source.parent.position);m.updateMatrixWorld(true)
        const {from=0,to=1}=j.part,at=x=>(x/slices-from)/(to-from)
        if(k)fade.value.set(at(k-.3),at(k+.3)-at(k-.3))
        draw(m,j.to,at(k?k-.3:0),at(k+1+(k+1<slices?.3:0)),false)
        fade.value.set(-2,1)
        m.visible=false
      }
    }
    const out=[]
    for(const j of jobs){
      j.mesh.removeFromParent();j.mesh.geometry.dispose()
      const t=renderer.backend.get(j.to.texture).texture
      const {bytes,levels,gain}=await compress(t,j.to.width,j.to.height)
      out.push({name:j.name,w:j.to.width,h:j.to.height,levels,bytes,gain,...geometry(j.source,j.part)})
    }
    return out
  }
  // What the road mirrors towards an eye `up` metres over it at `s`: means over a lane for each metre from `from` on.
  async function sheen(s,up,back=0,long=90){
    await stand(s)
    const r0=frame(s-back)
    camera.position.set(r0.x+LANE,r0.h+up,back);camera.updateMatrixWorld()
    const rows=[]
    for(const id of [Math.floor(s/TILE)-1,Math.floor(s/TILE),Math.floor(s/TILE)+1]){
      const tile=world.corridor.get(id);if(!tile)continue
      const n=tile.road.geometry.attributes.uv.count/carriageway(tile.road,0,0,1).cols-1,part=carriageway(tile.road,0,0,n),out=[]
      for(const whole of [false,true]){
        const m=flatMesh(tile.road,part,whole),to=target(64,TILE,'sheen')
        clear(to);m.visible=true;m.updateMatrixWorld(true);draw(m,to,0,1,false);m.removeFromParent();m.geometry.dispose()
        const t=new Uint16Array(await renderer.readRenderTargetPixelsAsync(to,0,0,64,TILE)),wide=t.length/TILE/4
        out.push(Array.from({length:TILE},(_,y)=>[0,1,2].map(k=>{const v=[];for(let x=36;x<54;x++)v.push(T.DataUtils.fromHalfFloat(t[(y*wide+x)*4+k]));v.sort((a,b)=>a-b);return v[9]})))
      }
      out[0].forEach((d,y)=>rows.push([id*TILE+y+.5-s+back,...d,...out[1][y].map((v,k)=>v-d[k])]))
    }
    return rows
  }
  // What a car at `s` mirrors: six faces beside each other, in the order and the turns of OpenGL, as half floats.
  let around
  async function environment(s,edge=128){
    await stand(s)
    if(!around){
      const g=new T.BufferGeometry(),bake=[],way=[],index=[]
      const faces=[(a,b)=>[1,-b,-a],(a,b)=>[-1,-b,a],(a,b)=>[a,1,b],(a,b)=>[a,-1,-b],(a,b)=>[a,-b,1],(a,b)=>[-a,-b,-1]]
      faces.forEach((f,k)=>{
        const n=bake.length/2
        for(let j=0;j<2;j++)for(let i=0;i<2;i++){bake.push((k+i)/6,j);way.push(...f(2*i-1,2*j-1))}
        index.push(n,n+2,n+1,n+1,n+2,n+3)
      })
      g.setAttribute('position',new T.BufferAttribute(new Float32Array(way),3))
      g.setAttribute('way',new T.BufferAttribute(new Float32Array(way),3))
      g.setAttribute('bake',new T.BufferAttribute(new Float32Array(bake),2))
      g.setIndex(index)
      const m=new T.MeshBasicNodeMaterial({side:T.DoubleSide,depthTest:false,depthWrite:false,fog:false})
      m.colorNode=TSL.cubeTexture(world.cube.texture,attribute('way','vec3').normalize()).rgb
      m.vertexNode=vec4(attribute('bake','vec2').mul(vec2(2,-2)).add(vec2(-1,1)),.5,1)
      around=new T.Mesh(g,m);around.frustumCulled=false;around.layers.set(LAYER);scene.add(around)
    }
    around.visible=true
    const to=target(edge*6,edge)
    clear(to);draw(around,to,0,1,false);around.visible=false
    const t=new Uint16Array(await renderer.readRenderTargetPixelsAsync(to,0,0,edge*6,edge)),wide=t.length/edge/4,out=new Uint16Array(edge*edge*6*3)
    for(let y=0;y<edge;y++)for(let x=0;x<edge*6;x++)for(let k=0;k<3;k++)out[(y*edge*6+x)*3+k]=t[(y*wide+x)*4+k]
    return out
  }
  // How much of the sun gets to the car, for every 2.5 metres of 30.
  let ray
  async function sunshine(s){
    await stand(s)
    const N=12,step=2.5
    if(!ray){
      const g=new T.BufferGeometry(),index=[],bake=new Float32Array(N*8)
      for(let i=0;i<N;i++){for(let c=0;c<4;c++)bake.set([(i+(c&1))/N,c>>1],(4*i+c)*2);index.push(4*i,4*i+2,4*i+1,4*i+1,4*i+2,4*i+3)}
      g.setAttribute('position',new T.BufferAttribute(new Float32Array(N*12),3));g.setAttribute('bake',new T.BufferAttribute(bake,2));g.setIndex(index)
      const m=new T.MeshBasicNodeMaterial({side:T.DoubleSide,depthTest:false,depthWrite:false,fog:false})
      m.colorNode=vec3(world.light.foliage(TSL.positionWorld,vec3(0,1,0)))
      m.vertexNode=vec4(attribute('bake','vec2').mul(vec2(2,-2)).add(vec2(-1,1)),.5,1)
      ray=new T.Mesh(g,m);ray.frustumCulled=false;ray.layers.set(LAYER);scene.add(ray)
    }
    const p=ray.geometry.attributes.position,origin=world.light.origin.value
    for(let i=0;i<N;i++){const at=s-15+(i+.5)*step,r=route(at);for(let c=0;c<4;c++)p.setXYZ(4*i+c,r.x+LANE+(c&1)-.5,r.h+.5+(c>>1)*.7,origin-at)}
    p.needsUpdate=true
    ray.visible=true
    const to=target(N*16,16);clear(to);draw(ray,to,0,1,false);ray.visible=false
    const t=new Uint16Array(await renderer.readRenderTargetPixelsAsync(to,0,0,N*16,16)),wide=t.length/16/4
    return Array.from({length:N},(_,i)=>{let v=0;for(let y=0;y<16;y++)for(let x=0;x<16;x++)v+=T.DataUtils.fromHalfFloat(t[(y*wide+i*16+x)*4])/256;return v})
  }
  // Water beside or under 90 metres of road: for every mesh and band across it, its colour with nothing mirrored and
  // how much it mirrors. Lakes and the sea go outwards from the road; `course` says how far.
  const SHORES=[[0,24,256,512],[24,95,256,256],[95,500,256,128],[500,3600,256,64]]
  async function water(piece){
    const from=piece*HALF,out=[]
    await stand(from+HALF/2)
    for(const mesh of world.reflection.group.children){
      const {id,lap}=mesh.userData
      if(id>1||lap)continue
      const p=mesh.geometry.attributes.position.array,uv=mesh.geometry.attributes.uv.array,index=mesh.geometry.index.array
      for(const [b,[near,far,w,h]] of SHORES.entries()){
        const at=new Map(),list=[],idx=[]
        for(let i=0;i<index.length;i+=3){
          let s=0,c=0
          for(let k=0;k<3;k++){s-=p[3*index[i+k]+2]/3;c+=Math.abs(uv[2*index[i+k]])/3}
          if(s<from||s>=from+HALF||c<near||c>=far)continue
          for(let k=0;k<3;k++){const v=index[i+k];if(!at.has(v)){at.set(v,list.length);list.push(v)}idx.push(at.get(v))}
        }
        if(!idx.length)continue
        // Its own vertices, for a mesh of the whole lake would be drawn for each.
        const attributes={}
        for(const [name,a] of Object.entries(mesh.geometry.attributes)){const d=new Float32Array(list.length*a.itemSize);list.forEach((v,i)=>{for(let k=0;k<a.itemSize;k++)d[i*a.itemSize+k]=a.getComponent(v,k)});attributes[name]=new T.BufferAttribute(d,a.itemSize)}
        const bake=new Float32Array(list.length*2)
        // Rows do not end where a piece does: the picture has room for half a row more.
        list.forEach((v,i)=>{bake[2*i]=(.5+(w-1)*Math.min(1,Math.max(0,(Math.sqrt(Math.abs(uv[2*v]))-Math.sqrt(near))/(Math.sqrt(far)-Math.sqrt(near)))))/w;bake[2*i+1]=(-p[3*v+2]-from+6)/(HALF+12)})
        const source={geometry:{attributes},material:mesh.material,parent:{position:mesh.position}},pictures=[]
        const to=target(w,h,'water')
        for(const mirrors of [0,1]){
          window.waterMirrors.value=mirrors
          clear(to)
          // Its triangles run either way, by the side of the road it is on.
          for(const turn of [false,true]){
            const t=turn?idx.map((_,i)=>idx[i-i%3+[1,0,2][i%3]]):idx,m=meshOf(source,{bake,idx:t},0,list.length)
            m.visible=true;m.updateMatrixWorld(true);draw(m,to,0,1,false);m.removeFromParent();m.geometry.dispose()
          }
          pictures.push(new Uint16Array(await renderer.readRenderTargetPixelsAsync(to,0,0,w,h)))
        }
        const [a,c]=pictures,rest=new Uint16Array(w*h*4),weight=new Uint8Array(w*h)
        for(let i=0;i<w*h;i++)weight[i]=Math.round(255*Math.min(1,Math.max(0,T.DataUtils.fromHalfFloat(c[4*i+1])-T.DataUtils.fromHalfFloat(a[4*i+1]))))
        const up=device.createTexture({size:[w,h],format:'rgba16float',usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST})
        device.queue.writeTexture({texture:up},a,{bytesPerRow:w*8},[w,h])
        const {bytes,levels,gain}=await compress(up,w,h)
        up.destroy()
        out.push({id,band:b,w,h,gain,levels,bytes,weight,place:attributes.position.array,uv:bake,index:new Uint32Array(idx)})
      }
    }
    window.waterMirrors.value=0
    return out
  }
  // What is built at one place: every mesh with its places from the road's own start, for an unwrapper, and later its
  // pictures drawn where that put them.
  async function works(s,pick){
    await stand(s)
    const list=[],skip=new Set([world.auto.car,world.reflection.group,...[...world.corridor.values()].map(t=>t.group),...world.peaks.parts])
    scene.updateMatrixWorld(true)
    for(const top of scene.children){
      if(!top.visible||skip.has(top)||top.layers.mask===1<<LAYER)continue
      top.traverse(o=>{
        if(!o.isMesh||!o.visible||o.renderOrder>=9||o.material.blending===T.CustomBlending||o.geometry.attributes.site||o.geometry.isInstancedBufferGeometry)return
        for(let p=o;p;p=p.parent)if(!p.visible||p!==o&&p.isMesh)return
        // The populations and what belongs to the car's own effects are elsewhere.
        if(world.props.active.some(b=>b.levels.some(l=>l.mesh===o)))return
        if(!pick||pick(o))list.push(o)
      })
    }
    return list
  }
  const whole=async(o,m)=>{
    // One geometry in the world's places, with the copies of an instanced one side by side.
    const g=o.geometry,index=g.index?g.index.array:Uint32Array.from({length:g.attributes.position.count},(_,i)=>i),copies=o.isInstancedMesh?o.count:1
    const n=g.attributes.position.count,attributes={},idx=new Uint32Array(index.length*copies),v=new T.Vector3(),q=new T.Matrix4()
    for(const [name,a] of Object.entries(g.attributes)){
      const d=new Float32Array(n*copies*a.itemSize)
      for(let c=0;c<copies;c++){
        if(o.isInstancedMesh){o.getMatrixAt(c,q);q.premultiply(o.matrixWorld)}else q.copy(o.matrixWorld)
        const nm=new T.Matrix3().getNormalMatrix(q)
        for(let i=0;i<n;i++){
          if(name==='position'){v.fromBufferAttribute(a,i).applyMatrix4(q);d.set([v.x,v.y,v.z],(c*n+i)*3)}
          else if(name==='normal'){v.fromBufferAttribute(a,i).applyMatrix3(nm).normalize();d.set([v.x,v.y,v.z],(c*n+i)*3)}
          else for(let k=0;k<a.itemSize;k++)d[(c*n+i)*a.itemSize+k]=a.getComponent(i,k)
        }
      }
      attributes[name]=new T.BufferAttribute(d,a.itemSize)
    }
    for(let c=0;c<copies;c++)for(let i=0;i<index.length;i++)idx[c*index.length+i]=index[i]+c*n
    return {attributes,idx}
  }
  async function builtAt(s){
    const list=await works(s),out=[],origin=world.light.origin.value
    for(const o of list){
      const {attributes,idx}=await whole(o),p=attributes.position.array.slice()
      for(let i=2;i<p.length;i+=3)p[i]-=origin          // z is minus the station
      out.push({name:o.material.type+' '+(o.geometry.attributes.details?'wall':o.geometry.attributes.veil||o.geometry.attributes.pasture?'ground':o.geometry.attributes.chute?'pool':'part'),place:p,index:idx})
    }
    return out
  }
  // charts: for each of them its vertices (of `whole`), where each is in the picture, and triangles.
  async function builtLight(s,charts,w,h){
    const eyes=[]
    const list=await works(s),to=target(w,h,'built')
    clear(to)
    for(const [i,o] of list.entries()){
      const c=charts[i];if(!c)continue
      const {attributes}=await whole(o),picked={}
      for(const [name,a] of Object.entries(attributes)){const d=new Float32Array(c.from.length*a.itemSize);c.from.forEach((v,j)=>{for(let k=0;k<a.itemSize;k++)d[j*a.itemSize+k]=a.array[v*a.itemSize+k]});picked[name]=new T.BufferAttribute(d,a.itemSize)}
      for(const turn of [false,true]){
        const idx=turn?c.index.map((_,k)=>c.index[k-k%3+[1,0,2][k%3]]):c.index
        const m=meshOf({geometry:{attributes:picked},material:o.material,parent:scene,receiveShadow:o.receiveShadow},{bake:Float32Array.from(c.uv),idx},0,c.from.length,true)
        m.visible=true;m.updateMatrixWorld(true);draw(m,to,0,1,false);m.removeFromParent();m.geometry.dispose()
      }
    }
    // The lamps may burn out: the walls are what one looks at.
    const texture=renderer.backend.get(to.texture).texture
    let r=await compress(texture,w,h)
    if(r.gain<.8)r=await compress(texture,w,h,.8)
    return r
  }
  // The ranges: `kind` 0 is the valley, 1 the cirque of limestone.
  const grids=[world.assets.massif,world.assets.needles].map((h,i)=>({...mountainGrid(h,!!i),splits:i?null:ridgeLines(h),heights:h}))
  const cover=sightlines(world.assets.sight,grids[0].clusters)
  // How near a cluster ever is to an eye that sees it, and from which row of the table.
  const rows=324,eyes=Array.from({length:rows},(_,k)=>{const s=(k+.5)*LENGTH/rows,r=route(s);return {s,x:r.x+LANE,y:r.h+1.5}})
  function apart(box,e){
    let z=-box[2]-e.s
    z-=LENGTH*Math.round(z/LENGTH)
    return Math.hypot(Math.max(0,Math.abs(box[0]-e.x)-box[4]),Math.max(0,Math.abs(box[1]-e.y)-box[5]+8),Math.max(0,Math.abs(z)-box[6]))
  }
  function ranges(){
    const list=[]
    for(const [kind,g] of grids.entries())for(let id=0;id<g.clusters;id++){
      const box=[...g.boxes.subarray(id*8,id*8+8)],seen=[]
      let near=1e9,row=0
      for(let k=0;k<rows;k++){
        const d=apart(box,eyes[k])
        if(d>14820||(kind?eyes[k].s<3950||eyes[k].s>27100:cover.mask[k*g.clusters+id]===0xffffffff))continue
        seen.push([k,Math.round(d)])
        if(d<near){near=d;row=k}
      }
      list.push({kind,id,box,near,row,seen})
    }
    return list
  }
  async function range({kind,id,near,row},fine){
    const g=grids[kind],source=world.peaks.parts[kind],p=g.xyz,first=id*COUNT
    const at=(c,r)=>3*(first+r*(U+1)+c),long=(a,b)=>Math.hypot(p[a]-p[b],p[a+1]-p[b+1],p[a+2]-p[b+2])
    // As many texels for each column and row as its surface is long.
    const middle=list=>list.sort((a,b)=>a-b)[Math.floor(list.length*.7)]
    const u=[0],v=[0]
    for(let c=1;c<=U;c++)u.push(u.at(-1)+middle(Array.from({length:V+1},(_,r)=>long(at(c-1,r),at(c,r)))))
    for(let r=1;r<=V;r++)v.push(v.at(-1)+middle(Array.from({length:U+1},(_,c)=>long(at(c,r-1),at(c,r)))))
    const texel=Math.max(fine*near,.3),size=n=>Math.min(2048,Math.max(32,2**Math.round(Math.log2(n/texel)+.2)))
    const w=size(u.at(-1)),h=size(v.at(-1)),bake=new Float32Array(COUNT*2),idx=[]
    for(let r=0;r<=V;r++)for(let c=0;c<=U;c++){
      const i=r*(U+1)+c
      bake[2*i]=(.5+(w-1)*u[c]/u.at(-1))/w
      bake[2*i+1]=(.5+(h-1)*v[r]/v.at(-1))/h
    }
    const join=kind?0:g.heights[id*BLOCK+3]
    const post=(x,y)=>{
      if(y===0&&join&1||y===V&&join&2)x-=x&1
      if(x===0&&join&4||x===U&&join&8)y-=y&1
      return x+y*(U+1)
    }
    for(let y=0;y<V;y++)for(let x=0;x<U;x++){
      const a=post(x,y),b=post(x+1,y),c=post(x,y+1),d=post(x+1,y+1)
      idx.push(...(!kind&&g.splits[id*V+y]>>>x&1?[a,b,d,c,a,d]:[a,b,c,c,b,d]))
    }
    const part={bake,idx},to=target(w,h)
    clear(to)
    const m=meshOf(source,part,first,COUNT)
    m.visible=true;m.updateMatrixWorld(true)
    // The outermost texels lie half outside: what is drawn ends in their middles and grows from there.
    draw(m,to,0,1,false)
    m.removeFromParent();m.geometry.dispose()
    const {bytes,levels,gain}=await compress(renderer.backend.get(to.texture).texture,w,h)
    return {w,h,texel,levels,bytes,gain,place:p.slice(3*first,3*(first+COUNT)),uv:bake,index:new Uint32Array(idx)}
  }
  // The sky around the eye as two pictures: a small one of what changes slowly, as its bytes, and what is left as BC1.
  // `rise` says how high each row looks: most of them are near the horizon.
  let dome
  const rise=v=>-5+95*v**1.6
  async function sky(s,w=4096,h=1024){
    await stand(s)
    if(!dome){
      const source=scene.children.find(o=>o.isMesh&&o.renderOrder===3&&o.material.blending===T.CustomBlending)
      const C=256,R=96,g=new T.PlaneGeometry(1,1,C,R),p=g.attributes.position,bake=new Float32Array(p.count*2),index=[]
      for(let j=0;j<=R;j++)for(let i=0;i<=C;i++){
        const k=j*(C+1)+i,a=(i/C-.5)*2*Math.PI,e=rise(j/R)*Math.PI/180
        p.setXYZ(k,Math.sin(a)*Math.cos(e),Math.sin(e),-Math.cos(a)*Math.cos(e))
        bake[2*k]=i/C;bake[2*k+1]=j/R
      }
      for(let j=0;j<R;j++)for(let i=0;i<C;i++){const a=j*(C+1)+i,b=a+1,c=a+C+1,d=c+1;index.push(a,c,b,b,c,d)}
      g.setIndex(index)
      g.setAttribute('bake',new T.BufferAttribute(bake,2))
      const m=source.material.clone()
      m.colorNode=source.material.colorNode
      m.vertexNode=vec4(attribute('bake','vec2').mul(vec2(2,-2)).add(vec2(-1,1)),.5,1)
      m.depthTest=m.depthWrite=false;m.blending=T.NoBlending;m.side=T.DoubleSide
      dome=new T.Mesh(g,m)
      dome.frustumCulled=false;dome.layers.set(LAYER);dome.scale.setScalar(37000)
      scene.add(dome)
    }
    dome.visible=true
    dome.position.copy(camera.position);dome.updateMatrixWorld(true)
    const to=target(w,h)
    clear(to);draw(dome,to,0,1,false)
    dome.visible=false
    const c=new Uint16Array(await renderer.readRenderTargetPixelsAsync(to,0,0,w,h)),light=new Float32Array(65536)
    for(let i=0;i<65536;i++)light[i]=T.DataUtils.fromHalfFloat(i)
    // The small one: averages, softened, as sqrt(c / (c + 1)).
    const W=256,H=128,X=w/W,Y=h/H,sum=new Float32Array(W*H*3)
    for(let y=0;y<h;y++)for(let x=0;x<w;x++)for(let k=0;k<3;k++)sum[((y/Y|0)*W+(x/X|0))*3+k]+=Math.min(4,light[c[(y*w+x)*4+k]])/(X*Y)
    const base=new Uint8Array(W*H*3)
    for(let y=0;y<H;y++)for(let x=0;x<W;x++)for(let k=0;k<3;k++){
      let v=0
      for(let j=-1;j<=1;j++)for(let i=-1;i<=1;i++)v+=sum[(Math.min(H-1,Math.max(0,y+j))*W+(x+i+W)%W)*3+k]*(2-Math.abs(i))*(2-Math.abs(j))/16
      base[(y*W+x)*3+k]=Math.round(255*Math.sqrt(v/(v+1)))
    }
    // What the console will see between its texels, and how much brighter each texel is than that.
    const rest=new Uint16Array(w*h*4)
    for(let y=0;y<h;y++){
      const v=(y+.5)/Y-.5,y0=Math.floor(v),b=v-y0,r0=Math.max(0,y0)*W,r1=Math.min(H-1,y0+1)*W
      for(let x=0;x<w;x++){
        const u=(x+.5)/X-.5,x0=Math.floor(u),a=u-x0,p=(x0+W)%W,q=(x0+1)%W
        for(let k=0;k<3;k++){
          const e=((base[(r0+p)*3+k]*(1-a)+base[(r0+q)*3+k]*a)*(1-b)+(base[(r1+p)*3+k]*(1-a)+base[(r1+q)*3+k]*a)*b)/255
          rest[(y*w+x)*4+k]=T.DataUtils.toHalfFloat(Math.min(100,light[c[(y*w+x)*4+k]]*(1-e*e)/Math.max(e*e,1e-5)))
        }
        rest[(y*w+x)*4+3]=0x3c00
      }
    }
    const up=device.createTexture({size:[w,h],format:'rgba16float',usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST})
    device.queue.writeTexture({texture:up},rest,{bytesPerRow:w*8},[w,h])
    const {bytes,levels,gain}=await compress(up,w,h,undefined,{dilate:0})
    up.destroy()
    return {w,h,W,H,base,bytes,levels,gain,rise:[-5,95,1.6]}
  }
  const baked={TSL,builtAt,builtLight,water,environment,sunshine,sheen,sky,ranges,range,piece,stand,target,flattened,compress,camera,LAYER}
  return Object.assign(baked,props(lab,baked))
}
export const base64=bytes=>{let s='';for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(s)}
window.base64=base64
