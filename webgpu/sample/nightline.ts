// Nightline 04. A self-contained train, station and skyline built with
// stock Three.js r188. 1-3 cameras, 4 tour, N normals, L cabin lights, Space pause.
import * as T from "three/webgpu";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { Fn, lights, mix, mrt, normalView, output, pass, positionGeometry, positionWorld,
  uniform, uv, vec3, vec4 } from "three/tsl";

const renderer=new T.WebGPURenderer({antialias:false});
document.body.appendChild(renderer.domElement);
await renderer.init();
renderer.setSize(innerWidth,innerHeight);
renderer.shadowMap.enabled=true;
renderer.shadowMap.transmitted=true;
renderer.toneMapping=T.ACESFilmicToneMapping;
renderer.toneMappingExposure=1.02;
const camera=new T.PerspectiveCamera(39,innerWidth/innerHeight,.09,135);
const scene=new T.Scene();
scene.name="Nightline 04";
scene.background=new T.Color(0x0e1027);
scene.fog=new T.FogExp2(0x322153,.018);
const view=pass(scene,camera);
view.setMRT(mrt({output,normal:normalView}));
const beauty=view.getTextureNode(), normals=view.getTextureNode("normal");
const glow=bloom(beauty,.21,.36,1.2);
const normalMix=uniform(0);
const vignette=uv().sub(.5).length().pow(2).mul(.86).oneMinus();
const film=beauty.rgb.add(glow.rgb).mul(vignette);
const pipeline=new T.RenderPipeline(renderer,vec4(mix(film,normals.xyz.mul(.5).add(.5),normalMix),1));

const pi=Math.PI;
const v=(x:number,y:number,z:number)=>new T.Vector3(x,y,z);
let seed=9321;
const rand=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296);
const paint=(color:number,metalness=.5,roughness=.35)=>new T.MeshStandardMaterial({color,metalness,roughness});
const lit=(color:number,brightness=1)=>new T.MeshBasicMaterial({
  color:new T.Color(color).multiplyScalar(brightness),side:T.DoubleSide});
const ice=lit(0x60edff,4.8),fire=lit(0xff5517,4),light=lit(0xffd899,3),hot=lit(0xff1457,3.2);
const black=paint(0x151931,.55),iron=paint(0x384760,.72),trim=paint(0xecad69,.72,.26);
const white=paint(0xe4e8f6,.25,.24),glass=paint(0x182535,.86,.095);
const key=new T.DirectionalLight(0xffddaa,2.25);
key.position.set(5,8,6);
const rim=new T.DirectionalLight(0xff4b65,3.55);
rim.position.set(-8,5.7,-4);
for(const sun of [key,rim]) {
  sun.shadow.mapSize.set(1536,1536);
  Object.assign(sun.shadow.camera,{left:-14,right:14,top:10,bottom:-10,near:.2,far:40});
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.normalBias=.025;
}
const fill=new T.PointLight(0x28caff,86,15);
fill.position.set(6,3,2.9);
const skyLight=new T.HemisphereLight(0xadccff,0x8f3079,1.1);
key.castShadow=rim.castShadow=fill.castShadow=true;
scene.add(key,rim,fill,skyLight);
const shell=new T.MeshPhysicalNodeMaterial({color:0xe43d1e,metalness:.32,roughness:.28,
  clearcoat:.8,clearcoatRoughness:.2});
shell.lightsNode=lights([key,rim,fill,skyLight]);
const cabin=new T.MeshStandardNodeMaterial({color:0x453934,metalness:.25,roughness:.42});
const power=uniform(1);
cabin.backdropNode=vec3(1.9,.6,.14).mul(power);
cabin.backdropAlphaNode=uniform(.87);

