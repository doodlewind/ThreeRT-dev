import test from "node:test";
import assert from "node:assert/strict";
import * as T from "three/webgpu";
import {
  attribute, float, fwidth, instanceIndex, output, positionGeometry, screenUV, storage,
  texture3D, uniform, userData, vec2, vec3,
} from "three/tsl";
import { compileNodeMaterial } from "../src/tsl.ts";
import { MaterialWarmup, renderRasterView } from "../src/hybrid.ts";
import { HitAttributes, inputShape, resolver, type Dependency } from "../src/hybrid/scene/attributes.ts";
import { HitMedia } from "../src/hybrid/materials/media.ts";
import { ViewParams, volumeCapacity } from "../src/hybrid/view/view.ts";
import { SurfaceDispatch, SurfacePrograms } from "../src/hybrid/materials/programs.ts";
import { HitTextures } from "../src/hybrid/scene/surface.ts";
import { Rows } from "../src/hybrid/graph/rows.ts";
import { MotionTable } from "../src/hybrid/view/motion.ts";
import type { NodeMaterialFrame } from "../src/types.ts";

const frame: NodeMaterialFrame = { camera:null,scene:null,renderer:null,material:null,object:null,time:0 };
function enamel(value: number) {
  const m = new T.MeshPhysicalNodeMaterial();
  const amount = uniform(value);
  m.iridescenceNode = amount;
  m.roughnessNode = amount.mul(0.3);
  return { amount, fn:compileNodeMaterial(m, { hybrid:{} }) };
}

test("all physical node outputs exposed by r188 can participate in one secondary material",()=>{
  const physical = new T.MeshPhysicalNodeMaterial();
  const standard = new T.MeshStandardNodeMaterial();
  const slots = Object.keys(physical).filter(key=>key.endsWith("Node") && !(key in standard));
  assert.equal(slots.length,19);
  for (const slot of slots) {
    const value = slot==="anisotropyNode" ? vec2(0,0.3)
      : /ColorNode$|NormalNode$|^sheenNode$/.test(slot) ? vec3(0.2,0.1,0.9) : float(0.63);
    Reflect.set(physical,slot,value);
  }
  const fn = compileNodeMaterial(physical,{hybrid:{}});
  assert.deepEqual(fn.dropped,[]);
  assert.deepEqual(fn.used.toSorted(),slots.toSorted());
});

test("secondary programs share generated code without sharing uniforms or closures",()=>{
  const a = enamel(0.2), b = enamel(0.9);
  assert.deepEqual(a.fn.dropped,[]);
  assert.equal(a.fn.name,b.fn.name);
  assert.equal(a.fn.params(frame)[0],0.2);
  assert.equal(b.fn.params(frame)[0],0.9);
  a.amount.value = 0.45;
  assert.equal(a.fn.params(frame)[0],0.45);
  assert.equal(b.fn.params(frame)[0],0.9);
  const p = new SurfacePrograms();
  p.begin();
  assert.equal(p.use(a.fn),p.use(b.fn));
  p.finish();
  assert.equal(p.size,1);
  const [saved] = p.programs;
  assert.deepEqual(Object.keys(saved!).sort(),["afterLighting","code","decal","helpers","name","slot"]);
  assert.throws(()=>p.use({...a.fn,code:"different"}),/same program name/);
});

