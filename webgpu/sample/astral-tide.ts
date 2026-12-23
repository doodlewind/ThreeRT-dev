// Astral Tide. Standalone Three.js r188 entry, including all geometry,
// lighting and animation. The same application can run in a browser.
import * as T from "three/webgpu";
import { attribute, Discard, Fn, instanceIndex, mix, normalView, output, pass, positionGeometry,
  positionLocal, uniform, uv, vec2, vec3, vec4 } from "three/tsl";
import { RectAreaLightTexturesLib } from "three/addons/lights/RectAreaLightTexturesLib.js";
import { bloom } from "three/addons/tsl/display/BloomNode.js";

const {PI,sin,cos,pow,sqrt,abs}=Math;
const TAU=PI*2;
let seed=1431;
function random(){ seed=(Math.imul(seed,1664525)+1013904223)>>>0; return seed/4294967296; }
const V=(x:number,y:number,z:number)=>new T.Vector3(x,y,z);
const hdr=(hex:number,power:number)=>new T.Color(hex).multiplyScalar(power);
const basic=(hex:number,power=1)=>new T.MeshBasicMaterial({color:hdr(hex,power),side:T.DoubleSide});

const renderer=new T.WebGPURenderer({antialias:false});
document.body.appendChild(renderer.domElement);
await renderer.init();
renderer.setSize(innerWidth,innerHeight);
renderer.toneMapping=T.ACESFilmicToneMapping;
renderer.toneMappingExposure=1.04;
T.RectAreaLightNode.setLTC(RectAreaLightTexturesLib.init());
const scene=new T.Scene();
scene.name="Astral Tide";
scene.background=new T.Color(0x010516);
const camera=new T.PerspectiveCamera(32.5,innerWidth/innerHeight,.1,120);
function frameStage(){
  camera.aspect=innerWidth/innerHeight;
  camera.fov=2*Math.atan(Math.tan(32.5*PI/360)*Math.max(1,16/9/camera.aspect))*180/PI;
  camera.updateProjectionMatrix();
}
frameStage();
const view=pass(scene,camera);
const color=view.getTextureNode();
const aura=bloom(color,.32,.43,.95);
const vignette=uv().sub(.5).length().pow(2).mul(.94).oneMinus();
const pipeline=new T.RenderPipeline(renderer,vec4(color.rgb.add(aura.rgb).mul(vignette),1));
const elapsed=uniform(0), pulse=uniform(0);
const whale=new T.Group();
whale.name="Migrating light";
scene.add(whale);
function mesh<G extends T.BufferGeometry,M extends T.Material>(
    parent:T.Object3D,name:string,g:G,m:M,x=0,y=0,z=0){
  const o=new T.Mesh(g,m);
  o.name=name;
  o.position.set(x,y,z);
  parent.add(o);
  return o;
}
function arc(parent:T.Object3D,name:string,points:T.Vector3[],radius:number,material:T.Material){
  return mesh(parent,name,new T.TubeGeometry(new T.CatmullRomCurve3(points),points.length*2,radius,5,false),material);
}
function ring(parent:T.Object3D,name:string,r:number,line:number,m:T.Material,x:number,y:number,z:number){
  return mesh(parent,name,new T.TorusGeometry(r,line,6,240),m,x,y,z);
}

// A warm occultation beyond a cold, moonlit ocean. Stars, the disc and
// its corona live in the scene so that rays from the water can find them.
const sky=new T.MeshBasicNodeMaterial();
const height=uv().y;
const center=vec2(.59,.49);
const dist=uv().sub(center).mul(vec2(1.9,1)).length();
sky.colorNode=mix(vec3(.007,.18,.27),vec3(.002,.004,.021),height.sub(.35).mul(4.7).saturate())
  .add(vec3(.024,.011,.115).mul(height.sub(.41).mul(19).sin().mul(.5).add(.5)))
  .add(vec3(1,.26,.09).mul(dist.mul(-9.6).exp()));
