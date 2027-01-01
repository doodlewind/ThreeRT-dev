import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as T from "three/webgpu";
import { materialReference, uv, vec3 } from "three/tsl";
import { createHybridPass, rayTracingOptions, renderRasterView } from "../src/hybrid.ts";
import { retainShadowSources, sourceGraph } from "../src/hybrid/shared/source.ts";
import { blendLayer, geometryIssue, materialIssue, nodeCoverage, sectionPacket } from "../src/hybrid/scene/sections.ts";
import { customBlendCode } from "../src/hybrid/scene/blend.ts";
import { MeshletDrawingPipeline } from "three/addons/pipelines/MeshletDrawingPipeline.js";
import { NormalMaterials } from "../src/hybrid/passes/surfaces/prepass.ts";
import { GuidePipeline } from "../src/hybrid/view/draws/meshlet.ts";
import { BounceMaterials } from "../src/hybrid/tables/bounce.ts";
import { compileNodeMaterial } from "../src/tsl.ts";
import { hitModel } from "../src/hybrid/tables/materials/models.ts";
import { placeOf } from "../src/hybrid/tables/materials/hit-rows.ts";
import { traits } from "../src/hybrid/tables/materials/programs.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import { hitAt, hitFlags } from "../src/hybrid/tables/materials/layout.ts";

test("shadow graph ownership is local to a renderer and is released once per client",()=>{
  const a=Object.assign(new T.MeshBasicNodeMaterial(),{tint:new T.Color()});
  const node=materialReference("tint","color");
  const base={colorNode:node,depthNode:null,positionNode:null};
  const proto={_getShadowNodes: (_:T.Material)=>base};
  const r = Object.create(proto) as T.WebGPURenderer & typeof proto;
  const first=retainShadowSources(r), second=retainShadowSources(r);
  const graph=r._getShadowNodes(a);
  assert.equal(graph.colorNode,sourceGraph(a,node));
  assert.notEqual(graph,base);
  assert.equal(r._getShadowNodes(a),graph);
  assert.equal(base.colorNode,node);
  assert.notEqual(sourceGraph(new T.MeshBasicMaterial(),node),graph.colorNode);
  assert.equal(node.object,null);
  first();first();
  assert.notEqual(r._getShadowNodes,proto._getShadowNodes);
  second();
  assert.equal(Object.hasOwn(r,"_getShadowNodes"),false);
  const release=retainShadowSources(r);
  const application=()=>base;
  r._getShadowNodes=application;
  release();
  assert.equal(r._getShadowNodes,application);
});

test("guide projection preserves the original mesh, group and draw order",()=>{
  const source = new T.MeshStandardMaterial();
  const data = new T.MeshBasicNodeMaterial();
  const mesh = new T.Mesh(new T.PlaneGeometry(),source);
  const overlay = mesh.clone();
  const pipeline = new GuidePipeline((object,g,m)=>object===mesh && g===mesh.geometry && m===source ? data : undefined);
  const items: unknown[][] = [];
  const list = {push(...args: unknown[]) { items.push(args); }};
  const group = {start:0,count:3,materialIndex:0};
  const submit = (object: T.Mesh, material: T.Material) =>
    pipeline.pushRenderItem(list,object,object.geometry,material,7,.5,group,null!);
  submit(mesh,source);
  assert.equal(items.length,1);
  assert.deepEqual(items[0],[mesh,mesh.geometry,data,7,.5,group,null]);
  assert.equal(mesh.material,source);
  submit(overlay,new T.MeshBasicMaterial({transparent:true}));
  assert.equal(pipeline.mixed,false);
  submit(overlay,source);
  assert.equal(pipeline.mixed,true);
  assert.equal(items.length,1);
});

