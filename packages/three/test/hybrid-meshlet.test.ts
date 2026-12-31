import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as T from "three/webgpu";
import { modelWorldMatrix, overrideNodes, storage, uint, varying } from "three/tsl";
import { MeshletDrawingPipeline } from "three/addons/pipelines/MeshletDrawingPipeline.js";
import { GuidePipeline, MeshletTables, MeshletVelocity, MeshletView, meshletPipeline } from "../src/hybrid/view/draws/meshlet.ts";
import { displaySurface, normalTarget, surfaceLayout } from "../src/hybrid/passes/surfaces/gbuffer.ts";
import { NormalMaterials } from "../src/hybrid/passes/surfaces/prepass.ts";
import { ANY_SURFACE, RAY_START, untracedSurface } from "../src/hybrid/scene/sections.ts";
import { MotionTable } from "../src/hybrid/tables/motion.ts";

type Item = Parameters<T.StandardDrawingPipeline["pushRenderItem"]>;
// r188 passes this internal list to DrawingPipeline.project as unknown.
// Exercise its actual item reuse, lights and occlusion accounting.
const { default: RenderList } = await import(import.meta.resolve("three/src/renderers/common/RenderList.js"));
type List = {
  begin(): void;
  finish(): void;
  opaque: { object: T.Object3D; geometry: T.BufferGeometry; material: T.Material }[];
  lightsArray: T.Light[];
  occlusionQueryCount: number;
};

// Exercise the r188 draw contract without a GPU. The application pipeline
// owns the indirect mesh, including the matrix and slot used by vertex pulling.
function fixture(valid = true) {
  const camera = new T.PerspectiveCamera();
  const renderer = { sortObjects:false, info:{frame:0} } as T.WebGPURenderer;
  const scene = new T.Scene();
  const geometry = new T.PlaneGeometry(), source = new T.MeshStandardMaterial();
  const a = new T.Mesh(geometry,source), b = new T.InstancedMesh(geometry,source,2);
  const mask = new T.MeshStandardNodeMaterial();
  mask.maskNode = T.TSL.bool(true);
  const masked = new T.Mesh(geometry,mask), other = new T.Mesh(geometry,source);
  const light = new T.AmbientLight();
  scene.add(a,b,masked,other,light);
  for (const o of scene.children) o.frustumCulled = false;
  const draw = new T.MeshStandardNodeMaterial();
  const matrix = storage(new T.StorageBufferAttribute(new Float32Array(16*4),16),"mat4");
  const slot = varying(uint(0), valid ? "vMeshletInstance" : "unknownSlot");
  draw.contextNode = overrideNodes([[modelWorldMatrix,matrix.element(slot)]]);
  const pulled = new T.Mesh(new T.BufferGeometry(),draw);
  pulled.geometry.setIndirect(new T.IndirectStorageBufferAttribute(new Uint32Array(4),1));
  const entry = { objects:[] as T.Mesh[], material:source, batch:{meshes:[pulled],capacity:4}, count:3, objectClusters:[{lodCount:1},{lodCount:2}] };
  let projections = 0;
  class Application extends T.StandardDrawingPipeline {
    isMeshletDrawingPipeline = true as const;
    lodThreshold = 1;
    coarseScreenRadius = 0;
    getImpostor() { return null; }
    readonly _renderListBatches = new WeakMap<object, { entries: (typeof entry)[]; view?: { hardware: boolean } }>();
    created = 0;
    override beginRenderList(list: unknown) { entry.objects.length = 0; super.beginRenderList(list); }
    override pushRenderItem(...args: Item) { entry.objects.push(args[1] as T.Mesh); }
    #finished = 0;
    override finishRenderList(list: unknown) {
      projections = ++this.#finished;
      if (!this._renderListBatches.has(list as object)) {
        this.created++;
        this._renderListBatches.set(list as object,{entries:[entry]});
      }
      super.pushRenderItem(list,pulled,pulled.geometry,draw,0,0,null,null!);
      super.finishRenderList(list);
    }
  }
  const pipeline = new Application();
  const normal = new NormalMaterials(), motion = new MotionTable();
  const guides = new GuidePipeline((o,g,m) => o === other ? undefined :
    normal.get(m,g,false,motion,false,undefined,o,view.batch(o)));
  const tables = new MeshletTables();
  const view: MeshletView = new MeshletView(pipeline,guides,(o,m)=>o === other ? undefined : m,tables);
  view.renderer = pipeline.renderer = renderer;
  const output = (): List => new RenderList({ getNode: () => ({ setLights() {} }) }, scene, camera);
  const guide = output(), main = output();
  pipeline._renderListBatches.set(guide,{entries:[entry]});
  const run = () => {
    motion.begin();
    motion.register(a,1);
    motion.register(b,2);
    motion.register(masked,1);
    view.instances(a,1)[0] = 42;
    view.instances(b,2).set([7,9]);
    guide.begin(); main.begin();
    normal.begin(surfaceLayout({origins:true,scalar:true}));
    view.start(scene,camera,motion);
    for (const list of [guide,main]) {
      view.begin(camera,{});
      view.project(scene,camera,0,list,null!);
      list.finish();
    }
    view.end();
    normal.end();
    return { guide,main,projections };
  };
  return { run,view,scene,camera,entry,guide,light,masked,other,a,b,draw,pulled,normal,motion,tables,pipeline };
}