mesh(scene,"Night gradient",new T.PlaneGeometry(108,54),sky,0,7,-46);
const eclipse=new T.Group();
eclipse.position.set(5.1,4.94,-17);
scene.add(eclipse);
const moon=new T.MeshBasicNodeMaterial();
const disk=uv().sub(.5).mul(2);
const radial=disk.length();
moon.colorNode=mix(vec3(.037,.009,.079),vec3(.31,.052,.06),uv().y.oneMinus().pow(2))
  .add(vec3(4.8,1.45,.38).mul(radial.pow(35)));
mesh(eclipse,"Moon",new T.CircleGeometry(5.95,180),moon);
ring(eclipse,"Limb",5.968,.052,basic(0xffda99,6),0,0,0);
ring(eclipse,"Atmosphere",6.2,.018,basic(0xff6e23,2.1),0,0,-.01);
ring(eclipse,"Orbit",6.84,.017,basic(0xffca81,1.35),0,0,-.01);
const gold=basic(0xffbb60,2.9);
for(let i=0;i<5;i++){
  const r=6.68+.13*i;
  const a=TAU*(.053+.035*i);
  const band=mesh(eclipse,"Solar thread",new T.TorusGeometry(r,.018,5,90,.75+i*.17),gold,0,0,.08);
  band.rotation.z=a;
}

const stars=new T.InstancedMesh(new T.OctahedronGeometry(1),basic(0xffffff,1),1580);
stars.name="Star field";
const transform=new T.Matrix4();
for(let i=0;i<stars.count;i++){
  const size=.014+pow(random(),6)*.064;
  stars.setMatrixAt(i,transform.makeScale(size,size,size).setPosition((random()-.5)*63,random()*23,-30+random()*8));
  stars.setColorAt(i,hdr(random()>.42 ? 0x98ddff:0xffd5a1,.42+pow(random(),3)*3));
}
scene.add(stars);

// Three depth layers of irregular islands, with distant beacons.
for(let layer=0;layer<3;layer++){
  const count=178;
  const geo=new T.PlaneGeometry(1,1,count,1);
  const pos=geo.attributes.position;
  const z=-24+layer*5.28;
  for(let k=0;k<=count;k++){
    const edge=k/count-.5;
    const x=edge*56+Math.sign(edge)*Math.pow(abs(edge)*2,18)*18;
    const base=.72+.64*sin(x*.43+layer*3.98)+.21*cos(x*1.14+layer*2)+.15*sin(x*1.94);
    const y=(base+.39*random()+.2)*(.7+.09*abs(x-2))*(1.7-layer*.52);
    pos.setXYZ(k,x,Math.max(.12,y),z);
    pos.setXYZ(k+count+1,x,-1.5,z);
  }
  const m=new T.MeshBasicNodeMaterial({side:T.DoubleSide});
  const valley=uv().x.sub(.57).abs().mul(-9).exp();
  const mist=uv().y.oneMinus().mul(.3).add(.6);
  m.colorNode=vec3(.007,.042,.098).add(vec3(.56,.07,.04).mul(valley)).mul(mist).mul([1.65,.76,.28][layer]);
  mesh(scene,"Mountain range",geo,m);
}
const lights=new T.InstancedMesh(new T.SphereGeometry(1,6,4),basic(0xffffff),260);
lights.name="Distant shoreline";
for(let i=0;i<lights.count;i++){
  const x=(random()-.5)*38;
  const r=.011+random()*.023;
  lights.setMatrixAt(i,transform.makeScale(r,r*(1+random()*2.8),r).setPosition(x,
    .085+random()*.21+.07*sin(x*2.1),-12.8+.04*sin(x*.72)));
  lights.setColorAt(i,hdr(random()<.9 ? 0xffa665 : 0x57faff,1.45+random()*2));
}
scene.add(lights);