test("Meshlet keeps ownership of raster fallback on devices without ray queries",()=>{
  const pipeline = new MeshletDrawingPipeline();
  const scene = new T.Scene(), camera = new T.PerspectiveCamera();
  let renders = 0;
  const renderer = {drawingPipeline:pipeline,backend:{},getRenderTarget:()=>null,
    setRenderObjectFunction:()=>assert.fail("unexpected render hook"),
    render:()=>{renders++;}} as unknown as T.WebGPURenderer;
  const pass = createHybridPass(renderer);
  pass.render(scene,camera);
  assert.equal(pass.stats.rasterReason,"ray-query-unavailable");
  assert.equal(pass.stats.active,false);
  assert.equal(renderer.drawingPipeline,pipeline);
  assert.equal(renders,1);
  pass.dispose();
});

test("custom draw submission and indirect geometry never become phantom triangles",()=>{
  let renders=0;
  class Custom extends T.StandardDrawingPipeline {}
  const renderer={drawingPipeline:new Custom(),backend:{},getRenderTarget:()=>new T.RenderTarget(1,1),
    getRenderObjectFunction:()=>null,setRenderObjectFunction:()=>assert.fail("custom pipeline received a hook"),
    render:()=>{renders++;}} as unknown as T.WebGPURenderer;
  renderRasterView(renderer,new T.Scene(),()=>{renders++;});
  const pass=createHybridPass(renderer,{debugView:"coverage"});
  const scene=new T.Scene().add(new T.Mesh(new T.PlaneGeometry(),new T.MeshBasicMaterial()));
  pass.render(scene,new T.PerspectiveCamera());
  assert.equal(pass.stats.rasterReason,"drawing-pipeline");
  assert.equal(pass.diagnostics?.draws[0].issues[0].reason,"drawing-pipeline");
  assert.equal(renders,2);
  pass.dispose();
  const mesh=new T.Mesh(new T.PlaneGeometry());
  mesh.geometry.setIndirect(new T.IndirectStorageBufferAttribute(new Uint32Array(5),1));
  assert.equal(geometryIssue(mesh),"indirect-draw");
  mesh.geometry.setIndirect(null);
  assert.equal(geometryIssue(mesh),undefined);
});

test("alpha hash, coverage and wires opt into candidate queries and leave the plain path intact",()=>{
  const geometry=new T.PlaneGeometry(), normals=new NormalMaterials();
  const ordinary=new T.MeshBasicMaterial();
  const packet=(material:T.Material)=>sectionPacket(geometry,[{material,start:0,count:6,group:-1}],false);
  assert.equal(packet(ordinary),undefined);
  normals.begin();
  for(const m of [new T.MeshStandardMaterial({alphaHash:true}),
    new T.MeshStandardMaterial({alphaToCoverage:true,alphaTest:.35}),new T.MeshBasicNodeMaterial({wireframe:true})]) {
    assert.deepEqual([...packet(m)!],[0,6,1]);
    assert.equal(materialIssue(m,false),undefined);
    const copy=normals.get(m,geometry,false);
    assert.equal(copy.alphaHash,m.alphaHash);
    assert.equal(copy.wireframe,!!m.wireframe);
    assert.equal(copy.alphaToCoverage,m.alphaToCoverage);
    assert.equal(normals.get(m,geometry,false),copy);
  }
  const m=new T.MeshBasicNodeMaterial({alphaHash:true});
  m.opacityNode=uv().x;
  assert.ok(nodeCoverage(m as unknown as T.MeshPhysicalNodeMaterial));
  normals.end();normals.dispose();
  const hits=new BounceMaterials({shadowMap:{transmitted:false}} as T.WebGPURenderer,
    {limits:{maxSampledTexturesPerShaderStage:16,maxTextureArrayLayers:256}} as GPUDevice,
    ()=>{throw Error("unexpected texture")},"hardware",false,true);
  hits.begin(new T.Scene(),new T.PerspectiveCamera(),ViewParams.create(),0);
  const wire=new T.MeshBasicMaterial({wireframe:true});
  const part=hits.reserve(wire,geometry,new T.Mesh(geometry,wire));
  hits.layout(1<<24);
  const row=hits.surface(part,1);
  assert.equal(row[hitAt.flags],hitFlags.wireframe);
  assert.equal(row[hitAt.corners],placeOf(1,true));
  hits.ask(traits.candidates);
  hits.assemble();
  assert.match(hits.coverage,/spatiallyCovered/);
  assert.doesNotMatch(hits.coverage,/fn lighting/);
  hits.dispose();
});

