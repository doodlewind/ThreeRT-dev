import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as T from "three/webgpu";
import { normalLocal, positionGeometry, texture, uniform, uv, vec3, vertexIndex } from "three/tsl";
import { compileNodeMaterial } from "../src/tsl.ts";
import { blendLayer, drawSections, geometryIssue, materialIssue, PositionGroups, sectionPacket, type DrawSection } from "../src/hybrid/scene/sections.ts";
import { DeformationPass, deformationIssue } from "../src/hybrid/scene/deform.ts";
import { DeformationInputs } from "../src/hybrid/scene/deform-inputs.ts";
import { effectSettings, RayEffects } from "../src/hybrid/scene/effects.ts";
import { MeshPose, meshPose, poseWords } from "../src/hybrid/scene/pose.ts";
import { MotionTable } from "../src/hybrid/view/motion.ts";

test("instance morphs accept both coordinate modes, colors and one active slot, rejecting malformed streams",()=>{
  const g=new T.PlaneGeometry();
  g.morphTargetsRelative=true;
  g.morphAttributes.position=[g.attributes.position.clone() as T.BufferAttribute];
  const prototype=new T.Mesh(g);
  const o=new T.InstancedMesh(g,new T.MeshNormalMaterial(),3);
  o.setMorphAt(1,prototype);
  for (const count of [1,2,3]) {
    o.count=count;
    assert.equal(geometryIssue(o),undefined);
  }
  for (const count of [0,1.5,4]) {
    o.count=count;
    assert.equal(geometryIssue(o),"instanced-morph");
  }
  o.count=3;
  g.morphTargetsRelative=false;
  assert.equal(geometryIssue(o),undefined);
  g.morphAttributes.color=[g.attributes.normal.clone() as T.BufferAttribute];
  assert.equal(geometryIssue(o),undefined);
  g.morphAttributes.color=[new T.Float32BufferAttribute(new Float32Array(4*4),4)];
  assert.equal(geometryIssue(o),undefined);
  g.morphAttributes.color=[new T.Float32BufferAttribute(new Float32Array(3*4),4)];
  assert.equal(geometryIssue(o),"instanced-morph");
  delete g.morphAttributes.color;
  o.morphTexture!.flipY=true;
  assert.equal(geometryIssue(o),"instanced-morph");
  o.morphTexture!.flipY=false;
  o.morphTexture!.image.data=new Float32Array(2);
  assert.equal(geometryIssue(o),"instanced-morph");
});

test("r188 receives the original instanced morphs, even with one visible copy",()=>{
  const g=new T.PlaneGeometry(), m=new T.MeshBasicMaterial({vertexColors:true});
  const p=g.attributes.position;
  const base=new T.InterleavedBufferAttribute(new T.InterleavedBuffer(new Float32Array(p.count*4),4),3,1);
  g.setAttribute("color",base);
  g.morphAttributes.position=[p.clone() as T.BufferAttribute];
  g.morphAttributes.color=[new T.Float32BufferAttribute(new Float32Array(p.count*3).fill(1),3)];
  const source=new T.Mesh(g,m), mesh=new T.InstancedMesh(g,m,2);
  for (const i of [0,1]) {
    source.morphTargetInfluences![0]=.25+i;
    mesh.setMorphAt(i,source);
    mesh.setColorAt(i,new T.Color(.5,0,1));
  }
  const target=mesh.morphTexture!, original=mesh.morphTargetInfluences;
  let calls=0, disposed=0;
  g.addEventListener("dispose",()=>disposed++);
  const renderer={renderObject(o:T.InstancedMesh,_s:unknown,_c:unknown,geometry:T.BufferGeometry){
    calls++;
    assert.equal(o,mesh);
    assert.equal(geometry,g);
    assert.equal(geometry.getAttribute("position"),p);
    assert.equal(geometry.morphTargetsRelative,false);
    assert.equal(geometry.morphAttributes.color![0].getX(0),1);
    assert.equal(geometry.getAttribute("color").getX(0),[0,.25,.5][calls-1]);
    assert.equal(o.morphTexture,target);
    assert.equal(o.morphTargetInfluences,original);
    const weight=calls===1 ? .25 : .5;
    assert.deepEqual(Array.from(target.image.data as Float32Array),[1-weight,weight,-.25,1.25]);
    assert.equal(o.instanceColor!.getX(0),.5);
    assert.equal(o.instanceColor!.getY(1),0);
  }} as unknown as T.WebGPURenderer;
  const unused=():never=>assert.fail("unexpected GPU allocation");
  const pass=new DeformationPass({} as GPUDevice,renderer,unused,unused);
  const draw=(count:number)=>{
    mesh.count=count;
    pass.draw(renderer,mesh,new T.Scene(),new T.Camera(),g,m,null,null!,null!,m,"lit");
  };
  draw(2);
  source.morphTargetInfluences![0]=.5;
  mesh.setMorphAt(0,source);
  target.needsUpdate=true;
  base.setXYZ(0,.25,0,.5);
  base.needsUpdate=true;
  draw(1);
  g.setAttribute("color",new T.Float32BufferAttribute(new Float32Array(p.count*3).fill(.5),3));
  draw(2);
  assert.equal(calls,3);
  pass.dispose();
  mesh.dispose();
  assert.equal(disposed,0);
  g.dispose();
  assert.equal(disposed,1);
});