// Water normals come from a continuous height field with longer swells
// running across the frame and fine ripples in the reflected highlights.
const waterGeo=new T.PlaneGeometry(68,52,220,224);
waterGeo.rotateX(-PI/2);
const wp=waterGeo.attributes.position;
for(let i=0;i<wp.count;i++){
  const x=wp.getX(i),z=wp.getZ(i);
  wp.setY(i, .0059*sin(x*.8+z*1.7)+.0022*sin(z*4.7+1.6*cos(x*1.4))+
    .0014*sin(8.85*z+sin(.97*x)*3)+.0016*sin(2.92*x-2.62*z)+.0011*cos(3.7*x+4.6*z));
}
waterGeo.computeVertexNormals();
const waterMat=new T.MeshStandardMaterial({color:0xa5deef,roughness:.032,metalness:.98});
const water=mesh(scene,"Night tide",waterGeo,waterMat,0,0,-2);
water.receiveShadow=true;
const key=new T.RectAreaLight(0x85ffff,2.85,9,3.5);
key.position.set(-3,9,4);
key.lookAt(-1,4,0);
const rim=new T.DirectionalLight(0xffb372,2.4);
rim.position.set(6,3,-5);
const fill=new T.HemisphereLight(0xa4dcff,0x125087,.38);
scene.add(key,rim,fill);

// Parameterized cross-sections form the head, barrel, peduncle and
// flukes. The same traveling wave bends the skin, fins and tracer ribs.
const bend=Fn(()=>{
  const p=positionLocal;
  const k=p.x.add(2.8).div(10).saturate();
  const phase=elapsed.mul(1.34).sub(k.mul(4.1));
  return p.add(vec3(0,phase.sin().mul(k.pow(2)).mul(1.08),phase.cos().mul(k).mul(.36)));
});
const bendNode=bend();
const sections=[
  [0,-.03,.04,.06],[.012,-.12,.48,.7],[.078,-.12,1.02,1.41],[.18,-.09,1.34,1.79],
  [.29,.02,1.47,1.88],[.415,.05,1.42,1.67],[.56,-.14,1.11,1.24],[.695,-.38,.76,.83],
  [.79,-.47,.47,.48],[.89,-.16,.33,.3],[1,.68,.20,.24],
];
function profile(t:number){
  let j=1;
  while(j<sections.length-1 && t>sections[j][0])j++;
  const a=sections[j-1],b=sections[j],p=sections[Math.max(0,j-2)],q=sections[Math.min(j+1,sections.length-1)];
  const step=b[0]-a[0],s=(t-a[0])/step;
  return [1,2,3].map(k=>a[k]+(b[k]-a[k])*s*s*(3-2*s)+step*s*(s-1)*
    ((s-1)*(b[k]-p[k])/(b[0]-p[0])+s*(q[k]-a[k])/(q[0]-a[0])));
}
function bodyPoint(t:number,a:number,scale=1){
  const [y,ry,rz]=profile(t);
  const flutes=Math.max(0,-cos(a))*Math.max(0,1-t*1.7)*.024*cos(a*32);
  const r=scale*(1+flutes);
  return V(t*13.7-6.86,y+ry*cos(a)*r,rz*sin(a)*r);
}
function surface(rows:number,cols:number,point:(s:number,t:number)=>T.Vector3){
  const g=new T.PlaneGeometry(1,1,rows,cols);
  const p=g.attributes.position,st=g.attributes.uv;
  for(let i=0;i<p.count;i++){
    const a=point(st.getX(i),st.getY(i));
    p.setXYZ(i,a.x,a.y,a.z);
  }
  g.computeVertexNormals();
  return g;
}
const skin=new T.MeshStandardNodeMaterial({roughness:.37,metalness:.31,side:T.DoubleSide});
skin.positionNode=bendNode;
const u=uv().x,v=uv().y;
const lightBelly=v.mul(TAU).cos().negate().smoothstep(.17,.63);
const pleats=v.mul(TAU*32).add(u.mul(5)).cos().mul(.5).add(.5).pow(3);
const wave=u.mul(7).sub(elapsed.mul(.48)).sin().mul(.5).add(.5);
const deep=mix(vec3(.001,.016,.075),vec3(.004,.24,.42),wave.mul(.48).add(.22));
skin.colorNode=mix(deep,vec3(.35,.79,.9),lightBelly.mul(pleats.mul(.30).add(.65)));
const shine=normalView.z.abs().oneMinus().saturate().pow(2.6);
skin.emissiveNode=vec3(.008,.56,.85).mul(shine.mul(2.2).add(.035))
  .add(vec3(.17,.94,1).mul(pleats.mul(lightBelly).mul(.47)));
