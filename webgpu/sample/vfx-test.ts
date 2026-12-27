// An orthographic mirror sees a group behind the camera. Translate the group
// in front for a direct reference without rotating the billboards or UVs.
/// <reference types="@webgpu/types" />
import * as T from "three/webgpu";
import { Fn, attribute, billboarding, positionGeometry, float, instanceIndex, instancedArray, instancedBufferAttribute, mx_noise_float, spritesheetUV,
  range, texture, uniform, uv, vec2, vec3, vec4 } from "three/tsl";
import { Line2 } from "three/addons/lines/webgpu/Line2.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: {sys:{shot(path:string):void;exit(code:number):void}};
const next=()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
function check(v:unknown,reason:string){if(!v)throw Error(reason)}

async function main() {
  const r=new T.WebGPURenderer({canvas:__threertGpuCanvas,antialias:false});
  r.setSize(innerWidth,innerHeight,false);
  await r.init();
  const pass=createHybridPass(r,{shadows:false,aoSamples:0,reflectionSamples:1,lightRadius:0,
    reflectionMode:"hardware",denoiser:"off",effects:"world",rayScale:1,diffuseSamples:0,diagnostics:true});
  const camera=new T.OrthographicCamera(-4,4,2.5,-2.5,.1,20);
  camera.position.z=2;
  const scene=new T.Scene();
  scene.background=new T.Color(0);
  const mirror=new T.Mesh(new T.PlaneGeometry(11,11),new T.MeshStandardNodeMaterial({metalness:1,roughness:.025}));
  mirror.name="mirror";
  const group=new T.Group();
  scene.add(mirror,group);
  function add(name:string,m:T.SpriteNodeMaterial,count:number,x:number,y:number) {
    // Leave the default FrontSide on. All mirror rays reach these billboards from behind.
    m.depthWrite=false;
    m.transparent=true;
    const o=new T.Sprite(m);
    o.position.set(x,y,0);
    o.count=count;
    o.frustumCulled=false;
    // No object tags. This test follows the world-effects build option.
    o.name=name;
    group.add(o);
    return o;
  }
  async function capture(name:string,instances:number) {
    for(const view of ["direct","camera","mirror"]){
      await next();
      group.position.z=view==="mirror"?(name==="rain"?3:4):1;
      mirror.position.z=view==="mirror"?0:6;
      group.scale.z=name==="blend" && view!=="mirror"?-1:1;
      if(view==="direct")r.render(scene,camera);
      else {
        pass.render(scene,camera);
        const s=pass.stats;
        console.log(name,view,s.active,s.instances,s.particleBatches,s.computedParticles,s.particleUploadBytes,s.blasBuilds,s.effectInstances);
        check(s.active && s.effectInstances===instances && s.particleBatches===group.children.length &&
          s.instances===2 && !s.fallbackMaterials,JSON.stringify(pass.diagnostics));
      }
      __native.sys.shot(__THREERT_SHOT_DIR__+"/vfx-"+name+"-"+view+".png");
    }
  }
  const phase=uniform(0);
  const flares=new T.SpriteNodeMaterial({blending:T.AdditiveBlending});
  const loc=instancedBufferAttribute(new T.InstancedBufferAttribute(new Float32Array([-2.3,0,0, 0,0,0, 2.3,0,0]),3),"vec3");
  flares.positionNode=(loc as T.Node<"vec3">).add(vec3(phase.mul(.35),0,0));
  flares.scaleNode=vec2(1.7,float(instanceIndex).mul(.38).add(.95));
  flares.rotationNode=phase.mul(.62);
  flares.colorNode=vec4(uv(),float(instanceIndex).mul(.4),1);
  flares.opacityNode=uv().x.mul(.6).add(.4);
  flares.maskNode=uv().sub(.5).length().lessThan(.46);
  add("flare",flares,3,0,1);
  const atlas=new T.DataTexture(new Uint8Array([0,255,127,255, 255,0,45,255, 255,255,0,215, 0,120,255,180]),2,2);
  atlas.minFilter=atlas.magFilter=T.NearestFilter;
  atlas.needsUpdate=true;
  const cells=new T.PointsNodeMaterial({sizeAttenuation:false});
  cells.positionNode=vec3(float(instanceIndex).mul(1.7),0,0);
  cells.sizeNode=vec2(98,80);
  cells.rotationNode=phase.mul(-.4);
  cells.colorNode=texture(atlas,spritesheetUV(vec2(2,2),uv(),float(instanceIndex).add(phase)));
  cells.opacityNode=mx_noise_float(vec3(uv().mul(5),phase)).mul(.6).add(.65).saturate();
  add("cells",cells,4,-2.55,-1);
  await pass.compileAsync(scene,camera);
  await capture("still",7);
  phase.value=1;
  await capture("move",7);
  await next();
  pass.render(scene,camera);
  check(pass.stats.computedParticles===0 && !pass.stats.particleUploadBytes && !pass.stats.blasBuilds,"stationary "+JSON.stringify(pass.stats));
  group.clear();

  // The only writes to both streams are GPU writes. The CPU values stay
  // zero. The second frame must move the mirror image with no JS readback.
  const positions=instancedArray(8,"vec3");
  const colors=instancedArray(8,"vec4");
  const step=Fn(()=>{
    const id=float(instanceIndex);
    positions.element(instanceIndex).assign(vec3(id.mod(4).mul(1.8).sub(2.7),id.div(4).floor().mul(2).sub(1).add(phase.mul(.5)),0));
    colors.element(instanceIndex).assign(vec4(id.div(8),phase,1,1));
  })().compute(8);
  const sparks=new T.SpriteNodeMaterial();
  sparks.alphaToCoverage=true;
  sparks.positionNode=positions.toAttribute();
  sparks.scaleNode=vec2(.9,1.2);
  sparks.colorNode=colors.element(instanceIndex);
  sparks.opacityNode=uv().sub(.5).length().mul(-2).add(1).saturate();
  add("storage",sparks,8,0,0);
  for(const name of ["gpu","updated"]){
    phase.value=+(name==="updated");
    r.compute(step);
    await capture(name,8);
    check(pass.stats.particleUploadBytes<=400,"per-particle storage upload");
    check(positions.value.array.every((v:number)=>v===0),"read back a simulated position");
  }
  await next();
  group.clear();
  // Derive the center from the translated plane's corners as r187 does.
  // Cylindrical billboards on opposite sides have mirrored local X axes.
  const rain=new T.MeshBasicNodeMaterial({transparent:true,depthWrite:false});
  rain.vertexNode=billboarding({horizontalRotation:true});
  rain.positionNode=positionGeometry.add(positions.toAttribute());
  rain.colorNode=vec3(uv().y.mul(.7),.55,uv().x.sub(.5).abs().add(.5));
  rain.opacityNode=uv().y.mul(.7).add(.3);
  const sheets=new T.Mesh(new T.PlaneGeometry(1.05,1.45),rain);
  sheets.scale.set(1.04,.92,1);
  sheets.position.x=.11;
  sheets.frustumCulled=false;
  sheets.count=8;
  group.add(sheets);
  await capture("rain",8);
  check(pass.stats.particleUploadBytes<=400,"per-drop readback");
  group.clear();
  // A tilted prototype spans several compute tiles. The color depends on
  // the GPU storage column and on interpolated UVs of the original mesh.
  const copy=new T.MeshBasicNodeMaterial({transparent:true,depthWrite:false,side:T.DoubleSide});
  copy.positionNode=positionGeometry.add(positions.toAttribute());
  copy.colorNode=vec3(uv().x,uv().y,colors.element(instanceIndex).x);
  copy.opacityNode=uv().x.mul(.5).add(.45);
  const prototype=new T.PlaneGeometry(1.15,1.1,4,3).rotateY(.43).rotateX(.18);
  const copies=new T.Mesh(prototype,copy);
  copies.count=8;
  copies.position.x=-.09;
  copies.frustumCulled=false;
  group.add(copies);
  await capture("copies",8);
  check(pass.stats.triangles===8*24+2&&pass.stats.particleUploadBytes<=400,"translated prototype "+JSON.stringify(pass.stats));
  phase.value=0;
  r.compute(step);
  copies.geometry=prototype.toNonIndexed() as T.PlaneGeometry;
  copies.geometry.translate(.3,.1,0);
  await capture("nonindexed",8);
  group.clear();
  const backdrop=new T.SpriteNodeMaterial({color:0x8791d8});
  backdrop.scaleNode=vec2(7.5,2.8);
  add("backdrop",backdrop,1,0,0).position.z=.4;
  for (const [k,blending] of ([T.NormalBlending,T.AdditiveBlending,T.MultiplyBlending,T.SubtractiveBlending,T.CustomBlending] as const).entries()) {
    const m=new T.SpriteNodeMaterial({blending,premultipliedAlpha:true});
    if (blending===T.CustomBlending) { m.blendSrc=T.OneFactor;m.blendDst=T.OneMinusSrcAlphaFactor; }
    m.colorNode=vec4(1,.3,.09,uv().y);
    m.opacityNode=float(.8);
    m.scaleNode=vec2(1.25,2.25);
    m.alphaTestNode=float(.14);
    add("blend"+k,m,1,(k-2)*1.45,0);
  }
  await capture("blend",6);
  group.clear();
  // Like r187's particle example: a plain Mesh with object.count and
  // repeatable range() values shared between placement and hit shading.
  const field=new T.SpriteNodeMaterial({transparent:true,depthWrite:false});
  const places=float(instanceIndex);
  const tint=range(.23,.96);
  field.positionNode=vec3(places.mod(4).mul(1.8).sub(2.7),places.div(4).floor().mul(2).sub(1),0);
  field.rotationNode=range(-.4,.4);
  field.scaleNode=range(.67,.95);
  field.colorNode=vec4(tint,uv().y,tint.oneMinus(),1);
  const cloud=new T.Mesh(new T.PlaneGeometry(1.55,1.49),field);
  cloud.count=8;
  cloud.frustumCulled=false;
  group.add(cloud);
  await capture("range",8);
  group.clear();
  const g=new T.InstancedBufferGeometry().copy(new T.PlaneGeometry(1.6,2) as unknown as T.InstancedBufferGeometry);
  g.instanceCount=4;
  const offset=new T.InstancedBufferAttribute(new Float32Array([-2.7,-.8,0, -.9,.8,0, .9,-.8,0, 2.7,.8,0]),3);
  g.setAttribute("center",offset);
  g.setAttribute("heat",new T.InstancedBufferAttribute(new Float32Array([.1,.4,.7,.9]),1));
  const meshMaterial=new T.SpriteNodeMaterial({transparent:true,depthWrite:false,side:T.DoubleSide});
  meshMaterial.positionNode=attribute("center","vec3");
  meshMaterial.rotationNode=attribute("heat","float").mul(.5);
  meshMaterial.colorNode=vec4(attribute("heat","float"),uv(),1);
  const mesh=new T.Mesh(g,meshMaterial);
  mesh.frustumCulled=false;
  group.add(mesh);
  await capture("mesh",4);
  offset.setY(0,1.2);
  offset.needsUpdate=true;
  g.instanceCount=3;
  await capture("short",3);
  group.clear();
  const raw=new T.BufferGeometry();
  raw.setAttribute("position",new T.Float32BufferAttribute([-2,0,0, 0,0,0, 2,0,0],3));
  raw.setAttribute("color",new T.Uint8BufferAttribute([255,0,0,255, 0,255,0,180, 0,0,255,255],4,true));
  raw.setIndex([1,0,2]);
  raw.setDrawRange(1,2);
  const pointMaterial=new T.PointsNodeMaterial({vertexColors:true,side:T.DoubleSide,transparent:true});
  pointMaterial.positionNode=attribute("position","vec3").add(vec3(0,.2,0));
  pointMaterial.sizeNode=float(75);
  const points=new T.Points(raw,pointMaterial);
  points.frustumCulled=false;
  points.userData.threeRTEffect={diameter:1.5};
  group.add(points);
  await capture("points",2);
  check(pass.diagnostics?.draws.find(d=>d.objectId===points.id)?.issues.some(i=>i.slot==="sizeNode"),"native point-list size");
  points.userData.threeRTEffect=false;
  await next();
  pass.render(scene,camera);
  check(pass.stats.effectInstances===0,"opt out");
  group.clear();
  const lineGeo=new LineGeometry();
  lineGeo.setPositions([-3.6,1.45,0, -.9,.65,0, .9,1.45,0, 3.6,.65,0]);
  lineGeo.setColors([1,0,.2, 1,.5,.1, .2,1,1, 0,.25,1]);
  const lineMat=new T.Line2NodeMaterial({linewidth:32,vertexColors:true});
  const line=new Line2(lineGeo,lineMat);
  line.frustumCulled=false;
  const dashes=new LineGeometry();
  dashes.setPositions([-3.5,-1,0, 3.5,-1,0]);
  const dashed=new T.Line2NodeMaterial({linewidth:38,dashed:true,color:0x45e3ff,alphaToCoverage:false});
  dashed.dashScaleNode=float(1.2);
  dashed.dashSizeNode=float(.68);
  dashed.gapSizeNode=float(.44);
  dashed.offsetNode=phase.mul(.5);
  const trail=new Line2(dashes,dashed);
  trail.computeLineDistances();
  trail.frustumCulled=false;
  group.add(line,trail);
  phase.value=0;
  await capture("line",4);
  phase.value=1;
  lineGeo.setPositions([-3.6,.45,0, -.9,1.75,0, .9,.45,0, 3.6,1.75,0]);
  await capture("dash",4);
  const row=pass.diagnostics?.draws.find(d=>d.objectId===trail.id);
  check(["offsetNode","dashScaleNode","dashSizeNode","gapSizeNode"].every(n=>row?.compiled.includes(n)),JSON.stringify(row));
  await next();
  pass.dispose();r.dispose();
  console.log("vfx checks passed");
  __native.sys.exit(0);
}
main().catch(e=>{console.error(String(e),e.stack);__native.sys.exit(1)});