test("a shared material refreshes all histories while UV and normal edits stay on their own mesh", () => {
  const motion = new MotionTable(true);
  const map = new T.Texture();
  const material = new T.MeshStandardMaterial({ map, roughnessMap: map });
  const a = new T.Mesh(new T.PlaneGeometry(), material);
  const b = new T.Mesh(new T.PlaneGeometry(), material);
  const draw = (order = [a, b]) => {
    motion.begin();
    const ids = new Map<typeof a, number>();
    for (const mesh of order) {
      const batch = motion.register(mesh, 1);
      if (batch.instances[0]) motion.retain(batch, 0);
      else motion.add(mesh, batch, 0, mesh.matrixWorld);
      ids.set(mesh, batch.instances[0]!.id);
    }
    return [ids.get(a), ids.get(b)];
  };
  const first = draw();
  assert.deepEqual(draw([b, a]), first);
  map.offset.x = 0.25;
  const moved = draw();
  assert.notEqual(moved[0], first[0]);
  assert.notEqual(moved[1], first[1]);
  assert.deepEqual(draw(), moved);
  a.geometry.getAttribute("uv").needsUpdate = true;
  const edited = draw([b, a]);
  assert.notEqual(edited[0], moved[0]);
  assert.equal(edited[1], moved[1]);
  b.geometry.setAttribute("normal", b.geometry.getAttribute("normal").clone());
  const normal = draw();
  assert.equal(normal[0], edited[0]);
  assert.notEqual(normal[1], edited[1]);
  material.color.g = 0.375;
  const recolored = draw([b, a]);
  assert.notEqual(recolored[0], normal[0]);
  assert.notEqual(recolored[1], normal[1]);
  map.channel = 1;
  const switched = draw();
  a.geometry.getAttribute("uv").needsUpdate = true;
  assert.deepEqual(draw(), switched);
  b.geometry.setAttribute("uv1", b.geometry.getAttribute("uv").clone());
  const added = draw();
  assert.equal(added[0], switched[0]);
  assert.notEqual(added[1], switched[1]);

  // A render target can acquire new pixels with no JS-side version bump.
  const target = new T.RenderTarget(1, 1);
  material.map = target.texture;
  const rendered = draw();
  const refreshed = draw([b, a]);
  assert.notEqual(refreshed[0], rendered[0]);
  assert.notEqual(refreshed[1], rendered[1]);
  assert.equal(material.version, 0);
  target.dispose();
  motion.dispose();
});