test("storage and 3D texture layouts consider only programs reached by this pass", () => {
  const values = new T.StorageBufferAttribute(new Float32Array(12), 3);
  const read = storage(values, "vec3").toReadOnly().element(instanceIndex);
  const field = new T.Data3DTexture(new Uint8Array(8), 2, 2, 2);
  const m = new T.MeshStandardNodeMaterial();
  const compile = () => {
    const fn = compileNodeMaterial(m, { hybrid: { extraResources: true } });
    assert.deepEqual(fn.dropped, []);
    return fn;
  };
  const p = new SurfacePrograms();
  p.begin();
  const plain = p.use({ name: "plain", code: "/* rtStorage( sampleField( */", helpers: "" });
  m.opacityNode = read.r;
  m.outputNode = output.mul(texture3D(field, vec3(0), 0));
  const mask = p.use(compile());
  m.opacityNode = null;
  m.outputNode = output.mul(read.r);
  const grade = p.use(compile());
  p.finish();
  assert.equal(p.usesStorage(new Set([plain, grade])), false);
  assert.equal(p.usesStorage(new Set([mask])), true);
  assert.equal(p.usesFields(), true);
  assert.equal(p.usesFields(new Set([plain, mask, grade])), false);
  p.begin();
  p.use(compile());
  p.finish();
  assert.equal(p.usesStorage(), true);
  assert.equal(p.usesFields(), false);
  m.colorNode = read;
  const shared = compile();
  assert.equal(shared.bindings?.storage, "surface");
  assert.deepEqual(shared.storage?.map(b => b.node.value), [values]);
  p.begin();
  p.use(shared);
  assert.throws(() => p.use({ ...shared, bindings: { storage: "lighting" } }), /same program name/);
  p.begin();
  p.use({ name: "plain", code: "/* rtStorage( sampleField( */", helpers: "" });
  p.finish();
  assert.equal(p.usesStorage(), false);
  assert.equal(p.usesFields(), false);

  // A rejected slot must also release the binding scope.
  m.outputNode = null;
  m.colorNode = read.mul(fwidth(float(1)));
  m.roughnessNode = float(0.5);
  const reduced = compileNodeMaterial(m, { hybrid: { extraResources: true } });
  assert.deepEqual(reduced.used, ["roughnessNode"]);
  assert.equal(reduced.bindings, undefined);
  assert.equal(reduced.storage, undefined);
});

test("in-flight visibility compares executable cases and coverage even when slots are recycled", () => {
  const p = new SurfacePrograms();
  const shader = (name: string) => ({ name, code: "// " + name, helpers: "" });
  const a = shader("opaque"), b = shader("leaves"), c = shader("glass");
  p.begin();
  const first = p.use(a), second = p.use(b);
  p.finish();
  const coverage = new Set([second]);
  const ready = new SurfaceDispatch("layout", p, coverage);
  coverage.clear();
  assert.deepEqual(ready.missing(p, coverage), new Set([second]));
  assert.deepEqual(ready.missing(p, new Set([first, second])), new Set([first]));
  p.begin();
  p.use(a);
  p.finish();
  assert.equal(ready.missing(p, coverage), undefined);
  p.begin();
  p.use(a);
  const third = p.use(c);
  p.finish();
  assert.deepEqual(ready.missing(p, coverage), new Set([third]));
  p.begin();
  p.use(a);
  const recycled = p.use(shader("another mask"));
  p.finish();
  assert.equal(recycled, second);
  assert.deepEqual(ready.missing(p, new Set([recycled])), new Set([recycled]));
  p.begin();
  p.use(a, true);
  p.finish();
  assert.deepEqual(ready.missing(p, coverage), new Set([first]));
});

test("reordered draws, subsets, decals and streamed programs retain valid bounded slots",()=>{
  const p = new SurfacePrograms();
  const shader = (n:string)=>({ name:n,code:"// "+n,helpers:"" });
  const a = shader("copper"), b = shader("enamel");
  p.begin();
  const first = p.use(a), second = p.use(b,true);
  const key = p.finish();
  assert.notEqual(first,second);
  assert.match(p.cases(true), /enamel/);
  assert.doesNotMatch(p.cases(true), /copper/);
  assert.doesNotMatch(p.cases(false,new Set([first])), /enamel/);
  p.begin();
  assert.equal(p.use(b),second);
  assert.equal(p.use(a),first);
  assert.equal(p.finish(),key);
  p.begin();
  p.use(a);
  assert.equal(p.finish(),key);
  assert.equal(p.count,1);
  assert.equal(p.size,2);
  for(let k=0;k<1000;k++) {
    p.begin();
    assert.equal(p.use(a),first);
    const slot = p.use(shader("new"+k));
    assert.ok(slot!==first && slot>0 && slot<=3);
    p.finish();
    assert.equal(p.size,2);
  }
  p.begin();
  assert.equal(p.finish(),"");
  assert.equal(p.size,0);
});