test("one meshlet projection drives guides and color while unsupported draws stay local",()=>{
  assert.equal(meshletPipeline(new MeshletDrawingPipeline()),true);
  assert.equal(meshletPipeline(new T.StandardDrawingPipeline()),false);
  const { run,view,entry,light,masked,other,a,b,draw,pulled,normal } = fixture();
  const { guide,main,projections } = run();
  assert.equal(projections,1);
  assert.deepEqual(entry.objects,[a,b]);
  assert.deepEqual(main.opaque.map(x=>x.object),[masked,other,pulled]);
  assert.deepEqual(guide.opaque.map(x=>x.object),[masked,pulled]);
  assert.deepEqual(main.lightsArray,[light]);
  assert.deepEqual(guide.lightsArray,[light]);
  assert.equal(guide.opaque[1].geometry,pulled.geometry);
  const material = guide.opaque[1].material as T.NodeMaterial;
  assert.equal(material.contextNode !== null,true);
  assert.notEqual(material,draw);
  assert.equal(main.opaque[2].material,draw);
  assert.equal(view.batch(pulled)?.row?.isNode,true);
  assert.ok(material.mrtNode?.has("shadowDelta"));
  normal.dispose();
  draw.dispose();
});

test("a virtual mesh with a mask is drawn from its clusters, for it has nothing else",()=>{
  const { run,entry,masked,other,a,b,draw,pulled,normal } = fixture();
  // As the geometry of a virtual batch: a triangle that stands for all that the pipeline draws in its place.
  masked.geometry = Object.assign(new T.PlaneGeometry(),{isVirtualGeometry:true});
  entry.count = 4;
  entry.objectClusters.push({lodCount:1});
  const { guide,main } = run();
  assert.deepEqual(entry.objects,[a,b,masked]);
  assert.deepEqual(main.opaque.map(x=>x.object),[other,pulled]);
  assert.deepEqual(guide.opaque.map(x=>x.object),[pulled]);
  normal.dispose();
  draw.dispose();
});