skin.outputNode=vec4(output.rgb.mul(vec3(.85,1,1.1)),output.a);
const body=mesh(whale,"Rorqual",surface(100,80,(s,t)=>bodyPoint(s,t*TAU)),skin);
body.frustumCulled=false;

const lattice=new T.MeshBasicNodeMaterial({wireframe:true,side:T.DoubleSide});
lattice.positionNode=bendNode;
const running=u.mul(16).sub(elapsed.mul(1.2)).sin().mul(.5).add(.5).pow(8);
lattice.colorNode=mix(vec3(.007,.2,.43),vec3(.29,1.6,2.58),running.mul(.36).add(pulse.mul(.55)));
mesh(whale,"Illuminated ribs",surface(41,28,(s,t)=>bodyPoint(s,t*TAU,1.026)),lattice);

const finMat=new T.MeshStandardNodeMaterial({roughness:.28,metalness:.22,side:T.DoubleSide});
finMat.positionNode=bendNode;
finMat.colorNode=mix(vec3(.002,.024,.12),vec3(.012,.48,.54),u);
finMat.emissiveNode=vec3(.012,.46,.67).mul(v.mul(PI).sin().pow(6).mul(.7).add(.035));
function blade(name:string,point:(s:number,t:number)=>T.Vector3){
  const o=mesh(whale,name,surface(36,24,point),finMat);
  o.frustumCulled=false;
  const grid=surface(15,12,point);
  const pos=grid.attributes.position,normal=grid.attributes.normal;
  for(let i=0;i<pos.count;i++){
    const p=new T.Vector3().fromBufferAttribute(pos,i);
    const n=new T.Vector3().fromBufferAttribute(normal,i);
    const opposite=point(grid.attributes.uv.getX(i),grid.attributes.uv.getY(i)+.5);
    p.addScaledVector(n,Math.sign(n.dot(p.clone().sub(opposite)))*.026);
    pos.setXYZ(i,p.x,p.y,p.z);
  }
  mesh(whale,name+" veins",grid,lattice).frustumCulled=false;
}
for(const sign of [-1,1]){
  blade("Fluke",(s,t)=>{
    const a=t*TAU;
    const chord=(.54+sin(s*PI)*.88)*pow(1-s,.44);
    const x=6.98+.91*s+1.26*s*s+chord*cos(a);
    const z=1.7*s*sign;
    return V(x,.58+2.42*s*sign+.58*s*s+.15*sin(a)*(1-s),z-.23*sign*sin(a)*(1-s));
  });
  blade("Pectoral fin",(s,t)=>{
    const a=t*TAU;
    const x=-2.68+s*(1.87+1.66*s)+(.93+.15*sin(PI*s))*sqrt(1-s)*cos(a);
    const z=sign*(1.27+3.25*s-.52*s*s);
    return V(x,-.32-2.38*s+.68*s*s+.18*sin(a)*(1-s)+.33*cos(a)*(1-s),z);
  });
}
blade("Dorsal fin",(s,t)=>V(1.74+1.46*s+.72*pow(1-s,1.7)*cos(t*TAU),
  .65+.83*s,.18*pow(1-s,.6)*sin(t*TAU)));