test("morph color updates invalidate just the edited instance and keep position-only changes reusable",()=>{
  const g=new T.PlaneGeometry();
  g.morphTargetsRelative=true;
  g.morphAttributes.position=[g.attributes.position.clone() as T.BufferAttribute];
  g.morphAttributes.color=[g.attributes.normal.clone() as T.BufferAttribute];
  const m=new T.MeshBasicMaterial({vertexColors:true});
  const template=new T.Mesh(g);
  const mesh=new T.InstancedMesh(g,m,3);
  for(let i=0;i<3;i++)mesh.setMorphAt(i,template);
  const motion=new MotionTable(true);
  const frame=()=>{
    motion.begin();
    const batch=motion.register(mesh,3);
    for(let i=0;i<3;i++)motion.add(mesh,batch,i,mesh.matrixWorld);
    return batch.instances.map(i=>i.id);
  };
  const first=frame();
  template.morphTargetInfluences![0]=.5;
  mesh.setMorphAt(1,template);
  mesh.morphTexture!.needsUpdate=true;
  const edited=frame();
  assert.equal(edited[0],first[0]);
  assert.notEqual(edited[1],first[1]);
  assert.equal(edited[2],first[2]);
  mesh.morphTexture!.needsUpdate=true;
  assert.deepEqual(frame(),edited);
  m.vertexColors=false;
  const position=frame();
  mesh.setMorphAt(0,template);
  mesh.morphTexture!.needsUpdate=true;
  assert.deepEqual(frame(),position);
  motion.dispose();
});

test("GPU mesh poses accept standard skinning and morph streams within the device limits",()=>{
  const g=new T.PlaneGeometry();
  const limits={maxStorageBufferBindingSize:65536,maxBufferSize:65536,maxComputeWorkgroupsPerDimension:64} as GPUSupportedLimits;
  const mesh=new T.Mesh(g);
  assert.equal(meshPose(mesh,limits),false);
  g.morphAttributes.position=[g.attributes.position.clone() as T.BufferAttribute];
  mesh.updateMorphTargets();
  assert.equal(meshPose(mesh,limits),true);
  assert.equal(meshPose(mesh,{...limits,maxStorageBufferBindingSize:64}),false);
  mesh.getVertexPosition=mesh.getVertexPosition.bind(mesh);
  assert.equal(meshPose(mesh,limits),false);
  const skin=new T.SkinnedMesh(g);
  const bone=new T.Bone();
  skin.add(bone);
  skin.bind(new T.Skeleton([bone]));
  assert.equal(meshPose(skin,limits),false);
  g.setAttribute("skinIndex",new T.Uint16BufferAttribute(new Uint16Array(16),4));
  g.setAttribute("skinWeight",new T.Float32BufferAttribute(new Float32Array(16),4));
  assert.equal(meshPose(skin,limits),true);
  skin.applyBoneTransform=skin.applyBoneTransform.bind(skin);
  assert.equal(meshPose(skin,limits),false);
});

test("hybrid vertex inputs are distinct from path skinning inputs and object values use the actual mesh", () => {
  const m = new T.MeshStandardNodeMaterial();
  const height = new T.DataTexture(new Uint8Array([255,255,255,255]),1,1);
  let calls = 0;
  const scale = uniform(0).onObjectUpdate(({object}) => {
    calls++;
    return object!.userData.weight;
  });
  m.positionNode = positionGeometry.add(vec3(vertexIndex.toFloat(),texture(height,uv()).r.mul(scale),0));
  const r = compileNodeMaterial(m,{hybrid:{}});
  assert.ok(r.vertex);
  assert.equal(r.vertex.perObject,true);
  assert.equal(calls,0);
  assert.deepEqual(r.vertex.textures,[height]);
  assert.match(r.vertex.code,/vert\.id/);
  assert.match(r.vertex.code,/textureSampleLevel/);
  const o = new T.Mesh(new T.PlaneGeometry(),m);
  o.userData.weight = 0.25;
  assert.equal(r.vertex.params({renderer:null,scene:null,camera:null,object:o,material:m,time:0})[0],0.25);
  assert.equal(calls,1);
  assert.equal(compileNodeMaterial(m).vertex,null);
  const target = new T.RenderTarget(1,1);
  m.positionNode = positionGeometry.add(texture(target.texture,uv()).xyz);
  const fallback = compileNodeMaterial(m,{hybrid:{}});
  assert.equal(fallback.vertex,null);
  assert.ok(fallback.dropped.some(s=>s.slot === "positionNode" && s.needs.some(n=>n.includes("texture"))));
  target.dispose();
});

