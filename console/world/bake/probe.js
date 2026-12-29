// The light that leaves single points of many copies of a shape, by the game's own materials: every vertex of every
// copy is a texel of one picture. A texel looks at a small patch around its vertex, so that a texture gives its mean.
import * as T from 'three/webgpu'
import {attribute,float,instanceIndex,vec4,floor,mod} from 'three/tsl'
const W=2048,H=2048
export function prober(world,camera,LAYER){
  const {scene,renderer}=world,to=new T.RenderTarget(W,H,{type:T.HalfFloatType,depthBuffer:false,generateMipmaps:false})
  const materials=new Map(),half=new Float32Array(65536)
  for(let i=0;i<65536;i++)half[i]=T.DataUtils.fromHalfFloat(i)
  function probed(material,as=''){
    const key=material.uuid+as
    if(materials.has(key))return materials.get(key)
    const m=material.clone()
    for(const k of ['colorNode','outputNode','emissiveNode','roughnessNode','normalNode','metalnessNode'])if(material[k])m[k]=material[k]
    m.positionNode=material.positionNode
    m.opacityNode=float(1);m.receiverNode=null;m.alphaTest=0;m.map=null
    // Which texel: the vertex, and how many each copy has before it.
    const slot=attribute('slot','vec4'),n=slot.x.add(float(instanceIndex).mul(slot.w)).add(attribute('start','float'))
    const x=mod(n,W).add(slot.y),y=floor(n.div(W)).add(slot.z)
    m.vertexNode=vec4(x.mul(2/W).sub(1),float(1).sub(y.mul(2/H)),.5,1)
    m.depthTest=m.depthWrite=false;m.blending=T.NoBlending;m.side=T.FrontSide
    materials.set(key,m)
    return m
  }
  // Four corners for each vertex. `patch(i)` gives two half axes for the place and the half size in uv, or a whole uv box.
  function quads(attributes,count,patch,instanced){
    const g=instanced?new T.InstancedBufferGeometry():new T.BufferGeometry()
    const list=Object.entries(attributes),stride=list.reduce((n,[,a])=>n+a.itemSize,5),data=new Float32Array(stride*count*4),buffer=new T.InterleavedBuffer(data,stride)
    const index=[]
    for(let i=0;i<count;i++){
      const {a,b,uv}=patch(i)
      for(let c=0;c<4;c++){
        const u=c&1,v=c>>1,row=(4*i+c)*stride
        let at=0
        for(const [name,s] of list){
          for(let k=0;k<s.itemSize;k++){
            let x=s.getComponent(i,k)
            if(name==='position'&&a)x+=(u*2-1)*a[k]+(v*2-1)*b[k]
            if(name==='uv'&&uv)x=uv[k]+(k?v:u)*uv[2+k]
            data[row+at+k]=x
          }
          at+=s.itemSize
        }
        data.set([i,u,v,count,0],row+at)
      }
      index.push(4*i,4*i+2,4*i+1,4*i+1,4*i+2,4*i+3)
    }
    let at=0
    for(const [name,s] of list){g.setAttribute(name,new T.InterleavedBufferAttribute(buffer,s.itemSize,at));at+=s.itemSize}
    g.setAttribute('slot',new T.InterleavedBufferAttribute(buffer,4,at))
    g.setAttribute('start',new T.InterleavedBufferAttribute(buffer,1,at+4))
    g.setIndex(index)
    return {g,start(n){for(let i=0;i<count*4;i++)data[i*stride+stride-1]=n;buffer.needsUpdate=true}}
  }
  // jobs: {mesh, vertices, copies}. Calls back with a reader of colours for each.
  async function run(jobs){
    let n=0,batch=[]
    const flush=async()=>{
      if(!batch.length)return
      const auto=renderer.autoClear,hook=scene.onBeforeRender
      renderer.autoClear=false;scene.onBeforeRender=()=>{}
      renderer.setRenderTarget(to);renderer.clear()
      renderer.updateFrame(1/24);renderer.render(scene,camera)
      renderer.setRenderTarget(null)
      scene.onBeforeRender=hook;renderer.autoClear=auto
      const rows=Math.min(H,Math.ceil(n/W))
      const texels=new Uint16Array(await renderer.readRenderTargetPixelsAsync(to,0,0,W,rows))
      const wide=texels.length/rows/4
      for(const j of batch){
        j.light=new Float32Array(j.vertices*j.copies*3)
        for(let i=0;i<j.vertices*j.copies;i++){
          const p=j.at+i,o=(Math.floor(p/W)*wide+p%W)*4
          for(let k=0;k<3;k++)j.light[3*i+k]=half[texels[o+k]]
        }
        j.mesh.removeFromParent();j.dispose()
      }
      n=0;batch=[]
    }
    for(const j of jobs){
      const size=j.vertices*j.copies
      if(size>W*H)throw Error('too many vertices for one picture')
      if(n+size>W*H)await flush()
      j.at=n;j.start(n);n+=size
      j.mesh.frustumCulled=false;j.mesh.layers.set(LAYER)
      scene.add(j.mesh);batch.push(j)
    }
    await flush()
    return jobs
  }
  return {probed,quads,run}
}
