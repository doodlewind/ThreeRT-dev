// Prism Wing. A standalone Three.js r188 scene. Each wing is a skinned
// membrane with two targets and RGBA morphs. No renderer-specific callbacks.
import * as T from "three/webgpu";
import { pass, uv, vec4 } from "three/tsl";
import { bloom } from "three/addons/tsl/display/BloomNode.js";

const {PI,sin,cos,abs,exp,pow,sqrt}=Math;
const tau=2*PI;
const V=(x=0,y=0,z=0)=>new T.Vector3(x,y,z);
const ink=(hex:number,gain=1)=>new T.Color(hex).multiplyScalar(gain);
const glow=(hex:number,gain=1)=>new T.MeshBasicMaterial({color:ink(hex,gain),side:T.DoubleSide});
const clamp=(x:number)=>Math.max(0,Math.min(1,x));
let seed=923;
function random(){ seed=(Math.imul(seed,1664525)+1013904223)>>>0; return seed/4294967296; }
const renderer=new T.WebGPURenderer({antialias:false});
document.body.appendChild(renderer.domElement);
await renderer.init();
renderer.toneMapping=T.ACESFilmicToneMapping;
renderer.toneMappingExposure=1;
const scene=new T.Scene();
scene.background=ink(0x020413);
const camera=new T.PerspectiveCamera(38,1,.08,105);
function resize(){
  renderer.setSize(innerWidth,innerHeight);
  camera.aspect=innerWidth/innerHeight;
  camera.fov=2*Math.atan(Math.tan(19*PI/180)*Math.max(1,1.67/camera.aspect))*180/PI;
  camera.updateProjectionMatrix();
}
resize();
const view=pass(scene,camera);
const hdr=view.getTextureNode();
const aura=bloom(hdr,.33,.54,.85);
const vignette=uv().sub(.5).length().pow(2).mul(.96).oneMinus();
const pipeline=new T.RenderPipeline(renderer,vec4(hdr.rgb.add(aura.rgb).mul(vignette),1));

const body=new T.Group();
scene.add(body);
function mesh(parent:T.Object3D,g:T.BufferGeometry,m:T.Material,x=0,y=0,z=0){
  const o=new T.Mesh(g,m);
  o.position.set(x,y,z);parent.add(o);return o;
}
const gold=glow(0xffb24b,2.36);
const white=glow(0xffefbf,4.3);
const bright=glow(0x9dfbff,3.8);
const metal=new T.MeshStandardMaterial({color:0x162545,metalness:.8,roughness:.22});
const light=new T.DirectionalLight(0xffddad,2.2);
light.position.set(-3,6,4);
scene.add(light,new T.HemisphereLight(0xb8ddff,0x533cbe,1.8));
function thread(parent:T.Object3D,points:T.Vector3[],radius:number,material:T.Material){
  return mesh(parent,new T.TubeGeometry(new T.CatmullRomCurve3(points),30,radius,6),material);
}
const bead=new T.SphereGeometry(1,18,12);
for (let i=0;i<11;i++){
  const y=.36-.127*i, radius=.13-.008*i+.025*sin(1+i*.32);
  mesh(body,bead,metal,0,y,.08).scale.set(radius,.19,radius*.9);
  mesh(body,new T.TorusGeometry(radius*.91,.009,5,24),gold,0,y-.06,.08).rotation.x=PI*.5;
}
mesh(body,bead,metal,0,.55,.105).scale.set(.163,.155,.13);
mesh(body,bead,bright,0,.28,.234).scale.set(.047,.16,.044);
for(const side of [-1,1]){
  mesh(body,bead,gold,.10*side,.59,.186).scale.set(.048,.062,.036);
  const antenna=[V(.07,.62,.09),V(.13,.88,.19),V(.35,1.15,.22),V(.55,1.23,.2),V(.65,1.2,.16)];
  thread(body,antenna.map(p=>p.clone().multiply(V(side,1,1))),.009,gold);
  mesh(body,bead,white,.65*side,1.2,.16).scale.setScalar(.029);
  for(const y of [.21,.03,-.15]){
    thread(body,[V(0,y,.12),V(.26*side,y-.07,.3),V(.33*side,y-.34,.25),V(.54*side,y-.5,.18)],.01,gold);
  }
}