test("destination-dependent blending is enabled only for frames that need it",()=>{
  const hits=new BounceMaterials({shadowMap:{transmitted:false}} as T.WebGPURenderer,
    {limits:{maxSampledTexturesPerShaderStage:16,maxTextureArrayLayers:256}} as GPUDevice,
    ()=>{throw Error("unexpected texture")},"hardware",false,true);
  const material=new T.MeshBasicMaterial({transparent:true,blendSrc:T.DstColorFactor,blendDst:T.ZeroFactor});
  const mesh=new T.Mesh(new T.PlaneGeometry(),material);
  const build=(mode:typeof material.blending)=>{
    material.blending=mode;
    hits.begin(new T.Scene(),new T.PerspectiveCamera(),ViewParams.create(),0);
    hits.ask(traits.layers | traits.candidates);
    hits.reserve(material,mesh.geometry,mesh);
    hits.assemble();
    return hits.coverage;
  };
  const standard=build(T.NormalBlending);
  assert.doesNotMatch(standard,/z >= 17\.0/);
  assert.match(build(T.CustomBlending),/z >= 17\.0/);
  assert.equal(build(T.NormalBlending),standard);
  hits.dispose();
});

test("front-to-back blend descriptors preserve RGB factors, alpha representation and signed equations",()=>{
  const m=new T.MeshBasicMaterial({transparent:true,blending:T.CustomBlending});
  const o=new T.Mesh(new T.PlaneGeometry(),m);
  const unique=new Set<number>();
  for(const eq of [T.AddEquation,T.SubtractEquation,T.ReverseSubtractEquation] as const)
    for(const src of [T.OneFactor,T.DstColorFactor,T.OneMinusDstColorFactor] as const)
      for(const dst of [T.SrcColorFactor,T.ZeroFactor,T.OneFactor] as const)
        for(const premult of [true,false]){
          m.blendSrc=src; m.blendDst=dst; m.blendEquation=eq; m.premultipliedAlpha=premult;
          const code=customBlendCode(m)!;
          assert.ok(code>=17 && code%3===2 && !unique.has(code));
          unique.add(code);
          assert.ok(blendLayer(o,m,false,Infinity));
        }
  m.blendDst=T.DstAlphaFactor;
  assert.equal(blendLayer(o,m,false,Infinity),undefined);
  assert.equal(materialIssue(m,true),"custom-blend");
  m.blendDst=T.OneFactor;
  m.blendEquation=T.MaxEquation;
  assert.equal(customBlendCode(m),undefined);
});

test("a plain local NodeMaterial color is shown unlit and a lighting override stays explicit",()=>{
  const m=new T.NodeMaterial();
  m.colorNode=vec3(uv(),.7);
  const compiled=compileNodeMaterial(m,{hybrid:{}});
  assert.equal(hitModel(m,compiled),"unlit");
  assert.ok(compiled.shown);
  m.lights=true;
  assert.equal(hitModel(m,compileNodeMaterial(m,{hybrid:{}})),"fallback");
});

test("path budgets are independent, bounded and validated before allocating a device",()=>{
  const limited=rayTracingOptions({quality:"medium"});
  assert.equal(limited.maxTransparentLayers,4);
  assert.equal(limited.maxTransmissionCrossings,4);
  const high=rayTracingOptions({quality:"ultra",maxTransmissionCrossings:11,reflectionBounces:3});
  assert.equal(high.maxTransparentLayers,12);
  assert.equal(high.maxTransmissionCrossings,11);
  assert.equal(high.reflectionBounces,3);
  for (const n of [0,NaN,4.5,Infinity,17]) {
    assert.throws(()=>rayTracingOptions({maxTransparentLayers:n}),/maxTransparentLayers/);
    assert.throws(()=>createHybridPass({} as T.WebGPURenderer,{maxTransmissionCrossings:n}),/maxTransmissionCrossings/);
  }
});