test("independent deformations split by source material and retain stable draw keys", () => {
  const m = new T.MeshBasicNodeMaterial();
  m.positionNode = positionGeometry.add(vec3(uv(),0));
  const g = new T.PlaneGeometry(), o = new T.Mesh(g,m);
  const vertex = compileNodeMaterial(m,{hybrid:{}}).vertex;
  assert.equal(deformationIssue(o,m,vertex),undefined);
  assert.equal(deformationIssue(new T.InstancedMesh(g,m,2),m,vertex),undefined);
  assert.equal(deformationIssue(new T.SkinnedMesh(g,m),m,vertex),"position-stack");
  g.addGroup(0,3,0);
  g.addGroup(3,3,1);
  const grouped = new T.Mesh(g,[m,new T.MeshBasicMaterial()]);
  assert.equal(deformationIssue(grouped,m,vertex),undefined);
  const groups=new PositionGroups();
  assert.equal(groups.split(o),undefined);
  const first=groups.split(grouped)!;
  assert.equal(first.size,2);
  assert.ok(first.get(m)!.owner.id<0);
  assert.equal(first.get(undefined)!.owner,grouped);
  g.groups.reverse();
  g.addGroup(0,3,0);
  const reordered=groups.split(grouped)!;
  assert.equal(reordered.get(m)!.owner,first.get(m)!.owner);
  assert.equal(reordered.get(m)!.draws.length,2);
  grouped.material[1].visible=false;
  assert.equal(groups.split(grouped),undefined);
  g.deleteAttribute("uv");
  assert.equal(deformationIssue(o,m,vertex),"position-input");
});

test("ordinary alpha is a ray candidate per section and additive emission must opt in", () => {
  const g = new T.PlaneGeometry();
  g.addGroup(0,3,0);
  g.addGroup(3,3,1);
  const glass = new T.MeshBasicMaterial({transparent:true,depthWrite:false,opacity:0.38});
  const mesh = new T.Mesh(g,[new T.MeshBasicMaterial(),glass]);
  const layer = blendLayer(mesh,glass);
  assert.equal(layer,"normal");
  assert.equal(materialIssue(glass,true,undefined,false,layer),undefined);
  const parts: DrawSection[] = [];
  drawSections(mesh,(material,group,start,count) =>
    parts.push({material,group,start,count,layer:blendLayer(mesh,material)}));
  assert.deepEqual([...sectionPacket(g,parts,false)!],[0,3,0,3,3,1]);
  glass.blending = T.AdditiveBlending;
  assert.equal(blendLayer(mesh,glass),undefined);
  glass.userData.threeRTEffect = true;
  assert.equal(blendLayer(mesh,glass),"additive");
  mesh.userData.threeRTEffect = false;
  assert.equal(blendLayer(mesh,glass),undefined);
  glass.depthTest = false;
  glass.blending = T.NormalBlending;
  assert.equal(blendLayer(mesh,glass),undefined);
});

test("sprite centers, camera rotation, screen scaling and source material identity survive projection", () => {
  const c = new T.PerspectiveCamera(40,1,0.1,50);
  c.position.z=4;
  c.rotation.z=Math.PI/2;
  const sprite=new T.Sprite(new T.SpriteMaterial({rotation:Math.PI/2,sizeAttenuation:false}));
  sprite.center.set(0,1);
  sprite.scale.set(2,1,1);
  sprite.updateMatrixWorld(true);
  const fx=new RayEffects();
  fx.begin(c,512);
  assert.equal(effectSettings(sprite,sprite.material),undefined);
  sprite.material.userData.threeRTEffect = true;
  assert.deepEqual(effectSettings(sprite,sprite.material),{});
  const quad=fx.add(sprite,sprite.material,{});
  assert.ok(quad instanceof T.InstancedMesh);
  assert.equal(quad.material,sprite.material);
  assert.equal(sprite.parent,null);
  const mat=new T.Matrix4();
  quad.getMatrixAt(0,mat);
  const center=new T.Vector3().setFromMatrixPosition(mat);
  assert.ok(center.distanceTo(new T.Vector3(-4,2,0)) < 1e-6);
  assert.deepEqual(new T.Vector3().setFromMatrixScale(mat).toArray(),[8,4,1]);
  fx.dispose();
});