test("per-object uniforms and userData are read from real meshes and never probed during compilation",()=>{
  const a = new T.Mesh(), b = new T.Mesh();
  a.userData.gloss = 0.12;
  b.userData.gloss = 0.52;
  const calls: unknown[] = [];
  const weight = uniform(0).onObjectUpdate(({object})=>{
    calls.push(object);
    return object === a ? 0.18 : 0.73;
  });
  const m = new T.MeshPhysicalNodeMaterial();
  m.roughnessNode = userData("gloss","float") as unknown as T.Node<"float">;
  m.sheenNode = vec3(weight);
  const fn = compileNodeMaterial(m,{hybrid:{}});
  assert.deepEqual(fn.dropped,[]);
  assert.equal(fn.perObject,true);
  assert.equal(calls.length,0);
  const read = (object:T.Mesh) => fn.params({...frame,object,material:m}).slice(0,2).sort();
  assert.deepEqual(read(a),[0.12,0.18]);
  assert.deepEqual(read(b),[0.52,0.73]);
  a.userData.gloss = 0.29;
  assert.deepEqual(read(a),[0.18,0.29]);
  assert.deepEqual(calls,[a,b,a]);
});

test("independent unsupported inputs leave valid TSL slots working and release unused attributes",()=>{
  const g = new T.PlaneGeometry();
  g.setAttribute("paint",new T.Float32BufferAttribute(new Float32Array(12),3));
  g.setAttribute("bad",new T.Float32BufferAttribute(new Float32Array(4),1));
  const m = new T.MeshPhysicalNodeMaterial();
  m.colorNode = attribute("paint","vec3");
  m.roughnessNode = screenUV.x.add(attribute("bad","float"));
  m.sheenRoughnessNode = float(0.34);
  m.positionNode = positionGeometry.add(vec3(0,0,attribute("bad","float")));
  const reads:Dependency[]=[];
  const fn = compileNodeMaterial(m,{hybrid:{attribute:resolver(g,1,reads)}});
  assert.deepEqual(fn.dropped.map(x=>x.slot),["roughnessNode"]);
  assert.deepEqual(fn.used,["colorNode","sheenRoughnessNode","positionNode"]);
  assert.deepEqual(fn.attributes?.map(x=>x.name),["paint"]);
  assert.deepEqual(fn.vertex?.attributes?.map(x=>x.name),["bad"]);
  assert.ok(reads.some(x=>x.name==="paint" && x.signature===3));
  g.deleteAttribute("paint");
  assert.equal(inputShape(g,1,"paint"),0);
  const missing = compileNodeMaterial(m,{hybrid:{attribute:resolver(g,1,[])}});
  assert.deepEqual(missing.used,["sheenRoughnessNode","positionNode"]);
  assert.deepEqual(missing.dropped.map(x=>x.slot),["colorNode","roughnessNode"]);
});

function transfer(words: number) {
  const bytes = new Uint32Array(words);
  const spans: number[][] = [];
  const device = {queue:{
    writeBuffer(_:GPUBuffer,offset:number,src:Uint32Array|Float32Array,start:number,n:number) {
      bytes.set(new Uint32Array(src.buffer,src.byteOffset+4*start,n),offset/4);
      spans.push([offset,n*4]);
    },
  }} as unknown as GPUDevice;
  const buffer = {size:bytes.byteLength} as GPUBuffer;
  return {bytes,asFloats:new Float32Array(bytes.buffer),spans,device,buffer};
}