function group(parent:T.Object3D,name:string,x=0,y=0,z=0){
  const g=new T.Group();
  g.name=name;g.position.set(x,y,z);parent.add(g);return g;
}
function mesh(parent:T.Object3D,name:string,g:T.BufferGeometry,m:T.Material,x=0,y=0,z=0) {
  const o=new T.Mesh(g,m);
  o.name=name;o.position.set(x,y,z);
  o.castShadow=o.receiveShadow=!(m instanceof T.MeshBasicMaterial);
  parent.add(o);return o;
}
const cube=new T.BoxGeometry();
const bevels=new Map<string,T.BufferGeometry>();
function box(parent:T.Object3D,name:string,m:T.Material,x:number,y:number,z:number,w:number,h:number,d:number,r=0) {
  if(r===0){
    const o=mesh(parent,name,cube,m,x,y,z);o.scale.set(w,h,d);return o;
  }
  const id=[w,h,d,r].join(",");
  if(!bevels.has(id)) bevels.set(id,new RoundedBoxGeometry(w,h,d,3,r));
  return mesh(parent,name,bevels.get(id)!,m,x,y,z);
}
function line(parent:T.Object3D,name:string,m:T.Material,points:T.Vector3[],r:number) {
  const path=new T.CatmullRomCurve3(points);
  return mesh(parent,name,new T.TubeGeometry(path,Math.max(8,points.length*4),r,7,false),m);
}
function instances(parent:T.Object3D,name:string,m:T.Material,poses:T.Matrix4[],shadow=false) {
  const o=new T.InstancedMesh(cube,m,poses.length);
  poses.forEach((pose,i)=>o.setMatrixAt(i,pose));
  o.name=name;o.castShadow=o.receiveShadow=shadow;
  parent.add(o);return o;
}
const pose=(x:number,y:number,z:number,w:number,h:number,d:number)=>
  new T.Matrix4().makeScale(w,h,d).setPosition(x,y,z);

// Four contiguous skins share the train's longitudinal profile. Rounded
// sections taper towards the headlight fairing without flattening the nose.
type Section=[x:number,base:number,top:number,halfWidth:number];
function skin(parent:T.Object3D,name:string,m:T.Material,sections:Section[]) {
  const count=40,points:number[]=[],idx:number[]=[];
  const round=(x:number)=>Math.sign(x)*Math.abs(x)**.41;
  for(const [j,[x,lo,hi,w]] of sections.entries()){
    for(let k=0;k<count;k++) {
      const a=2*pi*k/count;
      points.push(x,(hi+lo)*.5+(hi-lo)*.5*round(Math.sin(a)),w*round(Math.cos(a)));
      if(!j)continue;
      const p=(j-1)*count+k,q=(j-1)*count+(k+1)%count;
      idx.push(p,p+count,q,q,p+count,q+count);
    }
  }
  const end=(sections.length-1)*count;
  for(let i=1;i<count-1;i++)idx.push(0,i,i+1,end,end+i+1,end+i);
  const g=new T.BufferGeometry();
  g.setAttribute("position",new T.Float32BufferAttribute(points,3));
  g.setIndex(idx);g.computeVertexNormals();
  return mesh(parent,name,g,m);
}
const train=group(scene,"04 / Meridian");
skin(train,"Vermilion hull",shell,[
  [-7,.95,2.24,1.46],[-6.7,.86,2.31,1.54],[2,.86,2.31,1.54],[3.3,.86,2.29,1.49],
  [4.08,.96,2.18,1.33],[4.51,1.1,2.04,.97],[4.73,1.21,1.94,.53],[4.82,1.38,1.8,.05]]);
skin(train,"Enamel collar",white,[
  [-7,2,2.45,1.5],[1.9,2,2.45,1.53],[3.23,2,2.44,1.45],[4.08,1.98,2.34,1.35],[4.48,1.96,2.18,.99],[4.64,1.94,2.06,.68],[4.78,1.858,1.945,.13]]);
skin(train,"Panoramic glass",glass,[
  [-7,2.22,3.63,1.46],[-6.7,2.18,3.7,1.51],[1.6,2.18,3.7,1.51],
  [2.38,2.18,3.61,1.46],[2.9,2.18,3.39,1.42],[3.57,2.18,2.94,1.31],[4.1,2.16,2.42,1.14]]);