// Fine branching veins are a static albedo pattern. Animated pigment,
// wing-tip notches and the openings between cells live on the vertices.
function membrane(hind:boolean) {
  const size=512, pixels=new Uint8Array(size*size*4);
  for(let j=0;j<size;j++)for(let i=0;i<size;i++) {
    const u=i/size, v=j/size, k=4*(j*size+i);
    const lateral=u*(hind?10:13)+.12*sin(v*4.2+9*u)+.13*sin(u*14)*v;
    const cell=abs(sin(PI*lateral));
    const scallop=.015*cell*cell;
    const iris=Math.hypot((u-(hind?.59:.54))*(hind?1.28:1.75),v-.688);
    const rings=clamp((abs(iris-.103)-.0025)*280)*clamp((abs(iris-.046)-.004)*300);
    const vein=clamp((cell*v-.043)*28);
    const rib=abs(v-.60-.10*sin(u*4)-.024*cell);
    const edge=abs(v-.906-scallop);
    const tip=abs(v-.80-.018*cos(u*15)-scallop);
    const line=clamp((Math.min(rib,edge,tip)-.004)*130);
    const filigree=.88+.11*cos(210*v+31*u)+.07*cos(142*u-21*v);
    const dot=pow(cell,8)*exp(-pow((v-.856-scallop)*82,2));
    const value=v>.979 ? .9 : (.022+vein*(.028+.94*line)*filigree)*rings;
    pixels[k]=255*clamp(value+dot*.9);
    pixels[k+1]=255*clamp(value+dot*.72);
    pixels[k+2]=255*clamp(value+.08*dot);
    pixels[k+3]=v>.91 && v<.955 && abs(sin(PI*lateral))>.93 ? 0:255;
  }
  const map=new T.DataTexture(pixels,size,size);
  map.magFilter=T.LinearFilter;
  map.minFilter=T.LinearMipmapLinearFilter;
  map.generateMipmaps=true;map.needsUpdate=true;
  return new T.MeshBasicMaterial({map,vertexColors:true,alphaTest:.48,side:T.DoubleSide});
}
const membranes=[membrane(false),membrane(true)];
const frames:number[][][]=[
  [[0,.4],[.12,1.26],[.26,2.67],[.36,4.22],[.425,4.89],[.49,4.9],[.61,4.28],[.76,3.77],[.9,3.03],[1,1.19]],
  [[0,2.73],[.14,3.29],[.28,3.21],[.37,3.06],[.42,3.5],[.47,2.83],[.59,2.38],[.76,1.87],[.92,1.16],[1,.46]]
];
function radius(u:number,hind:boolean) {
  const keys=frames[Number(hind)];
  let i=1;
  while(i<keys.length-1 && u>keys[i][0])i++;
  const [a,r]=keys[i-1],[b,s]=keys[i];
  const t=(u-a)/(b-a);
  return r+(s-r)*t-.055*(1-cos(tau*u*(hind?10:13)));
}
function pigment(u:number,v:number,hind:boolean,warm:boolean) {
  const inner=warm?0xd70a54:0x671dc9;
  const centre=warm?0xff3717:0x003ff9;
  const outer=warm?0xffac0f:0x00c9ed;
  const c=ink(inner,.75).lerp(ink(centre,1.2),clamp(v*2.2))
    .lerp(ink(outer,1.75),clamp((v-.28)*1.8));
  const wave=.38+.62*pow(.5+.5*cos(7*u+v*5),2);
  c.multiplyScalar((.4+.6*v)*wave);
  const d=Math.hypot((u-(hind?.59:.54))*(hind?1.28:1.75),v-.688);
  if(d<.19) {
    c.lerp(ink(0x050e29),clamp((.164-d)*20));
    c.add(ink(0xffaa30,2*exp(-pow((d-.117)*79,2))));
    c.add(ink(warm?0xff1656:0x006bff,1.1*exp(-pow((d-.056)*40,2))));
    c.add(ink(0x92faff,2.75*exp(-pow(d*45,2))));
  }
  c.lerp(ink(0x0a1441,.87),clamp((v-.766)*15));
  c.add(ink(0xffb852,2.37*exp(-pow((v-.862)*52,2))*pow(abs(sin(PI*u*(hind?10:13))),4)));
  c.lerp(ink(0xffbb50,2.0),clamp((v-.976)*45));
  if(v<.09)c.lerp(ink(0xffb639,2),.4);
  return c;
}