// The mouth and eye sit on the actual curved surface of the head.
for(const side of [1,-1]){
  const jaw=Array.from({length:49},(_,i)=>{
    const t=.004+i*.00475;
    const a=side*(1.33+.54*pow(i/48,.78)+.04*sin(i/48*PI));
    return bodyPoint(t,a,1.013);
  });
  arc(whale,"Jaw",jaw,.035,basic(0x00081a));
  arc(whale,"Lower lip",jaw.map(p=>p.clone().add(V(0,-.054,.002*side))),.018,basic(0x62f8ff,1.9));
  const eye=bodyPoint(.251,side*1.7,1.012);
  const base=mesh(whale,"Eye",new T.SphereGeometry(.145,24,14),basic(0x00051c),eye.x,eye.y,eye.z);
  base.scale.z=.44;
  ring(whale,"Gold iris",.087,.017,basic(0xffc16b,4.8),eye.x,eye.y,eye.z+.052*side);
  mesh(whale,"Eye light",new T.SphereGeometry(.026,12,8),basic(0xffeed1,6),eye.x-.03,eye.y+.035,eye.z+.07*side);
}

// Small lights on the skin. They follow the same wave as the underlying mesh.
const flecks = new T.MeshBasicNodeMaterial();
flecks.positionNode=bendNode;
flecks.colorNode=vec3(1.2,3.1,3.5);
const spots=new T.InstancedMesh(new T.OctahedronGeometry(1),flecks,460);
spots.name="Luminescent marks";
for(let i=0;i<spots.count;i++){
  const a=(random()<.5?1:-1)*(.26+random()*1.4);
  const p=bodyPoint(.04+random()*.81,a,1.018);
  const r=.011+.025*pow(random(),2);
  spots.setMatrixAt(i,transform.makeScale(r*1.7,r*.8,r).setPosition(p));
}
whale.add(spots);

// A shoal is a single InstancedMesh. Fin and body read the same initial
// pose and per-fish attributes, then apply different position programs.
const fishGeometry=new T.BufferGeometry();
fishGeometry.setAttribute("position",new T.Float32BufferAttribute([
  -.76,0,0, -.24,.19,0, .36,.066,0, .36,-.046,0, -.27,-.155,0, -.17,0,.11,
  .74,.24,0, .58,0,0, .74,-.24,0, -.06,.31,0, .21,.08,0,
],3));
fishGeometry.setIndex([
  0,5,1, 5,2,1, 5,3,2, 5,4,3, 0,4,5,
  2,3,6, 3,7,6, 3,8,7, 9,1,10,
]);
fishGeometry.addGroup(0,15,0);
fishGeometry.addGroup(15,12,1);
fishGeometry.computeVertexNormals();
const goldfish=new T.MeshBasicNodeMaterial({side:T.DoubleSide});
const fins=new T.MeshBasicNodeMaterial({side:T.DoubleSide});
const drift=attribute("drift","float");
const beat=instanceIndex.toFloat().mul(2.4).add(drift).add(elapsed.mul(2.1));
const swim=positionLocal.add(vec3(beat.mul(.42).sin().mul(.44),beat.sin().mul(.115),beat.cos().mul(.26)));
goldfish.positionNode=swim;
const flutter=positionGeometry.x.sub(.36).max(0).mul(beat.mul(3).sin());
fins.positionNode=swim.add(vec3(0,flutter.mul(.112),flutter.mul(.21)));
goldfish.colorNode=mix(vec3(.87,.19,.02),vec3(3.6,1.98,.63),normalView.y.mul(.43).add(.55));
fins.colorNode=vec3(1,.28,.035);
const shoal=new T.InstancedMesh(fishGeometry,[goldfish,fins],78);
shoal.name="Sunfish";
shoal.frustumCulled=false;
const currents=new Float32Array(shoal.count);
for(let i=0;i<shoal.count;i++){
  const left=i<34,s=left?i/34:(i-34)/44;
  const x=left?-12.6+7.6*s:2.8+11.8*s;
  const depth=-3.1+random()*5.1;
  const y=left?4.2-3.42*sin(s*1.56):1.19+4.2*s*s;
  const spread=(random()-.5)*(1.44-.64*s);
  const size=(.084+.19*pow(random(),2))*(1+.099*depth);
  const slope=left?-.64*cos(s*1.56):.72*s;
  transform.makeRotationZ(slope+(random()-.5)*.41).scale(V(size,size,size));
  shoal.setMatrixAt(i,transform.setPosition(x,y+spread,depth));
  currents[i]=random()*TAU;
}
fishGeometry.setAttribute("drift",new T.InstancedBufferAttribute(currents,1));
scene.add(shoal);