test("one layout retains original indices, normalized interleaved attributes and instance divisors",()=>{
  const g = new T.PlaneGeometry();
  const ramp = new T.InterleavedBuffer(new Uint8Array([5,255,5,128,5,63,5,0]),2);
  g.setAttribute("ramp",new T.InterleavedBufferAttribute(ramp,1,1,true));
  const instanced = new T.InstancedBufferAttribute(new Float32Array([0.25,0.75]),1,false,2);
  g.setAttribute("gain",instanced);
  assert.equal(inputShape(g,4,"gain"),-1);
  assert.equal(inputShape(g,5,"gain"),0);
  const resolve = resolver(g,4,[]);
  const inputs = [resolve("ramp")!,resolve("gain")!];
  const table = new HitAttributes();
  const {device,buffer,bytes,asFloats} = transfer(100);
  table.buffer = buffer;
  const gather = () => {
    table.begin();
    const first = table.add(g,inputs,0);
    assert.equal(table.add(g,inputs,0),first);
    table.layout(buffer.size);
    return table.upload(device);
  };
  assert.equal(gather(),(1+2+2+4+2)*16);
  assert.equal(bytes[3],3);
  assert.deepEqual(Array.from(bytes.slice(12,15)),Array.from(g.index!.array.slice(0,3)));
  assert.equal(bytes[4],5);
  assert.equal(bytes[9],2);
  assert.equal(asFloats[20],1);
  assert.equal(asFloats[24],Math.fround(128/255));
  assert.equal(asFloats[36],0.25);
  assert.equal(asFloats[40],0.75);
  assert.equal(gather(),0);
  ramp.array[1]=0;
  ramp.needsUpdate=true;
  assert.equal(gather(),176);
  assert.equal(asFloats[20],0);
  assert.equal(gather(),0);
  instanced.setUsage(T.DynamicDrawUsage);
  assert.equal(gather(),176);
  assert.equal(gather(),176);
});

test("the vertices of uv1 to uv3 say where they are, for the levels of their textures",()=>{
  const g = new T.PlaneGeometry(2,6);
  g.translate(10,0,-3);
  g.setAttribute("uv1",g.getAttribute("uv"));
  const table = new HitAttributes();
  const {device,buffer,bytes,asFloats} = transfer(64);
  table.buffer = buffer;
  const gather = () => {
    table.begin();
    const slot = table.add(g,undefined,2)!;
    table.layout(buffer.size);
    return table.upload(device) && slot.offset*4;
  };
  const read = (at: number) => {
    const rows = at + 4*bytes[at+4]!, scale = asFloats[at+6]!;
    return Array.from({length:4},(_,k) => {
      const lo = bytes[rows+4*k+2]!, hi = bytes[rows+4*k+3]!;
      return [lo & 0x1fffff, lo >>> 21 | (hi & 0x3ff) << 11, hi >>> 10].map(x => x/scale);
    });
  };
  const near = (a: number[][], b: number[][]) => a.flat().forEach((x,i) => assert.ok(Math.abs(x-b.flat()[i]!) < 1e-5, `${a} ${b}`));
  // From the least corner on. It takes no rows of its own.
  near(read(gather()),[[0,6,0],[2,6,0],[0,0,0],[2,0,0]]);
  assert.equal(table.bytes,(1+1+2+4)*16);
  assert.equal(gather(),0);
  g.getAttribute("position").setXYZ(0,9,3,2);
  g.getAttribute("position").needsUpdate = true;
  near(read(gather()),[[0,6,5],[2,6,0],[0,0,0],[2,0,0]]);
  // Without an extent or with one that is no number nothing is known.
  for (const x of [NaN,Infinity,0]) {
    g.setAttribute("position",new T.Float32BufferAttribute(new Float32Array(12).fill(x),3));
    assert.equal(asFloats[gather()+6],0);
  }
});

test("a named UV already used by a node is not duplicated for a standard texture",()=>{
  const g = new T.PlaneGeometry();
  g.setAttribute("uv2",g.getAttribute("uv"));
  const table = new HitAttributes();
  table.begin();
  const b = table.add(g,[resolver(g,1,[])("uv2")!],4)!;
  assert.deepEqual(b.channels,[0,1,0]);
  assert.equal(b.inputs.length,1);
  assert.equal(table.add(g,undefined,2),undefined);
  table.layout(1<<20);
  assert.equal(table.bytes,8*16);
  table.begin();
  table.layout(1<<20);
  assert.equal(table.bytes,0);
});

test("cached attribute plans follow replacement buffers and available UV channels",()=>{
  const g = new T.PlaneGeometry();
  const extra = g.getAttribute("uv").clone();
  const inputs = [resolver(g,1,[])("uv")!];
  const table = new HitAttributes();
  const {device,buffer} = transfer(128);
  table.buffer = buffer;
  const collect = () => {
    table.begin();
    const slot = table.add(g,inputs,4)!;
    table.layout(buffer.size);
    return {slot,bytes:table.upload(device)};
  };
  assert.deepEqual(collect().slot.channels,[0,0,0]);
  assert.equal(collect().bytes,0);
  g.setAttribute("uv2",extra);
  const both = collect();
  assert.deepEqual(both.slot.channels,[0,2,0]);
  assert.equal(both.slot.inputs[1],extra);
  assert.ok(both.bytes);
  assert.equal(collect().bytes,0);
  const replacement = extra.clone();
  replacement.setXY(0,0.25,0.5);
  assert.equal(replacement.version,extra.version);
  g.setAttribute("uv2",replacement);
  const changed = collect();
  assert.equal(changed.slot.inputs[1],replacement);
  assert.ok(changed.bytes);
  g.deleteAttribute("uv2");
  assert.deepEqual(collect().slot.channels,[0,0,0]);
  assert.equal(collect().bytes,0);
});

