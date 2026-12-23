// Material Studio. Stock Three.js r188, no renderer hooks or downloaded assets.
// 0 gallery, 1–4 close-ups, 5 tour, R mirror, L alternate finishes, Space pause.
import * as T from "three/webgpu";
import { float, pass, uniform, uv, vec4 } from "three/tsl";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

const renderer = new T.WebGPURenderer({antialias:false});
document.body.appendChild(renderer.domElement);
await renderer.init();
renderer.setSize(innerWidth,innerHeight);
renderer.toneMapping=T.ACESFilmicToneMapping;
renderer.toneMappingExposure=1.08;
const scene=new T.Scene();
scene.name="Material Studio";
scene.background=new T.Color(0x090c18);
const camera=new T.PerspectiveCamera(34,innerWidth/innerHeight,.05,60);
const view=pass(scene,camera);
const beauty=view.getTextureNode();
const glow=bloom(beauty,.18,.35,1.15);
const vignette=uv().sub(.5).length().pow(2).mul(.89).oneMinus();
const pipeline=new T.RenderPipeline(renderer,vec4(beauty.rgb.add(glow.rgb).mul(vignette),1));

const {sin,cos,PI}=Math, tau=2*PI;
const axis=(i:number)=>(i-1.5)*3.18;
const accent=[0xffac52,0x4ff2db,0xb592ff,0xff5468];
function mesh(parent:T.Object3D,name:string,g:T.BufferGeometry,m:T.Material,x=0,y=0,z=0){
  const o=new T.Mesh(g,m);
  o.position.set(x,y,z);
  o.name=name;
  parent.add(o);
  return o;
}
const plain=(color:number,power=1)=>new T.MeshBasicMaterial({color:new T.Color(color).multiplyScalar(power)});
const solid=(color:number,metalness=.25,roughness=.46)=>new T.MeshStandardMaterial({color,metalness,roughness});
function map(size:number,shade:(u:number,v:number)=>T.Color) {
  const bytes=new Uint8Array(size*size*4);
  for(let i=0;i<size*size;i++){
    const c=shade(((i%size)+.5)/size,(Math.floor(i/size)+.5)/size);
    for(const [k,v] of [c.r,c.g,c.b,1].entries())bytes[i*4+k]=Math.round(255*T.MathUtils.clamp(v,0,1));
  }
  const texture=new T.DataTexture(bytes,size,size);
  texture.minFilter=texture.magFilter=T.LinearFilter;
  texture.needsUpdate=true;
  return texture;
}

const key=new T.DirectionalLight(0xfff1df,3.2);
key.position.set(-3,5.5,5);
const rim=new T.DirectionalLight(0xffebef,2.6);
rim.position.set(2.1,5.5,-5);
const edge=new T.DirectionalLight(0x739dff,1.2);
edge.position.set(6,1,2);
// Keep the three direct lights in the shadow-light set so that a
// comparison of shading models also holds the light selection fixed.
for (const light of [key,rim,edge]) light.castShadow=true;
scene.add(key,rim,edge,new T.HemisphereLight(0xdde5ff,0x795591,.82));
const mirror=new T.MeshStandardNodeMaterial({color:0xb7c5db,metalness:1,roughness:.026});
mesh(scene,"Polished floor",new T.PlaneGeometry(40,44),mirror).rotation.x=-PI/2;

const ink=solid(0x151b2f,.45,.25), graphite=solid(0x23273e,.54,.52);
const trim=solid(0xe4c6a2,.5,.24),soft=plain(0xffe6ce,1.7);
const border=plain(0x101321);
const wall=map(256,(u,v)=>{
  const t=Math.max(0,1-Math.hypot(u-.5,v-.47)*1.86);
  return new T.Color(.01+.30*t*t,.012+.29*t*t,.035+.38*t*t);
});
// Signage stays in world space in both the gallery and the reflection.
function sign(word:string) {
  const glyphs:Record<string,string>={
    A:"00 24 40/11 31", C:"43 34 14 03 01 10 30 41",
    G:"43 34 14 03 01 10 30 41 42 22", H:"00 04/02 42/40 44",
    M:"00 04 22 44 40", N:"00 04 40 44", O:"10 30 41 43 34 14 03 01 10",
    P:"00 04 34 43 32 02", S:"43 34 14 03 12 32 41 30 10 01", T:"04 44/24 20",
  };
  const strokes:T.BufferGeometry[]=[];
  for(let i=0;i<word.length;i++) for(const path of glyphs[word[i]].split("/")){
    const points=path.split(" ").map(p=>new T.Vector2(+p[0]-2+7*(i-(word.length-1)*.5),+p[1]-2));
    for(let j=1;j<points.length;j++){
      const a=points[j-1],b=points[j],d=b.clone().sub(a);
      strokes.push(new T.BoxGeometry(d.length()+.3,.42,.18).rotateZ(d.angle()).translate((a.x+b.x)/2,(a.y+b.y)/2,0));
    }
  }
  return mergeGeometries(strokes).scale(.037,.048,.03);
}

