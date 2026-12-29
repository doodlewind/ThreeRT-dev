// The hill in Three.js: ground in tiles along the way, blocks and stones on it, a sky, and the ball.
import * as T from 'three/webgpu'
import {attribute,color,mix,positionWorld,positionLocal,smoothstep,sin,fract,vec3,uv,step,normalize,float,normalWorld,mx_noise_float} from 'three/tsl'
import {LENGTH,TILE,WIDTH,way,land,chance} from './way.js'

export const SUN=new T.Vector3(.55,.6,-.58).normalize()
export async function scene(canvas,w,h){
  const renderer=new T.WebGPURenderer({canvas,antialias:true}),scene=new T.Scene()
  renderer.setSize(w,h,false)
  renderer.toneMapping=T.ACESFilmicToneMapping
  renderer.shadowMap.enabled=true
  await renderer.init()
  const sun=new T.DirectionalLight(0xfff0d8,4),sky=new T.HemisphereLight(0x9cc4ee,0x4f5a30,1.5)
  sun.castShadow=true;sun.shadow.mapSize.set(2048,2048);sun.shadow.bias=-.0005
  Object.assign(sun.shadow.camera,{left:-70,right:70,top:70,bottom:-70,near:1,far:300})
  scene.add(sun,sun.target,sky)

  const road=new T.MeshStandardNodeMaterial({roughness:.95})
  const [across,along]=[uv().x,uv().y]
  road.colorNode=mix(color(0x4a4640),color(0xe8dcc0),step(across.abs().sub(3.55).abs(),.12).max(step(across.abs(),.1).mul(step(fract(along.div(6)),.5)))).mul(mx_noise_float(positionWorld.mul(9)).mul(.09).add(1))
  const grass=new T.MeshStandardNodeMaterial({roughness:1})
  const steep=float(1).sub(smoothstep(.82,.95,normalWorld.y)),patches=mx_noise_float(vec3(uv().mul(.07),1)).add(mx_noise_float(vec3(uv().mul(.9),2)).mul(.35))
  grass.colorNode=mix(mix(color(0x44702c),color(0x86963f),patches.add(.5).clamp(0,1)),color(0x7d7263),steep)

  const cols=[];for(let i=-24;i<=24;i++){const t=i/24;cols.push(Math.sign(t)*(WIDTH+Math.abs(t)**2.4*176-(Math.abs(i)<1?WIDTH:0)))}
  const spread=[...new Set([...cols.filter(c=>c<0),...cols.filter(c=>c>0)])].sort((a,b)=>a-b)
  function strip(list,rows,from,height,material){
    const p=[],q=[],index=[],n=list.length
    for(let k=0;k<=rows;k++)for(const c of list){const s=from+k*TILE/rows;p.push(way(s).x+c,height(c,s),-k*TILE/rows);q.push(c,s)}
    for(let k=0;k<rows;k++)for(let i=1;i<n;i++){const a=k*n+i-1;index.push(a,a+1,a+n,a+1,a+n+1,a+n)}
    const g=new T.BufferGeometry()
    g.setAttribute('position',new T.Float32BufferAttribute(p,3));g.setAttribute('uv',new T.Float32BufferAttribute(q,2));g.setIndex(index);g.computeVertexNormals()
    const m=new T.Mesh(g,material);m.receiveShadow=true
    return m
  }
  const block=new T.BoxGeometry(1,1,1),stone=new T.IcosahedronGeometry(.6,3)
  for(let i=0,p=stone.attributes.position,v=new T.Vector3();i<p.count;i++){v.fromBufferAttribute(p,i);v.multiplyScalar(1+.25*Math.sin(v.x*7+1)*Math.sin(v.y*6)*Math.sin(v.z*5+2));p.setXYZ(i,v.x,v.y*.7,v.z)}
  stone.computeVertexNormals()
  const paint=new T.MeshStandardNodeMaterial({roughness:.7}),rock=new T.MeshStandardNodeMaterial({roughness:.95})
  paint.colorNode=vec3(1);rock.colorNode=mix(color(0x6e675c),color(0xa89f8c),mx_noise_float(positionLocal.mul(4)).add(.5).clamp(0,1))
  const kinds=[{name:'block',geometry:block,material:paint,tint:true},{name:'stone',geometry:stone,material:rock}]
  const tiles=[],m=new T.Matrix4(),q=new T.Quaternion(),up=new T.Vector3(0,1,0)
  for(let id=0;id<LENGTH/TILE;id++){
    const group=new T.Group(),from=id*TILE
    const items=kinds.map((kind,k)=>{
      const count=k?70:26,values=new Float32Array(count*20)
      for(let i=0;i<count;i++){
        const r=n=>chance(id*977+k*131+i*17+n),s=from+r(1)*TILE,side=r(2)<.5?-1:1,c=side*(WIDTH+1.2+r(3)**2*(k?60:16)),size=k?.5+2*r(4):.8+1.6*r(4),tall=k?1:1+2*r(5)
        m.compose(new T.Vector3(way(s).x+c,land(c,s)+(k?.1:size*tall/2-.2),from-s),q.setFromAxisAngle(up,r(6)*6.3),new T.Vector3(size,size*tall,size))
        values.set(m.elements,20*i)
        const tone=new T.Color().setHSL([.03,.09,.55,.13][Math.floor(r(7)*4)],.6,.5);values.set([tone.r,tone.g,tone.b,0],20*i+16)
      }
      const mesh=new T.InstancedMesh(kind.geometry,kind.material,count)
      for(let i=0;i<count;i++){mesh.instanceMatrix.array.set(values.subarray(20*i,20*i+16),16*i);if(kind.tint)mesh.setColorAt(i,new T.Color(...values.subarray(20*i+16,20*i+19)))}
      mesh.castShadow=mesh.receiveShadow=true;mesh.frustumCulled=false
      group.add(mesh)
      return {kind,values}
    })
    const tile={id,group,items,road:strip([-WIDTH,-2,0,2,WIDTH],180,from,(c,s)=>way(s).h,road),ground:strip(spread,120,from,land,grass)}
    group.add(tile.road,tile.ground);scene.add(group);tiles.push(tile)
  }

  const dome=new T.Mesh(new T.SphereGeometry(1,64,32),new T.MeshBasicNodeMaterial({side:T.BackSide,depthWrite:false,fog:false})),way_=normalize(positionLocal)
  const cloud=smoothstep(.05,.5,mx_noise_float(vec3(way_.xz.div(way_.y.max(.05).add(.12)).mul(1.4),3))).mul(smoothstep(.02,.25,way_.y))
  dome.material.colorNode=mix(mix(color(0xcfe0ec),color(0x3f7fca),way_.y.max(0).pow(.55)),color(0xffffff),cloud.mul(.75)).add(color(0xffe2b0).mul(way_.dot(vec3(...SUN.toArray())).max(0).pow(600).mul(18)))
  dome.scale.setScalar(4000);dome.renderOrder=-1;dome.frustumCulled=false;scene.add(dome)

  const ball=new T.Group(),skin=new T.MeshStandardNodeMaterial({roughness:.35}),core=new T.Mesh(new T.SphereGeometry(.5,48,32),skin)
  skin.colorNode=mix(color(0xd8402a),color(0xf6efe0),step(sin(attribute('uv').x.mul(Math.PI*2*4)),0))
  core.castShadow=true;ball.add(core);scene.add(ball)

  const around=new T.CubeRenderTarget(128,{type:T.HalfFloatType}),eye=new T.CubeCamera(.5,5000,around)
  scene.add(eye)
  return {
    renderer,scene,tiles,ball,core,dome,around,sun,
    /** All of it as it is for one who is at `s`: the way ahead is there, and the end of it before its beginning. */
    place(s){
      for(const t of tiles){let at=t.id*TILE-s;at-=LENGTH*Math.round(at/LENGTH);t.group.position.z=-at}
      const {h,x}=way(s)
      sun.target.position.set(x,h,-20);sun.position.copy(sun.target.position).addScaledVector(SUN,150);sun.target.updateMatrixWorld()
      dome.position.set(x,h,0)
    },
    reflect(s){const {x,h}=way(s);ball.visible=false;eye.position.set(x,h+1.2,0);eye.update(renderer,scene);ball.visible=true},
  }
}