const rig:{bones:T.Bone[];wings:T.SkinnedMesh[];side:number}[]=[];
for(const side of [-1,1]){
  const bones=[new T.Bone(),new T.Bone(),new T.Bone()];
  bones[1].position.x=side*1.75;
  bones[2].position.x=side*1.62;
  bones[0].add(bones[1]);bones[1].add(bones[2]);
  body.add(bones[0]);body.updateMatrixWorld(true);
  const skeleton=new T.Skeleton(bones);
  const wings:T.SkinnedMesh[]=[];
  for(const hind of [false,true]) {
    const across=130, along=76;
    const g=new T.PlaneGeometry(1,1,across,along);
    const pos=g.attributes.position, tex=g.attributes.uv;
    const count=pos.count;
    const skinIndices=new T.Uint16BufferAttribute(new Uint16Array(4*count),4);
    const skinWeights=new T.Float32BufferAttribute(new Float32Array(4*count),4);
    const color=new T.Float32BufferAttribute(new Float32Array(4*count),4);
    const pulse=color.clone(), dusk=color.clone();
    const target=new T.Float32BufferAttribute(new Float32Array(3*count),3);
    const lifted=target.clone();
    for(let i=0;i<count;i++) {
      const u=tex.getX(i),v=tex.getY(i), r=radius(u,hind)*v;
      const a=(hind? 1-u*80 : 65-u*82)*PI/180;
      const x=1.107*r*cos(a),y=r*sin(a)*(hind?.9:.85);
      const arch=.11*sin(PI*v)+.017*v*cos(tau*u*(hind?10:13));
      const z=arch+(hind?-.09:.05)+.16*y*v;
      pos.setXYZ(i,side*(.075+x),y+.12,z);
      lifted.setXYZ(i,side*(.075+x-.042*v*y),y+.12+.1*v*cos(7*u),z+.20*v*sin(10*u));
      target.setXYZ(i,side*(.075+x-.14*v*y),y+.12+.23*v*sin(u*8),z+.32*v*v*sin(5*u));
      const w0=clamp((2.4-x)/1.35),w2=clamp((x-2.65)/1.44);
      skinIndices.setXYZW(i,0,1,2,0);
      skinWeights.setXYZW(i,w0,1-w0-w2,w2,0);
      const a0=pigment(u,v,hind,false),a1=pigment(u,v,hind,true);
      const gap=abs(sin(PI*(hind?10:13)*u));
      const opening=gap>.91 && v>.928 && v<.953;
      color.setXYZW(i,a0.r,a0.g,a0.b,opening?0:1);
      const violet=ink(0xc30aff).lerp(ink(0xff1771),clamp((v-.28)*1.8));
      const pigmentLevel=.85*Math.max(a0.r,a0.g,a0.b);
      violet.multiplyScalar(pigmentLevel);
      violet.lerp(a0,clamp((v-.74)*14));
      dusk.setXYZW(i,violet.r,violet.g,violet.b,opening?0:1);
      pulse.setXYZW(i,a1.r,a1.g,a1.b,opening || (gap>.94 && v>.82 && v<.88)?0:1);
    }
    g.setAttribute("color",color).setAttribute("skinIndex",skinIndices).setAttribute("skinWeight",skinWeights);
    g.computeVertexNormals();
    g.morphAttributes.position=[lifted,target];
    g.morphAttributes.color=[dusk,pulse];
    const wing=new T.SkinnedMesh(g,membranes[Number(hind)]);
    wing.frustumCulled=false;
    wing.bind(skeleton,new T.Matrix4());
    wings.push(wing);body.add(wing);
  }
  rig.push({bones,wings,side});
}