test("secondary maps share samplers and refresh their bindings on filter-only edits",t=>{
  for (const [key,value] of Object.entries({
    GPUBufferUsage:{COPY_DST:8,STORAGE:128}, GPUTextureUsage:{TEXTURE_BINDING:4},
  })) if (!(key in globalThis)) {
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{ Reflect.deleteProperty(globalThis,key); });
  }
  const device = {
    limits:{maxSampledTexturesPerShaderStage:32,maxSamplersPerShaderStage:16,maxTextureArrayLayers:256,
      maxStorageBufferBindingSize:1<<20},
    createSampler:(s:GPUSamplerDescriptor)=>s, createBuffer:({size}:GPUBufferDescriptor)=>({size,destroy(){}}),
    queue:{writeBuffer(){}},
  } as unknown as GPUDevice;
  const renderer = {initTexture(){}} as unknown as T.WebGPURenderer;
  const image = {sampleCount:1,dimension:"2d",depthOrArrayLayers:1,usage:4,format:"rgba8unorm",mipLevelCount:3,
    width:4,height:4,createView(){return {}}} as unknown as GPUTexture;
  const maps = new HitTextures(renderer,device,texture=>
    texture instanceof T.CubeTexture ? {...image,depthOrArrayLayers:6} :
    texture instanceof T.Data3DTexture ? {...image,dimension:"3d"} : image);
  t.after(()=>maps.dispose());
  const a = new T.DataTexture(null,4,4), b = new T.DataTexture(null,4,4);
  a.minFilter = b.minFilter = T.NearestMipmapLinearFilter;
  function gather() {
    maps.begin();
    maps.add(a);
    maps.add(b);
    maps.upload();
    const found = maps.resources();
    assert.ok(!found.linearSampler);
    return Object.keys(found).filter(name=>name.startsWith("filter")).map(name=>found[name]);
  }
  const [first,second] = gather();
  const clamped = {addressModeU:"clamp-to-edge",addressModeV:"clamp-to-edge",maxAnisotropy:1};
  assert.deepEqual(first,{magFilter:"nearest",minFilter:"nearest",mipmapFilter:"linear",...clamped});
  assert.equal(first,second);
  const version = maps.version;
  assert.equal(gather()[0],first);
  assert.equal(maps.version,version);
  b.minFilter = T.LinearMipmapNearestFilter;
  const [same,changed] = gather();
  assert.equal(same,first);
  assert.deepEqual(changed,{magFilter:"nearest",minFilter:"linear",mipmapFilter:"nearest",...clamped});
  assert.ok(maps.version>version);
  b.minFilter = a.minFilter;
  assert.equal(gather()[1],first);
  // The sampler repeats a map across its edge, and reads more of it at a flat angle. Only one that filters all its levels can.
  b.wrapS = T.RepeatWrapping;
  b.wrapT = T.MirroredRepeatWrapping;
  b.anisotropy = 8;
  assert.deepEqual(gather()[1],{...first,addressModeU:"repeat",addressModeV:"mirror-repeat"});
  b.magFilter = T.LinearFilter;
  b.minFilter = T.LinearMipmapLinearFilter;
  assert.deepEqual(gather()[1],{magFilter:"linear",minFilter:"linear",mipmapFilter:"linear",
    addressModeU:"repeat",addressModeV:"mirror-repeat",maxAnisotropy:8});

  // Cubes share a sampler. Fields consume one each. The last map slot
  // holds the overflow array, whose sampler is shared with the cubes.
  maps.begin();
  for (let i=0;i<8;i++) {
    const cube = new T.CubeTexture();
    Object.assign(cube, { isRenderTargetTexture: true });
    assert.equal(maps.add(cube),-1-i);
  }
  for (let i=0;i<12;i++) assert.equal(maps.add(new T.DataTexture(null,4,4)),i+1);
  assert.equal(maps.direct,12);
  for (let i=0;i<8;i++) assert.equal(maps.add(new T.Data3DTexture(null,4,4,4)),-9-i);
  assert.equal(maps.direct,7);
  assert.equal(maps.packed,5);
});