skin(train,"Ivory roof",white,[
  [-7,3.47,3.89,1.34],[-6.7,3.44,3.99,1.44],[1.33,3.44,3.99,1.44],[2.1,3.42,3.88,1.42],
  [2.55,3.38,3.69,1.32],[2.9,3.33,3.42,1.11]]);
box(train,"Magnetic carriage",black,-1.68,.78,0,10.4,.64,2.61,.27);
box(train,"Roof pack",iron,-2.5,4.03,0,4.1,.21,1.67,.09);
const fins:T.Matrix4[]=[];
for(let i=0;i<21;i++) fins.push(pose(-4.4+i*.19,4.15,0,.092,.06,1.36));
instances(train,"Heat exchanger",black,fins,true);
const glyphs:Record<string,string>={
  "0":"0e11131519110e","4":"02060a121f0202","N":"11191915131311","I":"1f04040404041f",
  "G":"0f10101711110f","H":"1111111f111111","T":"1f040404040404","L":"1010101010101f",
  "E":"1f10101e10101f","A":"0e11111f111111","R":"1e11111e141211","/":"01010204081010",
};
function sign(parent:T.Object3D,s:string,m:T.Material,x:number,y:number,z:number,width:number) {
  const size=width/(6*s.length-1);
  const grid:T.Matrix4[]=[];
  for(const [k,c] of [...s].entries()) {
    const glyph=glyphs[c];
    if(!glyph)continue;
    for(let row=0;row<7;row++) {
      const bits=parseInt(glyph.slice(row*2,row*2+2),16);
      for(let i=0;i<5;i++)if(bits & (1<<(4-i)))grid.push(pose(
        x+(6*k+i+.5)*size-width/2,y+(3-row)*size,z,size*.9,size*.9,size*.29));
    }
  }
  instances(parent,s,m,grid);
}
for(const side of [-1,1]){
  const z=(n:number)=>n*side;
  const frame:T.Matrix4[]=[];
  for(let k=0;k<7;k++){
    const x=1.02-1.16*k;
    box(train,"Window well",black,x,2.97,z(1.475),1.07,1.01,.089,.042);
    box(train,"Frosted cabin",cabin,x,2.95,z(1.523),.937,.79,.03,.013);
    box(train,"Blinds",glass,x,2.88,z(1.547),.93,.45,.046,.018);
    box(train,"Window light",light,x,3.286,z(1.546),.87,.029,.02);
    frame.push(pose(x-.554,2.89,z(1.514),.072,1.17,.074),pose(x,2.879,z(1.58),.039,.811,.039));
  }
  instances(train,"Ribs",iron,frame,true);
  box(train,"Service hatch",iron,2,2,z(1.53),.665,2.24,.06,.026);
  box(train,"Passenger door",shell,2,1.96,z(1.57),.595,2.09,.034);
  box(train,"Cab window",glass,2,2.57,z(1.6),.41,.755,.03,.013);
  box(train,"Door handle",light,2.19,1.78,z(1.623),.054,.34,.045);
  box(train,"Fin",black,2.3,1.18,z(1.51),1.55,.29,.102,.04);
  box(train,"Engine",ice,2.3,1.14,z(1.576),1.27,.052,.024);
  for(const x of [-5.6,.26]){
    box(train,"Bogie",iron,x,.77,z(1.28),1.7,.65,.46,.19);
    box(train,"Relay",black,x,.81,z(1.5),1.37,.27,.095,.044);
    box(train,"Ion blue",ice,x,.805,z(1.563),1.178,.041,.025);
  }
  for(const [h,mat] of [[1.351,trim],[1.28,black],[1.247,fire],[3.502,trim]] as const)
    box(train,"Stripe",mat,-2.65,h,z(h>2?1.46:1.534),8.52,.032,.063);
  box(train,"Display",black,-4.33,1.745,z(1.543),4.31,.52,.049);
  if(side>0)sign(train,"NIGHTLINE / 04",light,-4.33,1.74,z(1.573),3.91);
  for(const [i,m] of [trim,fire,ice].entries()){
    line(train,"Optic cord",m,[
      v(2.4,2.4-i*.14,z(1.443)),v(3.2,2.36-i*.14,z(1.445)),v(4.07,2.24-i*.14,z(1.321)),
      v(4.48,2.106-i*.14,z(.963)),v(4.68,2.014-i*.14,z(.618)),v(4.79,1.938-i*.14,0)],i===2?.033:.021);
  }
  line(train,"Windshield trim",trim,[v(2.55,3.55,z(1.285)),v(2.99,3.24,z(1.372)),
    v(3.47,2.945,z(1.278)),v(4.08,2.375,z(1.105))],.041);
  line(train,"Windshield panel",iron,[v(2.69,3.564,z(.045)),v(3.1,3.299,z(.055)),
    v(3.58,2.961,z(.057)),v(4.1,2.44,z(.088))],.036);
  const lamp=group(train,"Twin-beam lamp",4.654,1.55,z(.746));
  lamp.rotation.y=side*pi*.33;
  box(lamp,"Lamp bezel",black,0,0,0,.78,.445,.157,.078);
  for(let k=0;k<2;k++) {
    mesh(lamp,"Socket",new T.CylinderGeometry(.159,.164,.14,24),trim,k*.333-.166,0,.11).rotation.x=pi/2;
    mesh(lamp,"Projector",new T.SphereGeometry(.129,24,16),k?light:ice,k*.333-.166,0,.17);
  }
}
for(let j=0;j<3;j++){
  const x=-12.5-j*10.73;
  box(train,"Coach",white,x,2.34,0,10.44,3.13,2.99,.4);
  box(train,"Coach lower",shell,x,1.49,0,10.48,1.37,3.068,.38);
  box(train,"Gaiter",black,x+5.308,2.4,0,.33,2.61,2.454,.11);
  for(const side of [-1,1]) {
    box(train,"Coach glazing",glass,x,2.857,side*1.488,9.916,1.218,.131,.06);
    for(let i=0;i<8;i++)box(train,"Cabin lights",cabin,x-4.264+i*1.216,2.863,side*1.573,1.034,.752,.071,.032);
    box(train,"Coach drive",ice,x,.73,side*1.389,9.82,.089,.127);
    box(train,"Coach line",fire,x,2.161,side*1.564,9.91,.034,.046);
  }
}