test("point proxies select indexed draw ranges, carry alpha, and default to one projected pixel", () => {
  const c = new T.PerspectiveCamera(90,1,0.1,50);
  const g = new T.BufferGeometry();
  g.setAttribute("position",new T.Float32BufferAttribute([1,2,-3, 0,0,-10],3));
  g.setAttribute("color",new T.Uint8BufferAttribute([255,0,0,255, 0,255,0,128],4,true));
  g.setIndex([0,1]);
  g.setDrawRange(1,1);
  const points=new T.Points(g,new T.PointsMaterial({vertexColors:true}));
  points.updateMatrixWorld();
  const fx=new RayEffects();
  fx.begin(c,200);
  const batch=fx.add(points,points.material,{});
  assert.ok(batch instanceof T.InstancedMesh);
  const matrix = new T.Matrix4();
  batch.getMatrixAt(0,matrix);
  assert.ok(Math.abs(matrix.elements[0]-0.1)<1e-6);
  assert.equal(matrix.elements[14],-10);
  assert.ok(Math.abs(batch.instanceColor!.getW(0)-128/255)<1e-6);
  assert.equal(fx.add(points,points.material,{diameter:0}),"effect-input");
  assert.equal(fx.add(points,points.material,{diameter:2}),batch);
  batch.getMatrixAt(0,matrix);
  assert.equal(matrix.elements[0],2);
  fx.dispose();
});

test("deformed geometry disallows temporal reuse on revision changes without invalidating unrelated rows", () => {
  const motion = new MotionTable();
  const o = new T.Mesh(new T.PlaneGeometry(),new T.MeshStandardMaterial());
  function frame(revision:number) {
    motion.begin();
    const batch = motion.register(o,1);
    motion.add(o,batch,0,o.matrixWorld,o.geometry,undefined,revision);
    return batch.instances[0]!.id;
  }
  const first = frame(1);
  const stable = frame(1);
  assert.equal(first,stable);
  assert.notEqual(frame(2),stable);
  motion.dispose();
});

test("rays find the movement of what they hit, until it stops", () => {
  const usage = Object.getOwnPropertyDescriptor(globalThis, "GPUBufferUsage");
  if (!usage) Object.defineProperty(globalThis, "GPUBufferUsage", { value: { STORAGE: 1, COPY_DST: 2 }, configurable: true });
  // What the buffer holds once all uploads are done.
  const seen = new Float32Array(64);
  const device = {
    limits: { maxStorageBufferBindingSize: 2 ** 27 },
    createBuffer: ({ size }: { size: number }) => ({ size, destroy() {} }),
    queue: { writeBuffer: (_: GPUBuffer, offset: number, data: Float32Array, start = 0, count = data.length - start) =>
      seen.set(data.subarray(start, start + count), offset / 4) },
  } as unknown as GPUDevice;
  const motion = new MotionTable();
  const still = new T.Mesh(new T.PlaneGeometry(), new T.MeshStandardMaterial()), ball = still.clone();
  const gather = (slots: Map<T.Mesh, number>) => {
    motion.begin();
    for (const [mesh, slot] of slots) {
      const batch = motion.register(mesh, 1);
      motion.add(mesh, batch, 0, mesh.matrixWorld);
      motion.place(batch, 0, slot);
    }
  };
  const frame = (step: number, slots = new Map([[still, 3], [ball, 7]])) => {
    ball.position.x += step;
    ball.updateMatrixWorld();
    gather(slots);
    motion.end();
    motion.movers.upload(device);
    return [seen[3], seen[7], seen[9]];
  };
  try {
    assert.deepEqual(frame(0), [0, 0, 0]);
    assert.deepEqual(frame(0.1), [0, 2, 0]);
    assert.deepEqual(frame(0.1), [0, 2, 0]);
    // Its instance can change places, and so can its row.
    assert.deepEqual(frame(0.1, new Map([[ball, 9], [still, 3]])), [0, 0, 1]);
    // Rays do not meet every instance.
    assert.deepEqual(frame(0.1, new Map([[ball, -1], [still, 3]])), [0, 0, 0]);
    assert.deepEqual(frame(0), [0, 0, 0]);
    // Nothing is left behind by a frame that broke off, or by a mesh that is gone.
    frame(0.1);
    ball.position.x += 0.1;
    ball.updateMatrixWorld();
    gather(new Map([[ball, 9]]));
    assert.deepEqual(frame(0, new Map([[still, 3]])), [0, 0, 0]);
  } finally {
    motion.dispose();
    if (!usage) delete (globalThis as { GPUBufferUsage?: unknown }).GPUBufferUsage;
  }
});