const displays=accent.map((tint,i)=>{
  const x=axis(i), neon=plain(tint,2.25);
  const stand=new T.Group();
  scene.add(stand);
  stand.position.x=x;
  stand.name=["Aurum","Fold","Flux","Flora"][i];
  // Recessed backlit acrylic, a halo and the turntable's index marks.
  const bay=new T.Group();
  bay.position.x=x*.136;
  stand.add(bay);
  mesh(bay,"Sign",sign(["PHONG","TOON","MATCAP","SSS"][i]),neon,0,3.94,-1.68);
  const backing=new T.MeshBasicMaterial({color:tint,map:wall});
  mesh(bay,"Panel",new T.PlaneGeometry(3.64,6.2),backing,0,2.1,-1.94);
  mesh(bay,"Reveal",new T.BoxGeometry(.052,7,.12),border,1.805,3,-1.91);
  const ring=(r:number,width:number,m:T.Material)=>mesh(bay,"Orbit",new T.TorusGeometry(r,width,6,120),m,0,1.94,-1.66);
  ring(1.31,.012,neon);
  ring(1.366,.005,trim);
  const marks:T.BufferGeometry[]=[];
  for(let j=0;j<60;j++){
    const t=j*tau/60, major=j%5===0;
    marks.push(new T.BoxGeometry(major ? .012 : .007,major ? .069 : .027,.009).translate(0,1.43,0).rotateZ(t));
  }
  mesh(bay,"Dial",mergeGeometries(marks),neon,0,1.94,-1.66);
  for(const [y,r,h,m] of [
    [.07,1.22,.14,graphite],[.17,1.16,.07,ink],[.211,1.16,.018,neon],
    [.27,1.17,.102,ink],[.335,1.115,.025,trim],[.378,1.09,.065,graphite],
  ] as const) mesh(stand,"Lathe",new T.CylinderGeometry(r,r,h,96),m,0,y);
  for(let j=0;j<=i;j++){
    mesh(stand,"Index",new T.BoxGeometry(.06,.042,.01),soft,(j-i*.5)*.098,.269,1.173);
  }
  const mount=new T.Group();
  mount.position.y=1.81;
  stand.add(mount);
  return mount;
});

// A fluted spun shell. The gloss and the hue of the highlight change
// independently of the dark copper diffuse layer.
const pigment=uniform(new T.Vector3(1,.52,.11));
const gloss=uniform(45);
const copper=new T.MeshPhongNodeMaterial({color:0x733008});
copper.shininessNode=gloss;
copper.specularNode=pigment;
const shell=new T.SphereGeometry(1,280,144);
const vertices=shell.getAttribute("position");
for(let i=0;i<vertices.count;i++) {
  const x=vertices.getX(i),y=vertices.getY(i),z=vertices.getZ(i);
  const a=Math.atan2(z,x);
  const wave=sin(14*(a+.98*y))*(1-y*y);
  const r=1+.082*wave+.023*wave*wave;
  vertices.setXYZ(i,x*r,y*1.11,z*r);
}
shell.computeVertexNormals();
mesh(displays[0],"Spun gold",shell,copper).rotation.z=.46;

// A Möbius fan with discrete light levels, including the unlit side.
function ramp(steps:number[]) {
  const data=new Uint8Array(steps.flatMap(s=>[s,s,s,255]));
  const map=new T.DataTexture(data,steps.length,1);
  map.minFilter=map.magFilter=T.NearestFilter;
  map.needsUpdate=true;
  return map;
}
const ramps=[ramp([6,6,18,31,98,237]),ramp([255,255,128,64,38,8])];
const enamel=new T.MeshToonMaterial({color:0x47f8e7,gradientMap:ramps[0]});
const fan:T.BufferGeometry[]=[];
for(let i=0;i<36;i++){
  const a=tau*i/36;
  fan.push(new RoundedBoxGeometry(.75,.105,.22,1,.036).rotateY(a*1.5).translate(.808,0,0).rotateZ(a));
}
mesh(displays[1],"Folded ribbon",mergeGeometries(fan),enamel).rotation.x=.29;

// A procedural studio map. Narrow soft boxes break up a continuous
// indigo / pearl / rose gradient without any light objects on the knot.
function lacquer(reverse:boolean) {
  return map(256,(u,v)=>{
    const x=2*u-1,y=2*v-1,z=Math.sqrt(Math.max(0,1-x*x-y*y));
    const p=new T.Color(reverse?0x102542:0x271456);
    const line=(d:number,w:number)=>Math.exp(-d*d/(w*w));
    const add=(c:number,s:number)=>p.add(new T.Color(c).multiplyScalar(s));
    add(reverse?0x00cddd:0x7952fe,.22+.9*line(y-.3*x,.46));
    add(reverse?0xade529:0xff508f,line(y+.58+.26*x,.24));
    add(0xffdcbf,1.8*line(y+.45+.28*x,.075));
    add(0x6dbbff,line(x+.62,.09));
    add(0xfffaff,2.2*line(y-.53-.21*x,.15)*line(x+.19,.61));
    add(0xcbf7ff,2.6*line(x-.6+.26*y,.06)*line(y,.48));
    add(0xfdb1ff,1.3*line(z-.24,.14));
    return p;
  });
}
const captures=[lacquer(false),lacquer(true)];
const chrome=new T.MeshMatcapNodeMaterial({matcap:captures[0]});
mesh(displays[2],"Trefoil",new T.TorusKnotGeometry(.64,.255,240,32,2,3),chrome).rotation.z=.52;