// The lake is an actual animated surface. Its independent position and
// normal targets move the specular highlights across the reflected wings.
function waves(phase:number) {
  const g=new T.PlaneGeometry(40,31,200,160).rotateX(-PI*.5);
  const p=g.attributes.position;
  for(let i=0;i<p.count;i++){
    const x=p.getX(i),z=p.getZ(i);
    p.setY(i,.0018*sin(z*8+phase+sin(1.3*x))+.0027*sin(2*x-4*z+phase*1.4)+.0011*cos(15*z+2*x-phase));
  }
  g.computeVertexNormals();
  return g;
}
const water=waves(0), ripple=waves(2.7);
water.morphAttributes.position=[ripple.getAttribute("position")];
water.morphAttributes.normal=[ripple.getAttribute("normal")];
const lake=mesh(scene,water,new T.MeshStandardMaterial({color:0xabc5eb,metalness:1,roughness:.046}));
lake.position.z=-4;

// Deep stage, warm brass arcs and distant floating embers.
const sky=new T.PlaneGeometry(82,46,116,64);
const back=sky.attributes.position;
const gradient=new T.Float32BufferAttribute(new Float32Array(back.count*3),3);
for(let i=0;i<back.count;i++){
  const x=back.getX(i),y=back.getY(i);
  const c=ink(0x03061a).lerp(ink(0x192056),exp(-abs(y)*.14));
  c.add(ink(0xb44341,.41*exp(-.014*x*x-.042*(y-2)**2)));
  c.add(ink(0xf28c4a,.28*exp(-.002*x*x-.17*y*y)));
  gradient.setXYZ(i,c.r,c.g,c.b);
}
sky.setAttribute("color",gradient);
mesh(scene,sky,new T.MeshBasicMaterial({vertexColors:true}),0,0,-32);
const halo=new T.Group();
halo.position.set(0,2.36,-6);
scene.add(halo);
for(const [r,width,gain] of [[2.99,.023,4.2],[3.14,.008,1.1],[3.25,.012,1.4],[4.32,.012,.64]]) {
  mesh(halo,new T.RingGeometry(r-width,r+width,252),glow(0xffb564,gain));
}
const matrix=new T.Matrix4(), q=new T.Quaternion(), axis=V(0,0,1);
const marks=new T.InstancedMesh(new T.BoxGeometry(),glow(0xffdb90,2),120);
for (let i=0;i<marks.count;i++){
  const a=tau*i/marks.count;
  matrix.compose(V(-3.39*sin(a),3.39*cos(a),0),q.setFromAxisAngle(axis,a),
    V(i%5?.012:.028,i%5?.07:.21,.012));
  marks.setMatrixAt(i,matrix);
}
halo.add(marks);
const stars=new T.InstancedMesh(new T.OctahedronGeometry(1),glow(0xbfd8ff,3),440);
for(let i=0;i<stars.count;i++){
  const r=.009+.022*random()**3;
  stars.setMatrixAt(i,matrix.makeScale(r,r,r).setPosition(40*random()-20,13*random(),-10-random()*11));
}
scene.add(stars);
for(let layer=0;layer<3;layer++) {
  const bank=new T.PlaneGeometry(66,1,256,1);
  const p=bank.attributes.position;
  for(let i=0;i<p.count;i++){
    const x=p.getX(i);
    const h=(.3+2.5*clamp((abs(x)-3)*.12))*(1+.23*sin(x*1.26+layer)+.16*sin(x*3)+.4*random());
    p.setY(i,p.getY(i)>0?h*(.9-layer*.19):-.4);
  }
  mesh(scene,bank,glow([0x241b39,0x0c1225,0x05071a][layer]),0,0,-16+layer*3);
}
const lights=new T.InstancedMesh(new T.OctahedronGeometry(),glow(0xff9f3c,5),132);
for(let i=0;i<lights.count;i++){
  const x=(random()>.5?1:-1)*(3+11*random());
  const r=.01+.026*random();
  lights.setMatrixAt(i,matrix.makeScale(r,r*2.7,r).setPosition(x,.05+.45*random(),-9+2*random()));
}
scene.add(lights);