test("deformed meshes share only matching rest streams and reupload every edited source once",()=>{
  const freed=new Set<GPUBuffer>(), uploads:GPUBuffer[]=[];
  const device={
    createBuffer({size}:{size:number}) {
      const buffer={size,destroy(){assert.ok(!freed.has(buffer));freed.add(buffer)}} as GPUBuffer;
      return buffer;
    },
    queue:{writeBuffer(buffer:GPUBuffer){assert.ok(!freed.has(buffer));uploads.push(buffer)}},
  } as unknown as GPUDevice;
  const usage=Object.getOwnPropertyDescriptor(globalThis,"GPUBufferUsage");
  if(!usage) Object.defineProperty(globalThis,"GPUBufferUsage",{value:{STORAGE:1,COPY_DST:2},configurable:true});
  try {
    const inputs=new DeformationInputs(true), g=new T.PlaneGeometry();
    const a=g.attributes.position,b=g.attributes.normal;
    inputs.begin(1);
    const first=inputs.rest(device,g,[a,b]), faces=inputs.faces(device,g.index,g.index!.count);
    assert.equal(first.magnitude,1);
    for(let i=0;i<50;i++) {
      assert.equal(inputs.rest(device,g,[a,b]),first);
      assert.equal(inputs.faces(device,g.index,g.index!.count),faces);
    }
    assert.equal(uploads.length,2);
    assert.equal(inputs.bytes,first.buffer.size+faces.buffer.size);
    const other=inputs.rest(device,g,[b,a]);
    assert.notEqual(first.buffer,other.buffer);
    assert.notEqual(inputs.faces(device,null,6),faces);
    inputs.begin(2);
    a.setX(0,-42);
    assert.equal(inputs.rest(device,g,[a,b]).changed,1);
    assert.equal(first.magnitude,1); // No upload before needsUpdate.
    assert.equal(inputs.faces(device,g.index,6).changed,1);
    assert.equal(inputs.bytes,0);
    a.needsUpdate=true;
    g.index!.needsUpdate=true;
    inputs.begin(3);
    assert.ok(freed.has(other.buffer));
    assert.equal(inputs.rest(device,g,[a,b]).changed,3);
    assert.equal(first.magnitude,42);
    assert.equal(inputs.faces(device,g.index,6).changed,3);
    assert.equal(inputs.bytes,first.buffer.size+faces.buffer.size);
    const replacement=a.clone();
    g.setAttribute("position",replacement);
    inputs.begin(4);
    const changed=inputs.rest(device,g,[a,b]);
    assert.notEqual(changed.buffer,first.buffer);
    (replacement as T.BufferAttribute).setUsage(T.DynamicDrawUsage);
    replacement.setX(0,NaN);
    inputs.begin(5);
    assert.equal(inputs.rest(device,g,[a,b]).changed,5);
    assert.ok(Number.isNaN(changed.magnitude));
    assert.equal(inputs.rest(device,g,[a,b]).buffer,changed.buffer);
    assert.equal(inputs.bytes,first.buffer.size);
    inputs.dispose();
    assert.equal(freed.size,5);
  } finally {
    if(!usage)Reflect.deleteProperty(globalThis,"GPUBufferUsage");
  }
});