test("a mapped meshlet keeps its pulled vertices, motion and reflection guide together",()=>{
  const { run,view,entry,pulled,normal,motion,draw } = fixture();
  const map = new T.Texture();
  entry.material.roughnessMap = draw.roughnessMap = map;
  run();
  const slot = view.batch(pulled)!;
  assert.equal(slot.source,entry.material);
  for (const scalar of [true,false]) {
    // Eligibility belongs to the application's material, not to the batch.
    const sources = new Set([entry.material]);
    normal.begin(surfaceLayout({origins:true,guide:true,albedo:true,scalar}),
      {reflectionSurfaces:sources,albedoSurfaces:sources},true);
    const guide = normal.get(draw,pulled.geometry,false,motion,false,undefined,pulled,slot);
    assert.ok(guide instanceof T.MeshStandardNodeMaterial);
    assert.equal(guide.roughnessMap,map);
    assert.equal(guide.contextNode,draw.contextNode);
    assert.ok(guide.mrtNode?.has("reflectionSurface"));
    assert.ok(guide.mrtNode?.has("materialAlbedo"));
    assert.ok(guide.mrtNode?.has("shadowDelta"));
    assert.equal(draw.mrtNode,null);
    normal.end();
  }
  normal.dispose();
  motion.dispose();
  draw.dispose();
  map.dispose();
});

function slotTable(view: MeshletView, pulled: T.Mesh) {
  const data: T.StorageBufferAttribute[] = [];
  view.batch(pulled)!.row!.traverse(node => {
    const value = (node as T.Node & { value?: unknown }).value;
    if (value instanceof T.StorageBufferAttribute && value.itemSize === 2) data.push(value);
  });
  assert.equal(data.length,1);
  return data[0];
}

test("a software visibility view survives repeated hardware draws on the same render list",()=>{
  const { run,guide,pipeline,masked,light,pulled,tables,normal,draw } = fixture();
  const software = { entries:[], view:{ hardware:false } };
  pipeline._renderListBatches.set(guide,software);
  masked.occlusionTest = true;
  for (let i=0; i<3; i++) {
    const {main} = run();
    assert.equal(pipeline._renderListBatches.get(guide),software);
    assert.equal(pipeline.created,1);
    for (const list of [guide,main]) {
      assert.deepEqual(list.lightsArray,[light]);
      assert.equal(list.occlusionQueryCount,1);
      assert.equal(list.opaque.filter(x=>x.object===pulled).length,1);
    }
  }
  tables.dispose();
  normal.dispose();
  draw.dispose();
});

test("application indirect draws leave the other meshlets and their motion intact",()=>{
  const {run,other,pulled,normal,draw} = fixture();
  other.geometry = new T.PlaneGeometry();
  other.geometry.setIndirect(new T.IndirectStorageBufferAttribute(new Uint32Array(4),1));
  const {guide,main} = run();
  assert.ok(main.opaque.some(x=>x.object===other));
  assert.ok(!guide.opaque.some(x=>x.object===other));
  for (const list of [guide,main]) assert.ok(list.opaque.some(x=>x.object===pulled));
  normal.dispose();
  draw.dispose();
});

test("forced coarse geometry still needs surface IDs when the error threshold is zero",()=>{
  const { run,view,pipeline,pulled,draw,normal } = fixture();
  pipeline.lodThreshold = 0;
  run();
  const ids = slotTable(view,pulled);
  assert.equal(view.canSimplify,false);
  assert.deepEqual([...ids.array].slice(0,6),[0,0,1,0,2,0]);
  pipeline.coarseScreenRadius = 8;
  run();
  assert.equal(view.canSimplify,true);
  assert.deepEqual([...ids.array].slice(0,6),[0,0,1,7,2,9]);
  draw.dispose();
  normal.dispose();
});

test("slot remapping follows object order and instance count, with one upload per change",()=>{
  const { run,view,scene,a,draw,pulled,normal } = fixture();
  run();
  const ids = slotTable(view,pulled);
  const version = ids.version;
  assert.deepEqual([...ids.array].slice(0,6),[0,0,1,7,2,9]);
  run();
  assert.equal(ids.version,version);
  scene.remove(a).add(a);
  run();
  assert.deepEqual([...ids.array].slice(0,6),[1,0,2,0,0,42]);
  assert.equal(ids.version,version+1);
  let releases = 0;
  ids.addEventListener("dispose",()=>releases++);
  normal.dispose();
  draw.dispose();
  assert.equal(releases,1);
});