// The platform sees the train, the portal, and lights outside the lens.
const deck=new T.MeshStandardNodeMaterial({color:0x8297bb,roughness:.063,metalness:.95});
const receive=Fn(([visibility]:[T.Node<"vec3">])=>mix(vec3(.02,.04,.11),visibility,.96));
deck.receivedShadowNode=receive as unknown as typeof deck.receivedShadowNode;
deck.receivedShadowPositionNode=positionWorld.add(vec3(0,.003,0));
box(scene,"Obsidian platform",deck,0,-.303,0,110,.6,64);
const tileLines:T.Matrix4[]=[];
for(let k=-21;k<=20;k++)tileLines.push(pose(k*1.52,0,0,.024,.011,40));
for(let k=-11;k<=11;k++)tileLines.push(pose(0,.001,k*1.24,64,.011,.024));
instances(scene,"Expansion joints",black,tileLines);
const edge=lit(0xffa354,1.12),dots:T.Matrix4[]=[];
for(const side of [-1,1]) {
  for(const z of [1.028,1.317]){
    box(scene,"Levitation rail",iron,0,.094,z*side,90,.17,.16);
    box(scene,"Rail lumen",ice,0,.187,z*side,90,.022,.083);
  }
  box(scene,"Platform line",edge,0,.004,side*2.21,80,.012,.041);
  for(let j=-90;j<90;j++) dots.push(pose(j*.414,.006,side*2.39,.13,.012,.16));
}
instances(scene,"Platform studs",edge,dots);