test("sparse rows send only changed words even after a cancelled frame",()=>{
  const {device,buffer,spans,asFloats} = transfer(512);
  const rows = new Rows(96,true);
  rows.buffer = buffer;
  const data = new Float32Array(96);
  rows.begin();
  data[26]=2;
  rows.set(3,data);
  assert.equal(rows.upload(device),4);
  assert.deepEqual(spans,[[4*(96*3+26),4]]);
  rows.begin();
  data[27]=7;
  rows.set(3,data);
  rows.begin();
  data[25]=1;
  rows.set(3,data);
  assert.equal(rows.upload(device),12);
  assert.deepEqual(Array.from(asFloats.slice(3*96+25,3*96+28)),[1,2,7]);
  rows.begin();
  rows.set(3,data);
  assert.equal(rows.upload(device),0);
});

test("bounded media use world distance, handle singular transforms and clear old fog flags",()=>{
  const media = new HitMedia();
  const buffer = ViewParams.create();
  const scene = new T.Scene();
  scene.fog = new T.Fog(0xabcdef,1,8);
  media.begin(scene,buffer);
  assert.equal(media.fog,true);
  const v = {shape:"box" as const,color:0xff0000,density:2,intensity:0.25};
  const parent = new T.Group(), child = new T.Group();
  parent.scale.set(-3,2,0.5);
  parent.position.set(4,1,2);
  child.scale.set(2,1,2);
  parent.add(child);
  parent.updateMatrixWorld();
  media.add(child,v,buffer);
  assert.equal(media.count,1);
  const world = new T.Vector3(1,0,-1).applyMatrix4(child.matrixWorld);
  const local = world.applyMatrix4(new T.Matrix4().fromArray(buffer.media[0].worldToLocal));
  assert.ok(local.distanceTo(new T.Vector3(1,0,-1))<1e-5);
  assert.deepEqual(Array.from(buffer.media[0].scattering),[0.25,0,0,-2]);
  for (let k=0;k<volumeCapacity;k++) media.add(child,v,buffer);
  assert.equal(media.count,volumeCapacity);
  assert.equal(media.skipped,1);
  scene.fog = null;
  media.begin(scene,buffer);
  assert.equal(media.fog,false);
  assert.equal(buffer.mediaCount,0);
  child.scale.y=0;
  parent.updateMatrixWorld();
  media.add(child,v,buffer);
  media.add(new T.Group(),{...v,density:Infinity},buffer);
  media.add(new T.Group(),{...v,density:0},buffer);
  assert.equal(media.count,0);
  assert.equal(media.skipped,2);
});

test("dynamic node and view-dependent physical layers reject stale reflection color while retaining motion",()=>{
  const motion = new MotionTable(true);
  const node = new T.MeshBasicNodeMaterial();
  node.colorNode=vec3(uniform(0.5));
  for (const [m,safe] of [[node,false],[new T.MeshPhysicalMaterial({sheen:1}),false],
      [new T.MeshBasicMaterial(),true],[new T.MeshStandardMaterial(),true]] as const) {
    const obj = new T.Mesh(new T.BoxGeometry(),m);
    let first = 0;
    for (let i=0;i<2;i++) {
      motion.begin();
      const batch = motion.register(obj,1);
      obj.position.x = i;
      obj.updateMatrixWorld();
      motion.add(obj,batch,0,obj.matrixWorld);
      assert.equal(batch.color>=0,safe);
      if (i===0) first = batch.instances[0]!.id;
      else {
        assert.equal(batch.instances[0]!.id,first);
        assert.equal(motion.moving,1);
      }
    }
  }
  motion.dispose();
});