test("a failed projection cannot leave partially updated rows clean on the GPU",()=>{
  const {run,view,a,b,draw,pulled,normal,motion} = fixture();
  run();
  const ids = slotTable(view,pulled);
  const version = ids.version;
  let missing = true;
  motion.offset = object => object === a ? 3 : object === b && missing ? undefined : 1;
  assert.ok(run().main.opaque.every(x => x.object !== pulled));
  missing = false;
  assert.ok(run().main.opaque.some(x => x.object === pulled));
  assert.equal(ids.array[0],3);
  assert.ok(ids.version > version);
  normal.dispose();
  draw.dispose();
});

test("meshlet offsets belong to the current submission and material group",()=>{
  const motion = new MotionTable();
  const a = new T.MeshStandardMaterial(), b = new T.MeshStandardMaterial();
  const mesh = new T.Mesh(), grouped = new T.Mesh(new T.BoxGeometry(),[a,b]);
  motion.begin();
  motion.register(mesh,1);
  motion.register(grouped,1,a);
  assert.equal(motion.offset(mesh),0);
  assert.equal(motion.offset(grouped,a),1);
  assert.equal(motion.offset(grouped,b),undefined);
  motion.begin();
  motion.register(grouped,1,b);
  // The rows of the last frame's draws are theirs until they are missing in one.
  assert.equal(motion.offset(grouped,b),2);
  assert.equal(motion.offset(grouped,a),undefined);
  assert.equal(motion.offset(mesh),undefined);
  motion.register(mesh,1);
  assert.equal(motion.offset(mesh),0);
  motion.begin(true);
  assert.equal(motion.offset(mesh),undefined);
  assert.equal(motion.offset(grouped,b),undefined);
  motion.dispose();
});

test("pass disposal retires only its tables, leaving precompiled batches with the renderer",()=>{
  const {run,view,entry,tables,draw,pulled,normal,pipeline} = fixture();
  const {guide} = run();
  const record = pipeline._renderListBatches.get(guide);
  assert.equal(record?.entries[0],entry);
  assert.equal(entry.objects.length,2);
  let releases = 0, materials = 0;
  slotTable(view,pulled).addEventListener("dispose",()=>releases++);
  draw.addEventListener("dispose",()=>materials++);
  tables.dispose();
  tables.dispose();
  assert.equal(pipeline._renderListBatches.get(guide),record);
  assert.equal(entry.objects.length,2);
  assert.equal(tables.size,0);
  assert.equal(materials,0);
  assert.equal(releases,1);
  normal.dispose();
  draw.dispose();
  assert.equal(releases,1);
});

test("application velocity shares previous poses across submissions and keeps cameras independent",()=>{
  const poses = new MeshletVelocity();
  const eye = new T.PerspectiveCamera(), other = new T.PerspectiveCamera();
  const plane = new T.Mesh(), batch = new T.InstancedMesh(plane.geometry,plane.material,2);
  const matrix = new T.Matrix4();
  const sample = (camera: T.Camera, frame: number, x: number, row: number) => {
    poses.begin(camera,frame);
    plane.matrixWorld.makeTranslation(x,0,0);
    batch.matrixWorld.makeTranslation(20,0,0);
    batch.setMatrixAt(0,matrix.makeTranslation(x,0,0));
    batch.setMatrixAt(1,matrix.makeTranslation(x+1,0,0));
    batch.instanceMatrix.needsUpdate = true;
    poses.add(plane,1,row+2);
    poses.add(batch,2,row);
    assert.equal(poses.offset(batch),row);
    const data = poses.finish()!.array;
    return [0,1,2].map(i=>data[(i+row)*16+12]);
  };
  assert.deepEqual(sample(eye,3,1,0),[21,22,1]);
  assert.deepEqual(sample(eye,4,5,2),[21,22,1]);
  assert.deepEqual(sample(eye,4,5,32),[21,22,1]);
  assert.deepEqual(sample(other,4,5,0),[25,26,5]);
  assert.deepEqual(sample(eye,5,6,0),[25,26,5]);
  poses.dispose();
});