const pulse=uniform(0);
const lens=new T.MeshBasicNodeMaterial({color:0xff773a,side:T.DoubleSide});
lens.maskShadowNode=uv().x.mul(48*pi).sin().greaterThan(0);
lens.castShadowNode=vec4(.17,.61,1,.78);
lens.castShadowPositionNode=positionGeometry.add(vec3(0,pulse,0));
const gates:T.Group[]=[];
for(let i=0;i<5;i++){
  const gate=group(scene,"Arc "+(i+1),-6.9-i*6.35,2.35,0);
  gate.rotation.y=pi*.5;
  const hoop=(mat:T.Material,r:number,width:number,z=0)=>{
    const o=mesh(gate,"Portal ring",new T.TorusGeometry(r,width,9,112),mat,0,0,z);
    return o;
  };
  hoop(iron,4.94,.34);
  hoop(trim,4.6,.07);
  hoop(ice,4.43,.026);
  hoop(black,5.29,.11);
  hoop(i?fire:lens,5.085,.088,.32);
  hoop(hot,5.424,.023);
  const ticks:T.Matrix4[]=[];
  for(let j=0;j<100;j++){
    const a=j*pi*.02;
    const length=j%5===0 ? .275:.083;
    ticks.push(new T.Matrix4().makeRotationZ(a).scale(v(length,.055,.022))
      .setPosition(4.82*Math.cos(a),4.82*Math.sin(a),.37));
  }
  instances(gate,"Bay lights",light,ticks);
  gates.push(gate);
}
for(const x of [-6.9,-13.25,-19.6,9.2,17.35]){
  for(const z of [-5.85,5.85]){
    box(scene,"Pylon",black,x,4.91,z,.52,9.82,.59,.15);
    box(scene,"Column light",z>0?hot:ice,x+.31,4.51,z,.071,8.24,.12);
    box(scene,"Reflector",light,x-.29,4.31,z,.041,5.41,.28);
    for(let i=0;i<7;i++)box(scene,"Pylon brass",trim,x,1.32+i*.23,z,.68,.096,.77);
  }
}
for(const z of [-6.4,-5.9,5.9]){
  line(scene,"Catenary",black,[v(-29,8,z),v(-21,7.1,z),v(-11,8.9,z),v(-6.9,9.73,z),v(0,7.91,z),
    v(4,8.3,z),v(9.2,9.73,z),v(13,8.8,z)],.023);
}
const clockFace=group(scene,"Nightline terminal",6.08,2.27,-4.92);
clockFace.rotation.y=.083;
box(clockFace,"Totem",black,0,0,0,1.724,4.6,.35,.13);
box(clockFace,"Enamel",iron,0,.04,.18,1.497,4.165,.072,.03);
sign(clockFace,"04",light,0,1.148,.26,1.116);
box(clockFace,"Stop",hot,0,.37,.227,1.33,.06,.055);
sign(clockFace,"NIGHT",ice,0,-.102,.26,1.16);
sign(clockFace,"LINE",ice,0,-.533,.26,1.16);
for(let i=0;i<6;i++)box(clockFace,"Stop marker",i%2?light:trim,0,-1.1-i*.115,.245,1.04,.036,.032);