type Hook = NonNullable<ReturnType<T.WebGPURenderer["getRenderObjectFunction"]>>;
const invoke = (hook: Hook, mesh: T.Mesh, scene:T.Scene, camera:T.Camera) => {
  hook(mesh,scene,camera,mesh.geometry,mesh.material as T.Material,null,null!,null!);
};

test("prewarm prepares a hidden draw once per view, without mutating mesh visibility, ranges or callbacks",()=>{
  const warm = new MaterialWarmup();
  const scene = new T.Scene(), camera = new T.PerspectiveCamera();
  const live = new T.Mesh(new T.BoxGeometry(),new T.MeshBasicNodeMaterial());
  const hidden = live.clone(), custom = live.clone(), skipped = live.clone(), other = live.clone();
  const subtree = new T.Group();
  skipped.userData.threeRTPrewarm = false;
  subtree.userData.threeRTPrewarm = false;
  subtree.add(live.clone());
  hidden.geometry = new T.BoxGeometry();
  hidden.geometry.setDrawRange(3,12);
  hidden.visible=false;
  other.layers.set(2);
  custom.onBeforeRender = () => { throw new Error("game callback"); };
  const changed = new T.Mesh(new T.BoxGeometry(),new T.MeshBasicNodeMaterial());
  changed.material.positionNode=positionGeometry.add(1);
  scene.add(live,hidden,custom,skipped,other,subtree,changed,
    new T.InstancedMesh(live.geometry,live.material,3));
  const seen:T.Object3D[]=[];
  let draws=0;
  const draw:Hook=(mesh)=>{ assert.equal(mesh,live); draws++; };
  const prepare:Hook=(m,_s,_c,g,mat,group)=>{
    assert.equal(warm.receives(m,mat),true);
    assert.equal(group?.count,0);
    assert.equal(group?.start,g.drawRange.start);
    seen.push(m);
  };
  const wrapped = warm.wrap(scene,camera,draw,true,prepare);
  invoke(wrapped,live,scene,camera);
  invoke(wrapped,live,scene,camera);
  assert.equal(warm.wrap(scene,camera,draw,true,prepare),draw);
  assert.equal(draws,2);
  assert.equal(seen.length,1);
  assert.equal(seen[0],hidden);
  assert.deepEqual(hidden.geometry.drawRange,{start:3,count:12});
  assert.equal(hidden.visible,false);
  assert.equal(warm.receives(hidden,hidden.material),false);
  camera.layers.enable(2);
  invoke(warm.wrap(scene,camera,draw,true,prepare),live,scene,camera);
  assert.equal(seen.length,2);
  assert.equal(seen[1],other);
  assert.equal(warm.prepared,2);
  camera.layers.set(0);
  assert.equal(warm.wrap(scene,camera,draw,true,prepare),draw);
  warm.reset();
  assert.notEqual(warm.wrap(scene,camera,draw,true,prepare),draw);
});

test("auxiliary prewarm restores the application hook after cancellation and retries failed variants",()=>{
  const warm = new MaterialWarmup();
  const scene = new T.Scene(), camera = new T.PerspectiveCamera();
  const live = new T.Mesh(new T.BoxGeometry(),new T.MeshBasicNodeMaterial());
  const hidden = live.clone();
  hidden.visible = false;
  scene.add(live,hidden);
  let submitted = 0, real = 0;
  const original: Hook = o=>{assert.equal(o,live); real++;};
  let current:Hook = original;
  const submit:Hook=(o,_s,_c,_g,_m,group)=>{
    assert.equal(o,hidden);
    assert.equal(group?.count,0);
    if(++submitted===1) throw new Error("cancelled");
  };
  const renderer = {
    getRenderTarget:()=>new T.RenderTarget(12,12),
    getRenderObjectFunction:()=>current,
    setRenderObjectFunction:(fn:Hook)=>{current=fn;},
    renderObject: submit,
  } as unknown as T.WebGPURenderer;
  const run = () => renderRasterView(renderer,()=>invoke(current,live,scene,camera),warm,scene,camera);
  assert.throws(run,/cancelled/);
  assert.equal(current,original);
  run();
  run();
  assert.equal(current,original);
  assert.equal(real,2);
  assert.equal(submitted,2);
  assert.equal(warm.prepared,1);
});