test("objects at rest keep their rows until something writes over them",()=>{
  const poses = new MeshletVelocity(), eye = new T.PerspectiveCamera(), other = new T.PerspectiveCamera(), matrix = new T.Matrix4();
  const make = (x: number) => { const m = new T.InstancedMesh(new T.BoxGeometry(),new T.MeshBasicMaterial(),2); m.setMatrixAt(0,matrix.makeTranslation(x,0,0)); m.setMatrixAt(1,matrix.makeTranslation(x+1,0,0)); return m; };
  const a = make(1), b = make(5);
  a.position.y = 1; a.updateMatrixWorld();
  let reads = 0; const getMatrixAt = a.getMatrixAt; a.getMatrixAt = function (...args) { reads++; return getMatrixAt.apply(this,args); };
  const draw = (camera: T.Camera, frame: number, ...list: T.InstancedMesh[]) => {
    poses.begin(camera,frame); let row = 0; for (const m of list) { poses.add(m,2,row); row += 2; }
    const data = poses.finish()!.array; return Array.from({length:row},(_,i)=>data[i*16+12]);
  };
  assert.deepEqual(draw(eye,1,a,b),[1,2,5,6]);
  assert.deepEqual(draw(eye,2,a,b),[1,2,5,6]);
  assert.deepEqual(draw(eye,3,a,b),[1,2,5,6]);
  assert.equal(reads,2,"An object at rest is read once");
  // Its rows go to another one and come back.
  assert.deepEqual(draw(eye,4,b),[5,6]);
  assert.deepEqual(draw(eye,5,a,b),[1,2,5,6]);
  // Another camera's list has another order.
  assert.deepEqual(draw(other,5,b,a),[5,6,1,2]);
  assert.deepEqual(draw(eye,6,a,b),[1,2,5,6]);
  // The first frame of a motion has where it was before, the frame after it has the new place, twice if it stops.
  a.setMatrixAt(0,matrix.makeTranslation(9,0,0)); a.instanceMatrix.needsUpdate = true;
  const table = poses.finish()!; table.clearUpdateRanges();
  assert.deepEqual(draw(eye,7,a,b),[1,2,5,6]);
  assert.deepEqual(draw(eye,8,a,b),[9,2,5,6]);
  assert.deepEqual(table.updateRanges,[{start:12,count:1}],"Only what moved is uploaded");
  a.setMatrixAt(0,matrix.makeTranslation(10,0,0)); a.instanceMatrix.needsUpdate = true;
  assert.deepEqual(draw(eye,9,a,b),[9,2,5,6]);
  a.position.x = 20; a.updateMatrixWorld();
  assert.deepEqual(draw(eye,10,a,b),[10,2,5,6]);
  assert.deepEqual(draw(eye,11,a,b),[30,22,5,6]);
  // Three uploads dynamic buffers without being told.
  a.instanceMatrix.setUsage(T.DynamicDrawUsage); a.setMatrixAt(1,matrix.makeTranslation(3,0,0));
  assert.deepEqual(draw(eye,12,a,b),[30,22,5,6]);
  assert.deepEqual(draw(eye,13,a,b),[30,23,5,6]);
  poses.dispose();
});