// Starbursts are transparent, world-space cards with a fragment cutout.
// Screen blending lets the halo brighten both sky and water highlights.
const glint=new T.MeshBasicNodeMaterial({transparent:true,depthWrite:false,
  blending:T.CustomBlending,blendSrc:T.OneFactor,blendDst:T.OneMinusSrcColorFactor});
glint.fragmentNode=Fn(()=>{
  const p=uv().sub(.5).mul(2).abs();
  const d=p.length();
  Discard(d.greaterThan(1));
  const cross=p.x.min(p.y).mul(-32).exp().mul(d.oneMinus().pow(2));
  const flash=cross.add(d.mul(-6).exp()).mul(elapsed.mul(2).sin().mul(.24).add(.75));
  return vec4(vec3(1,.56,.193).mul(flash),flash.saturate());
})();
const sparks=new T.InstancedMesh(new T.PlaneGeometry(),glint,127);
sparks.name="Sparks";
for(let i=0;i<sparks.count;i++){
  const s=i/sparks.count;
  const size=.038+.42*pow(random(),5);
  const x=(s-.5)*23;
  const y=1.8+1.14*sin(.51*x)+.32*cos(1.14*x)+random()*1.2;
  sparks.setMatrixAt(i,transform.makeScale(size,size*1.4,size).setPosition(x,y,2.62+random()*2.9));
}
scene.add(sparks);

let frame=0,paused=false,orbit=0,angle=0,flash=-150;
function update(){
  const t=frame/60;
  elapsed.value=t;
  pulse.value=Math.exp(-Math.pow((frame-flash-20)/25,2));
  whale.position.set(-.65,3.42+.265*sin(t*1.34),0);
  whale.rotation.set(.13*sin(t*.55),.22+.12*sin(t*.28),.015+.044*sin(t*.65));
  eclipse.rotation.z=-t*.042;
  water.position.z=-2+.27*sin(t*.92);
  shoal.position.x=-.83*sin(t*.515);
  sparks.position.y=.26*sin(t*.71);
  const yaw=orbit+.085*sin(t*.35);
  const radius=angle===1?15.3:angle===2?19.8:27.35;
  camera.position.set(sin(yaw)*radius,angle===1?4.9:angle===2?1.6:3.19,cos(yaw)*radius);
  camera.lookAt(angle===1?-3.7:0,angle===1?3.55:angle===2?.49:1.38,0);
}
window.addEventListener("keydown",e=>{
  if(e.code==="ArrowRight")orbit=Math.min(.31,orbit+.055);
  if(e.code==="ArrowLeft")orbit=Math.max(-.31,orbit-.055);
  if(e.repeat)return;
  if(e.code==="KeyP")paused=!paused;
  if(e.code==="KeyR"){orbit=0;frame=0;flash=-150;angle=0}
  if(e.code==="Space"){flash=frame;paused=false}
  if(e.code.startsWith("Digit"))angle=Math.max(0,Math.min(2,Number(e.code.slice(-1))-1));
});
window.addEventListener("resize",()=>{
  renderer.setSize(innerWidth,innerHeight);
  frameStage();
});
update();
await view.compileAsync(renderer);
await renderer.setAnimationLoop(()=>{
  update();
  pipeline.render();
  if(!paused)frame++;
});