const horizon=group(scene,"Dawn", -17,4,-32);
horizon.rotation.y=.54;
const back=new T.MeshBasicNodeMaterial({fog:false});
const skyUV=uv().y;
const rise=mix(vec3(.28,.035,.107),vec3(.022,.012,.084),skyUV.sub(.45).mul(4.1).clamp());
back.colorNode=mix(rise,vec3(.001,.004,.028),skyUV.sub(.64).mul(5).clamp());
mesh(horizon,"Atmosphere",new T.PlaneGeometry(155,79),back,0,0,-14).castShadow=false;
const disc=new T.MeshBasicNodeMaterial({fog:false,side:T.DoubleSide});
disc.colorNode=mix(vec3(3.72,.072,.34),vec3(4.5,2.44,.61),uv().y.pow(1.7));
disc.maskNode=uv().y.mul(42*pi).sin().add(uv().y.mul(2.1)).greaterThan(.11);
mesh(horizon,"Eclipse",new T.CircleGeometry(7.24,124),disc,5.61,5.19,0).castShadow=false;
for(const r of [7.56,7.86,9.99])mesh(horizon,"Orbital",new T.TorusGeometry(r,.023,5,136),r===7.56?light:hot,5.61,5.19,-.1);
const blocks:T.Matrix4[]=[],windows:T.Matrix4[][]=[[],[],[]],aerials:T.Matrix4[]=[];
for(let k=0;k<106;k++) {
  const x=rand()*93-42,z=rand()*8.9+1.3,width=1.16+rand()*2.52;
  const h=4.1+rand()*rand()*Math.min(17,Math.abs(x-5)*.63+2.5);
  blocks.push(pose(x,h/2-4.1,z,width,h,1.7));
  if(rand()<.55) {
    const pole=1.7+rand()*3.42;
    blocks.push(pose(x,h-4.1+pole/2,z,.085,pole,.085));
    aerials.push(pose(x,h-4.1+pole,z,.117,.137,.117));
  }
  for(let i=0;i<10;i++) {
    const j=Math.floor(rand()*h/.483);
    windows[Math.floor(rand()*3)].push(pose(x+(rand()-.5)*width*.73,j*.483-4.065,z+.875,.111+rand()*.38,.104,.03));
  }
}
instances(horizon,"Skyline",black,blocks);
instances(horizon,"Beacons",hot,aerials);
windows.forEach((p,i)=>instances(horizon,"High-rise windows",[ice,light,fire][i],p));
const stars:T.Matrix4[]=[];
for(let i=0;i<508;i++){
  const w=.024+rand()**5*.08;
  stars.push(pose(rand()*91-45,rand()*24+3.81,-5.7,w,w,w));
}
instances(horizon,"Starlight",light,stars);

let frame=0, paused=false,shot=4;
function move(t:number) {
  train.position.y=.13+.045*Math.cos(5*t);
  train.position.x=.83*Math.sin(t)-.24;
  pulse.value=.21*Math.sin(t*2);
  fill.position.x=5.8+Math.sin(t);
  gates.forEach((g,i)=>g.rotation.z=(i%2?-1:1)*t*.25);
  const tourTime=frame%480;
  const angle=shot===4 ? (tourTime<200 || tourTime>=416 ? 1 : tourTime<310 ? 2 : 3) : shot;
  if(angle===2){
    camera.position.set(8.16+Math.cos(t),1.61+.67*Math.sin(t),7.69);
    camera.lookAt(2.31,2.15,-.53);
  } else if(angle===3){
    camera.position.set(-.52+4.1*Math.cos(t),3.55+.81*Math.cos(t),10.8);
    camera.lookAt(-2.96,.57,-.74);
  } else {
    camera.position.set(8.77+1.79*Math.sin(t),3.41+.54*Math.sin(t),12.75+1.21*Math.cos(t));
    camera.lookAt(-.77,2.34,-.36);
  }
}
window.addEventListener("keydown",e=>{
  if(e.repeat)return;
  if(e.code==="Space")paused=!paused;
  if(e.code==="KeyN")normalMix.value=1-normalMix.value;
  if(e.code==="KeyL")power.value=1-power.value;
  if(["Digit1","Digit2","Digit3","Digit4"].includes(e.code))shot=Number(e.code.slice(-1));
});
window.addEventListener("resize",()=>{
  renderer.setSize(innerWidth,innerHeight);
  camera.aspect=innerWidth/innerHeight;
  camera.updateProjectionMatrix();
});
move(0);
await view.compileAsync(renderer);
await renderer.setAnimationLoop(()=>{
  move(2*pi*frame/480);
  pipeline.render();
  if(!paused)frame++;
});