test("a crowd in the world's own frame has the poses of one under a parent, while its size changes",()=>{
  const eye = new T.PerspectiveCamera(), matrix = new T.Matrix4();
  const run = (y: number) => {
    const poses = new MeshletVelocity(), out: number[][] = [];
    const crowd = new T.InstancedMesh(new T.BoxGeometry(),new T.MeshBasicMaterial(),4);
    crowd.instanceMatrix.setUsage(T.DynamicDrawUsage);
    crowd.position.y = y; crowd.updateMatrixWorld();
    for (const [frame,count] of [2,4,3,1,4].entries()) {
      for (let i=0; i<count; i++) crowd.setMatrixAt(i,matrix.makeTranslation(10*frame+i,0,0));
      poses.begin(eye,frame+1); poses.add(crowd,count,0);
      const data = poses.finish()!.array;
      out.push(Array.from({length:count},(_,i)=>data[16*i+12]));
    }
    poses.dispose();
    return out;
  };
  // The place a frame ago; a newcomer has the present one.
  assert.deepEqual(run(0),[[0,1],[0,1,12,13],[10,11,12],[20],[30,41,42,43]]);
  assert.deepEqual(run(3),run(0));
});

test("new instances seed only missing history rows from their current transforms",()=>{
  const poses = new MeshletVelocity(), eye = new T.PerspectiveCamera();
  const mesh = new T.InstancedMesh(new T.BoxGeometry(),new T.MeshBasicMaterial(),3);
  mesh.position.x = 4;
  mesh.setMatrixAt(2,new T.Matrix4().makeTranslation(2,0,0));
  mesh.updateMatrixWorld();
  const seed = new Array<{matrix:T.Matrix4}>(3);
  seed[1] = {matrix:new T.Matrix4().makeTranslation(8,0,0)};
  poses.begin(eye,7);
  poses.add(mesh,3,0,seed);
  const data = poses.finish()!.array;
  assert.deepEqual([data[12],data[28],data[44]],[4,8,6]);
  assert.deepEqual([data[15],data[31],data[47]],[1,1,1]);
  poses.dispose();
});

test("the first velocity draw has the poses that the host knows, not stale matrices of the script",()=>{
  const poses = new MeshletVelocity();
  const mesh = new T.InstancedMesh(new T.BoxGeometry(),new T.MeshBasicMaterial(),2);
  const previous = [0,3,0,0, -2,0,0,0, 0,0,4,0, 11,12,13,1];
  const other = new T.Matrix4().makeTranslation(5,6,7);
  const seed = [
    {nativeWorld:{},matrix:new T.Matrix4().makeTranslation(-1,-2,-3)},
    {matrix:other},
  ];
  poses.begin(new T.PerspectiveCamera(),1);
  poses.add(mesh,2,3,seed,last => last.set(previous));
  const data = poses.finish()!.array;
  assert.deepEqual([...data.slice(48,64)],previous);
  assert.deepEqual([...data.slice(64,80)],other.elements);
  poses.dispose();
  mesh.dispose();
});

test("temporary raster draws share rigid motion and do not emit a guide pass",()=>{
  const { run,view,scene,camera,a,b,other,draw,pulled,normal } = fixture();
  const poses = new MeshletVelocity();
  assert.equal(poses.raster(scene,camera,1,false),undefined);
  const { guide: main } = run(); // r188 owns one batch per render list
  main.begin();
  poses.begin(camera,1);
  poses.add(a,1);
  poses.add(b,2);
  poses.finish();
  a.position.x = 4;
  b.position.x = 7;
  b.setMatrixAt(1,new T.Matrix4().makeTranslation(2,0,0));
  other.layers.set(3);
  const previous = poses.raster(scene,camera,2,true)!;
  assert.equal(previous.array[12],0);
  assert.equal(poses.offset(other),undefined);
  view.start(scene,camera,undefined,poses,true);
  view.begin(camera,{});
  view.project(scene,camera,0,main,null!);
  view.end();
  assert.equal(main.opaque.find(x=>x.object===pulled)?.material,draw);
  assert.deepEqual([...slotTable(view,pulled).array].slice(0,6),[0,0,1,0,2,0]);
  poses.begin(camera,3);
  poses.add(b,2);
  poses.add(a,1);
  const data = poses.finish()!.array;
  assert.deepEqual([data[12],data[28],data[44]],[7,9,4]);
  poses.dispose();
  normal.dispose();
  draw.dispose();
});