test("attached rigs skip rigid placement, but preserve bone, morph, reparenting and external poses",()=>{
  const usage=Object.getOwnPropertyDescriptor(globalThis,"GPUBufferUsage");
  if(!usage)Object.defineProperty(globalThis,"GPUBufferUsage",{value:{STORAGE:1,COPY_DST:2},configurable:true});
  const device={createBuffer:()=>({}),queue:{writeBuffer(){}}} as unknown as GPUDevice;
  try {
    const mesh=new T.SkinnedMesh(new T.PlaneGeometry(),new T.MeshBasicMaterial());
    const joint=new T.Bone(), middle=new T.Group(), tip=new T.Bone();
    mesh.add(joint); joint.add(middle); middle.add(tip);
    mesh.bind(new T.Skeleton([joint,tip]));
    mesh.morphTargetInfluences=[0];
    const pose=new MeshPose(device,poseWords(mesh));
    const read=()=>{mesh.updateMatrixWorld(true);return pose.update(device,mesh)};
    assert.ok(read());
    mesh.position.set(1,2,3);
    mesh.rotation.set(.2,.5,.9);
    mesh.scale.set(1,2,3);
    assert.equal(read(),0);
    middle.position.y=.1;
    assert.ok(read());
    tip.rotation.z=.2;
    assert.ok(read());
    mesh.morphTargetInfluences[0]=.3;
    assert.ok(read());
    mesh.skeleton.boneInverses[0].elements[12]=1;
    assert.ok(read());
    assert.equal(read(),0);
    joint.add(tip);
    assert.ok(read());
    mesh.position.x=2;
    assert.equal(read(),0);
    mesh.bindMode=T.DetachedBindMode;
    assert.ok(read());
    mesh.position.x=3;
    assert.ok(read());
    mesh.bindMode=T.AttachedBindMode;
    const external=new T.Group();
    external.add(joint);
    external.updateMatrixWorld(true);
    const detached=new MeshPose(device,poseWords(mesh));
    mesh.updateMatrixWorld(true);
    assert.ok(detached.update(device,mesh));
    external.position.y=.1;
    external.updateMatrixWorld(true);
    assert.ok(detached.update(device,mesh));
    mesh.add(joint);
    tip.matrixWorldAutoUpdate=false;
    const manual=new MeshPose(device,poseWords(mesh));
    mesh.updateMatrixWorld(true);
    assert.ok(manual.update(device,mesh));
    tip.matrixWorld.elements[13]+=1;
    assert.ok(manual.update(device,mesh));
  } finally {
    if(!usage)Reflect.deleteProperty(globalThis,"GPUBufferUsage");
  }
});

test("cached vertex inputs are checked against the current geometry", () => {
  const g = new T.PlaneGeometry();
  const m = new T.MeshStandardNodeMaterial();
  const mesh = new T.Mesh(g, m);
  const normal = g.getAttribute("normal");
  const texcoord = g.getAttribute("uv");
  m.positionNode = positionGeometry.add(normalLocal.mul(0.1));
  const alongNormal = compileNodeMaterial(m, { hybrid: {} }).vertex;
  assert.ok(alongNormal);
  m.positionNode = positionGeometry.add(vec3(uv(), 0));
  const alongUV = compileNodeMaterial(m, { hybrid: {} }).vertex;
  assert.ok(alongUV);

  assert.equal(deformationIssue(mesh, m, alongNormal), undefined);
  g.deleteAttribute("normal");
  assert.equal(deformationIssue(mesh, m, alongNormal), "position-input");
  assert.equal(deformationIssue(mesh, m, alongUV), undefined);
  g.setAttribute("normal", normal);
  g.setAttribute("uv", new T.BufferAttribute(new Float32Array(2), 2));
  assert.equal(deformationIssue(mesh, m, alongNormal), undefined);
  assert.equal(deformationIssue(mesh, m, alongUV), "position-input");
  g.setAttribute("uv", texcoord);
  assert.equal(deformationIssue(mesh, m, alongUV), undefined);
});