// A radial bloom. Use the SSS lighting model's six thickness controls,
// with bright filaments and a warm backlight to reveal the petal edges.
const tint=uniform(new T.Vector3(1,.103,.012));
const silk=new T.MeshSSSNodeMaterial({color:0x561334,roughness:.58});
silk.thicknessColorNode=tint.mul(uv().y.pow(2).mul(.96).add(.04));
silk.thicknessDistortionNode=float(.63);
silk.thicknessAmbientNode=float(.006);
silk.thicknessAttenuationNode=float(.99);
silk.thicknessPowerNode=float(2);
silk.thicknessScaleNode=float(1.08);
const petals:T.BufferGeometry[]=[];
for(let j=0;j<3;j++) {
  const n=13-j*3;
  for(let i=0;i<n;i++) {
    const g=new T.SphereGeometry(1,32,20);
    const a=g.getAttribute("position");
    for(let k=0;k<a.count;k++) {
      const x=a.getX(k),y=a.getY(k),z=a.getZ(k);
      a.setXYZ(k,.235*x*(1+.45*y),.54*y+.6,.075*z+.12*x*x+.16*y*y+.08*x+.09);
    }
    const scale=1-j*.138;
    g.computeVertexNormals();
    g.scale(scale,scale,scale).rotateX(-.23+j*.42).rotateZ(i*tau/n+j*.59);
    petals.push(g);
  }
}
mesh(displays[3],"Silk",mergeGeometries(petals),silk);
const seeds:T.BufferGeometry[]=[];
for(let i=0;i<48;i++){
  const r=.283*Math.sqrt(i/48);
  seeds.push(new T.IcosahedronGeometry(.025+.012*cos(8*r),1).translate(r,0,.39+.14*cos(r*4)).rotateZ(i*2.4));
}
mesh(displays[3],"Pollen",mergeGeometries(seeds),plain(0xff9b3e,2.8));

let frame=0,paused=false,reflected=false,mode=0,variant=0;
function finish(id:number) {
  variant=id;
  pigment.value.set(id ? .24 : 1,id ? .75 : .52,id ? 1 : .11);
  gloss.value=id?82:45;
  enamel.gradientMap=ramps[id];
  chrome.matcap=captures[id];
  tint.value.set(id ? .01 : 1,id ? .43 : .103,id ? .8 : .012);
}
function move(t:number){
  displays[0].rotation.y=t;
  displays[1].rotation.set(.14,cos(t)*.5,t*2/3);
  displays[2].rotation.set(.24*sin(t),sin(t)*.92,t);
  displays[3].rotation.set(.19*cos(t),sin(t)*.38,t);
  for(let i=0;i<4;i++) displays[i].position.y=1.81+sin(2*t+i)*.079;
  const fit=Math.max(1,1.78/camera.aspect);
  if(reflected){
    // Look down at the real floor. The source sculpture is above the frustum.
    const x=mode===0 || mode===5 ? -axis(3)*cos(t) : axis(mode-1);
    camera.position.set(x+sin(t)*.93,.48+.11*cos(t),5.08*fit);
    camera.lookAt(x,-1.68,0);
  }else if(mode===0){
    camera.position.set(.74*sin(t),2.35+.38*sin(t),12.85*fit);
    camera.lookAt(0,.57,0);
  }else if(mode===5){
    const x=-axis(3)*cos(t);
    camera.position.set(x+1.65*sin(t),2.11+cos(2*t),7.8+3.2*cos(2*t));
    camera.lookAt(x,1.37-.45*cos(2*t),0);
  }else{
    const x=axis(mode-1);
    camera.position.set(x+sin(t)*1.33,2.2+.68*cos(t),5.26*fit);
    camera.lookAt(x,1.58,0);
  }
}
window.addEventListener("keydown",e=>{
  if(e.repeat)return;
  if(e.code==="Space")paused=!paused;
  if(e.code==="KeyR")reflected=!reflected;
  if(e.code==="KeyL")finish(1-variant);
  if(/^Digit[0-5]$/.test(e.code))mode=Number(e.code.slice(-1));
});
window.addEventListener("resize",()=>{
  renderer.setSize(innerWidth,innerHeight);
  camera.aspect=innerWidth/innerHeight;
  camera.updateProjectionMatrix();
});
move(0);
await view.compileAsync(renderer);
await renderer.setAnimationLoop(()=>{
  move(frame*tau/420);
  pipeline.render();
  if(!paused)frame++;
});