test("successive cameras in a single animation frame keep their guide materials",()=>{
  const normal = new NormalMaterials(), geometry = new T.PlaneGeometry();
  const source = new T.MeshStandardMaterial();
  normal.begin(undefined,undefined,false,10);
  const guide = normal.get(source,geometry,true);
  normal.end();
  for (let i=0; i<3; i++) {
    normal.begin(undefined,undefined,false,10);
    normal.get(new T.MeshStandardMaterial(),geometry,true);
    normal.end();
  }
  normal.begin(undefined,undefined,false,11);
  assert.equal(normal.get(source,geometry,true),guide);
  normal.end();
  normal.dispose();
});

test("an unknown pulled slot falls back coherently, without submitting placeholder geometry",()=>{
  const { run,a,b,pulled,normal,draw } = fixture(false);
  a.occlusionTest = true;
  const { guide,main } = run();
  for (const list of [guide,main]) {
    assert.equal(list.occlusionQueryCount,1);
    assert.ok(list.opaque.some(x=>x.object===a));
    assert.ok(list.opaque.some(x=>x.object===b));
    assert.ok(!list.opaque.some(x=>x.object===pulled));
  }
  normal.dispose();
  draw.dispose();
});

test("a stage-specific pull needs a live builder and falls back without invoking the override",()=>{
  const { run,a,b,pulled,normal,draw } = fixture();
  draw.contextNode = overrideNodes([[modelWorldMatrix, modelWorldMatrix]], null, "fragment");
  const {guide,main} = run();
  for (const list of [guide,main]) {
    assert.ok(list.opaque.some(x=>x.object===a) && list.opaque.some(x=>x.object===b));
    assert.ok(!list.opaque.some(x=>x.object===pulled));
  }
  normal.dispose();
  draw.dispose();
});

test("meshlet IDs require one scalar channel unless another draw needs a custom shadow origin",()=>{
  const target=(layout: Parameters<typeof surfaceLayout>[0])=>normalTarget(surfaceLayout(layout));
  const ordinary=normalTarget(), ids=target({origins:true,scalar:true}), shared=target({origins:true,vertexMotion:true});
  const reflections=target({origins:true,vertexMotion:true,guide:true,scalar:true});
  assert.equal(ordinary.textures.length,1);
  assert.equal(ids.textures.length,2);
  assert.equal(ids.textures[1].format,T.RedFormat);
  assert.equal(ids.textures[1].type,T.FloatType);
  assert.equal(shared.textures[1].type,T.HalfFloatType);
  assert.equal(shared.textures[2].name,"vertexDelta");
  assert.deepEqual(reflections.textures.map(t=>t.name),["output","shadowDelta","vertexDelta","reflectionSurface"]);
  assert.equal(reflections.textures[1].format,T.RedFormat);
  assert.equal(reflections.textures[3].type,T.HalfFloatType);
  // The display's optional attachment keeps the scalar IDs.
  const limits={maxColorAttachments:8,maxColorAttachmentBytesPerSample:64};
  const extended=displaySurface(ids.layout,limits,true,true);
  assert.ok(extended.albedo && extended.scalar);
  assert.equal(surfaceLayout({scalar:true}),surfaceLayout(),"scalar IDs need the origin attachment");
  for (const target of [ordinary,ids,shared,reflections]) target.dispose();
});

test("a mesh in no ray scene says from where on its rays meet something", () => {
  const mesh = new T.Mesh();
  assert.equal(untracedSurface(mesh), ANY_SURFACE);
  mesh.userData.threeRTRayStart = 0.45;
  assert.equal(untracedSurface(mesh), ANY_SURFACE - 9);
  mesh.userData.threeRTRayStart = 100;
  assert.equal(untracedSurface(mesh), ANY_SURFACE - RAY_START.steps);
  // As exact in the 32-bit float of a guide attachment as the number it stands beside.
  assert.equal(Math.fround(untracedSurface(mesh)), untracedSurface(mesh));
});