const dust=new T.InstancedMesh(new T.OctahedronGeometry(),glow(0xffffff,5),208);
const fireflies=Array.from({length:dust.count},(_,i)=>{
  dust.setColorAt(i,ink(i%5 ? 0xffa437 : 0x4beaff));
  return [random()*14-7,random()*6,random()*7-4,.007+.018*random()**2];
});
dust.frustumCulled=false;
scene.add(dust);
let frame=0,paused=false,angle=0,burst=-200;
function update() {
  const t=frame/60;
  const heat=clamp(.44-.56*cos(t*1.25)+1.2*exp(-((frame-burst)**2)/1300));
  const violet=.86*sin(PI*heat)**2;
  const flap=.5-.5*cos(t*4.1);
  body.position.set(.28*sin(.84*t),2.55+.16*sin(2.8*t),.12*sin(t));
  body.rotation.set(.06*sin(t),.12*sin(t*.73),.040*cos(.93*t));
  for(const {bones,wings,side} of rig){
    bones[0].rotation.y=side*(.033+.84*flap);
    bones[1].rotation.y=side*.23*sin(t*4.1-.45);
    bones[2].rotation.y=side*.30*sin(t*4.1-.93);
    bones[2].rotation.z=side*.047*sin(t*3.7);
    for(const m of wings) {
      m.morphTargetInfluences![0]=violet;
      m.morphTargetInfluences![1]=(1-violet)*heat;
    }
  }
  lake.morphTargetInfluences![0]=.5+.5*sin(2.05*t);
  halo.rotation.z=t*.068;
  for(let i=0;i<dust.count;i++){
    const [x,y,z,r]=fireflies[i];
    const h=(y+.21*t)%6;
    const k=r*(1.07+.78*sin(t*2+i))*clamp(h*3)*clamp(6-h);
    matrix.compose(V(x+.32*sin(t+i),h,z+.21*sin(t*.5+i)),q.setFromAxisAngle(axis,.46*cos(t+i)),
      V(k,k*(i%3?1:2.6),k));
    dust.setMatrixAt(i,matrix);
  }
  dust.instanceMatrix.needsUpdate=true;
  camera.position.set(1.12*sin(t*.47)+angle,1.75+.31*sin(t*.67),13.3+.18*sin(t*.8));
  camera.lookAt(0,1.29,0);
}
window.addEventListener("resize",resize);
window.addEventListener("keydown",e=>{
  if(e.code==="ArrowRight")angle=Math.min(5,angle+.18);
  if(e.code==="ArrowLeft")angle=Math.max(-5,angle-.18);
  if(e.repeat)return;
  if(e.code==="KeyP")paused=!paused;
  if(e.code==="Space"){burst=frame;paused=false}
  if(e.code==="KeyR"){frame=0;angle=0;burst=-200}
});
update();
await view.compileAsync(renderer);
await renderer.setAnimationLoop(()=>{
  update();
  pipeline.render();
  if(!paused)frame++;
});
