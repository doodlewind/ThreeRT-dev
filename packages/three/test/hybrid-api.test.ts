import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { context, Discard, float, Fn, lights, mrt, normalView, output, pass, positionGeometry, positionWorld,
  screenUV, texture, uniform, uv, vec2, vec3, vec4, wgsl, wgslFn } from "three/tsl";
import { compileHybridView, enableHybridRayTracing, HybridRenderer, HybridViews } from "@threert/three/hybrid";
import { hasBeautyOutput, isRayTracingView } from "../src/hybrid/views.ts";
import { pipelinesOf, settled } from "./run-passes.ts";
import type { Entry } from "../src/hybrid/shared/program.ts";
import { LightLists } from "../src/hybrid/tables/lights/light-lists.ts";
import { materialIssue, rayCutout, cutout } from "../src/hybrid/scene/sections.ts";
import { HitTextures } from "../src/hybrid/tables/textures/surface.ts";
import { compileNodeMaterial } from "../src/tsl.ts";

test("preparing a named MRT beauty uses the same attachment rule as rendering",async()=>{
  const target=new T.RenderTarget(16,16,{count:2});
  const scene=new T.Scene(), camera=new T.PerspectiveCamera();
  target.texture.name="normal";
  const renderer={initialized:true,getRenderTarget:()=>target} as unknown as T.WebGPURenderer;
  let regular=0, prepared=0;
  const run=()=>compileHybridView(renderer,[scene,camera],async()=>{regular++;},
    ()=>({async compile(){prepared++;}}));
  await run();
  assert.equal(prepared,0);
  target.textures[1]!.name="output";
  await run();
  assert.equal(prepared,1);
  target.texture.userData.threeRTMainView=false;
  await run();
  assert.equal(prepared,1);
  assert.equal(regular,3);
});

// Inventory and behavior are separate gates. When upgrading Three, review
// new public names and run the native pixel tests before updating these lists.
const api = new Map<Function,string>([
  [T.WebGPURenderer,`
    clear/0 clearAsync/0 clearColor/0 clearColorAsync/0 clearDepth/0 clearDepthAsync/0 clearStencil/0
    clearStencilAsync/0 compile:r compileAsync/2 compileComputeAsync/1 compute/1 computeAsync/1 coordinateSystem:r
    copyFramebufferToTexture/1 copyTextureToTexture/2 currentColorSpace:r currentDithering:r currentSamples:r currentToneMapping:r
    dispose/0 domElement:r drawingPipeline:rw getActiveCubeFace/0 getActiveMipmapLevel/0 getAnimationLoop/0
    getArrayBufferAsync/1 getBackgroundBlurGenerator/0 getCanvasTarget/0 getClearAlpha/0 getClearColor/1 getClearDepth/0 getClearStencil/0
    getColorBufferType/0 getContext/0 getDrawingBufferSize/1 getMRT/0 getMaxAnisotropy/0 getOutputBufferType/0
    getOutputRenderTarget/0 getPMREMGenerator/0 getPixelRatio/0 getRenderObjectFunction/0 getRenderTarget/0 getScissor/1
    getScissorTest/0 getSize/1 getViewport/1 hasCompatibility/1 hasFeature/1 hasFeatureAsync/1 hasInitialized/0
    highPrecision:rw init/0 initRenderTarget/1 initTexture/1 initTextureAsync/1 initialized:r inspector:rw
    isOccluded/1 isOutputTarget:r needsFrameBufferTarget:r readRenderTargetPixelsAsync/5 render/2 renderAsync/2
    renderObject/7 resetState/0 resolveTimestampsAsync/0 samples:r setAnimationLoop/1 setCanvasTarget/1
    setClearAlpha/1 setClearColor/1 setClearDepth/1 setClearStencil/1 setDrawingBufferSize/3 setMRT/1
    setOpaqueSort/1 setOutputRenderTarget/1 setPixelRatio/0 setRenderObjectFunction/1 setRenderTarget/1
    setScissor/4 setScissorTest/1 setSize/2 setTransparentSort/1 setViewport/4 updateFrame/1 waitForGPU/0`],
  [T.PassNode,`
    compileAsync/1 dispose/0 getLayers/0 getLinearDepthNode/0 getMRT/0 getPreviousTexture/1
    getPreviousTextureNode/0 getResolution/0 getResolutionScale/0 getTexture/1 getTextureNode/0 getViewZNode/0
    isCacheable/0 setLayers/1 setMRT/1 setResolution/1 setResolutionScale/1 setScissor/4 setSize/2 setViewport/4
    setup/1 toggleTexture/1 updateBefore/1`],
  [T.RenderPipeline,`
    dispose/0 render/0 renderAsync/0`],
  [T.NodeMaterial,`
    build/1 copy/1 customProgramCacheKey/0 setDefaultValues/1 setup/1 setupAmbientOcclusion/1 setupClipping/1
    setupDepth/1 setupDiffuseColor/1 setupEnvironment/0 setupFog/2 setupHardwareClipping/1 setupLightMap/1
    setupLighting/1 setupLightingModel/0 setupMaterialLightings/1 setupModelViewProjection/0 setupNormal/0
    setupObserver/1 setupOutgoingLight/0 setupOutput/2 setupPosition/1 setupPositionView/0
    setupPremultipliedAlpha/2 setupVariants/0 setupVertex/1 toJSON/1 type:rw`],
  [T.MRTNode,`
    generate/1 generateNodeType/0 get/1 getBlendMode/1 getClearColor/1 has/1 isCacheable/0 merge/1 setBlendMode/2
    setClearColor/2 setup/1`],
  [T.LightsNode,`
    customCacheKey/0 getBuiltinLights/0 getHash/1 getLightNodes/1 getLights/0 hasLights:r isCacheable/0
    setLights/1 setup/1 setupDirectLight/3 setupDirectRectAreaLight/3 setupLights/2 setupLightsNode/1`],
]);

test("Three r188 renderer, post-processing and material contracts",()=>{
  assert.equal(T.REVISION,"188","Review the API inventory and native rendering fixtures on Three upgrades");
  const bases = [Object.prototype,T.Material.prototype,T.Node.prototype,T.EventDispatcher.prototype];
  for(const [cls,names] of api){
    const actual:string[]=[];
    for(let p=cls.prototype;p && !bases.includes(p);p=Object.getPrototypeOf(p)){
      for(const name of Object.getOwnPropertyNames(p)){
        if(name==="constructor" || name.startsWith("_")) continue;
        const d=Object.getOwnPropertyDescriptor(p,name)!;
        const shape=typeof d.value==="function" ? "/"+d.value.length : ":"+(d.get?"r":"")+(d.set?"w":"");
        actual.push(name+shape);
      }
    }
    assert.deepEqual(actual.sort(),names.trim().split(/\s+/),cls.name);
  }
});

test("every physical NodeMaterial slot has an explicit r188 route",()=>{
  const inputs = {
    colorNode:vec3(0.4), lightMapNode:vec3(.25), normalNode:vec3(0,0,1), opacityNode:float(.5),
    alphaTestNode:float(.2), maskNode:uv().x.greaterThan(.25),
    aoNode:float(.7), envNode:vec3(.5), emissiveNode:vec3(.5), metalnessNode:float(.3), roughnessNode:float(.6),
    clearcoatNode:float(.25), clearcoatRoughnessNode:float(.3), clearcoatNormalNode:vec3(0,0,1),
    diffuseRoughnessNode:float(.4), sheenNode:vec3(.1), sheenRoughnessNode:float(.35),
    iridescenceNode:float(1), iridescenceIORNode:float(1.2), iridescenceThicknessNode:float(200),
    specularIntensityNode:float(.7), specularColorNode:vec3(.5), iorNode:float(1.6), transmissionNode:float(.2),
    thicknessNode:float(1), attenuationDistanceNode:float(10), attenuationColorNode:vec3(.8),
    dispersionNode:float(.3), retroreflectivityNode:float(.2), anisotropyNode:vec2(.4,.2),
    maskShadowNode:uv().y.lessThan(.5), castShadowNode:vec4(1,0,0,.8),
    backdropNode:vec3(.2), backdropAlphaNode:float(.5), fragmentNode:vec4(.25), outputNode:vec4(.5),
  };
  const positions=["positionNode","castShadowPositionNode"];
  const lighting=["receivedShadowPositionNode","receivedShadowNode","lightsNode"];
  const custom=["mrtNode","contextNode"];
  const raster=["geometryNode","vertexNode","depthNode"];
  const all=[...Object.keys(inputs),...positions,...lighting,...custom,...raster];
  const actual=Object.keys(new T.MeshPhysicalNodeMaterial()).filter(k=>k.endsWith("Node"));
  assert.equal(all.length,46);
  assert.deepEqual(all.sort(),actual.sort());
  for(const [slot,node] of Object.entries(inputs)){
    const m=Object.assign(new T.MeshPhysicalNodeMaterial(),{[slot]:node});
    if(slot==="backdropAlphaNode") m.backdropNode=vec3(.7);
    const fn=compileNodeMaterial(m,{hybrid:{}});
    assert.deepEqual(fn.dropped,[],slot);
    assert.ok(fn.used.includes(slot) && fn.surface,slot);
  }
  for (const slot of raster) {
    const m=Object.assign(new T.MeshPhysicalNodeMaterial(),{[slot]:vec4(1)});
    assert.equal(materialIssue(m,true),slot);
  }
  const extra=new T.MeshStandardNodeMaterial();
  extra.mrtNode=mrt({normal:normalView});
  assert.deepEqual(compileNodeMaterial(extra,{hybrid:{}}).dropped,[]);
  extra.mrtNode=mrt({output:vec4(0)});
  extra.contextNode=context({ao:float(.3)});
  assert.deepEqual(compileNodeMaterial(extra,{hybrid:{}}).dropped.map(x=>x.slot).sort(),custom.sort());
});

test("shadow masks, callbacks, projection space and diagnostics are independent of camera color",()=>{
  const m=new T.MeshStandardNodeMaterial();
  const offset=uniform(.75);
  m.castShadowPositionNode=positionWorld.add(vec3(offset,0,0));
  m.receivedShadowPositionNode=positionWorld;
  m.receivedShadowNode=Fn(()=>vec3(1));
  m.maskShadowNode=uv().x.greaterThan(.5);
  m.castShadowNode=Fn(()=>{uv().y.lessThan(.3).discard();return vec4(0,1,0,1)})();
  m.lightsNode=lights([]);
  assert.ok(rayCutout(m) && !cutout(m));
  const fn=compileNodeMaterial(m,{hybrid:{}});
  assert.deepEqual(fn.dropped,[]);
  assert.equal(fn.vertex,null);
  assert.ok(fn.shadowVertex?.perObject);
  assert.match(fn.code,/fx\.shadowDrop\s*=\s*true/);
  assert.match(fn.code,/fx\.shadowKeep/);
  assert.doesNotMatch(fn.code,/\bdiscard\b/);
  m.positionNode=positionGeometry.mul(.5);
  m.castShadowPositionNode=m.positionNode;
  const same=compileNodeMaterial(m,{hybrid:{}});
  assert.equal(same.shadowVertex,same.vertex);
  m.castShadowPositionNode=vec3(screenUV,0);
  Object.assign(m,{unknownExtensionNode:()=>float(1)});
  const partial=compileNodeMaterial(m,{hybrid:{}});
  assert.deepEqual(partial.dropped.map(d=>d.slot).sort(),["castShadowPositionNode","unknownExtensionNode"]);
  assert.ok(partial.used.includes("positionNode") && !partial.shadowVertex);
});

test("lights([...]) preserves empty, shared, analytic and unsupported lists",()=>{
  const lists=new LightLists();
  const empty=lights([]);
  const group=lights([new T.AmbientLight(),new T.HemisphereLight(),new T.PointLight(),new T.DirectionalLight(),new T.SpotLight()]);
  lists.begin();
  assert.equal(lists.add(empty).offset,1);
  const first=lists.add(group);
  assert.deepEqual(first.missing,[]);
  assert.equal(first.offset,2);
  assert.equal(lists.add(group),first);
  assert.equal(lists.rows.bytes,7*16*4);
  const area = new T.RectAreaLight(0xffffff,3,8,6);
  area.position.set(1,2,3);
  const rectangle = lists.add(lights([area]));
  assert.deepEqual(rectangle.missing,[]);
  assert.equal(rectangle.area,true);
  assert.deepEqual(lists.add(lights([new T.LightProbe()])).missing,["LightProbe"]);
  lists.begin();
  assert.equal(lists.rows.bytes,0);
  assert.equal(lists.add(group).offset,1);
});

test("post-lighting output expressions retain the source BRDF and uniforms",()=>{
  const m=new T.MeshStandardNodeMaterial();
  const gain=uniform(.25);
  m.outputNode=vec4(output.rgb.mul(vec3(uv(),gain)),output.a);
  const fn=compileNodeMaterial(m,{hybrid:{}});
  assert.deepEqual(fn.dropped,[]);
  assert.ok(fn.used.includes("outputNode"));
  assert.match(fn.afterLighting!,/litOutput/);
  assert.match(fn.afterLighting!,/hit\.uv/);
  assert.doesNotMatch(fn.code,/litOutput/);
  m.outputNode=vec4(screenUV,output.ba);
  const unsafe=compileNodeMaterial(m,{hybrid:{}});
  assert.equal(unsafe.dropped[0]?.slot,"outputNode");
  assert.equal(unsafe.afterLighting,undefined);
});

test("opaque TSL discard lowers to candidate rejection without leaking fragment instructions into compute",()=>{
  const m=new T.MeshStandardNodeMaterial();
  m.colorNode=Fn(()=>{Discard(uv().x.lessThan(.5));return vec4(1)})();
  m.maskNode=uv().y.greaterThan(.3);
  const fn=compileNodeMaterial(m,{hybrid:{}});
  assert.equal(fn.discards,true);
  assert.deepEqual(fn.dropped,[]);
  assert.match(fn.code,/fx\.drop = true; fx\.shadowDrop = true/);
  assert.doesNotMatch(fn.code,/\bdiscard\b/);
  m.colorNode=null;
  m.fragmentNode=Fn(()=>{Discard(uv().y.lessThan(.5));return vec4(1)})();
  const fragment=compileNodeMaterial(m,{hybrid:{}});
  assert.equal(fragment.discards,true);
  assert.doesNotMatch(fragment.code,/fx\.shadowDrop|\bdiscard\b/);
});

test("hybrid helpers with a layout can reject candidates and capture material inputs",()=>{
  const gate=Fn(([x]:[T.Node<"float">])=>{
    Discard(x.lessThan(.2));
    return vec4(uv(),1,1);
  }).setLayout({name:"cutAtEdge",type:"vec4",inputs:[{name:"x",type:"float"}]});
  const m=new T.MeshStandardNodeMaterial();
  m.colorNode=gate(uv().x);
  m.roughnessNode=uv().y;
  const f=compileNodeMaterial(m,{hybrid:{}});
  assert.equal(f.discards,true);
  assert.deepEqual(f.dropped,[]);
  assert.match(f.code,/fx\.drop = true; fx\.shadowDrop = true/);
  assert.match(f.code,/hit\.uv/);
  assert.doesNotMatch(f.helpers+f.code,/\bdiscard\b|cutAtEdge/);
  assert.ok(Reflect.get(gate.shaderNode,"layout"),"the camera layout must survive a ray compile");
});

test("a fragment-only WGSL include drops its callers without poisoning independent material slots",()=>{
  for(const statement of ["if (x < .5) { discard; }", "let d = dpdx(x);"]){
    const edge=wgsl(`fn edge(x:f32) -> vec4f { ${statement} return vec4f(x); }`);
    const fn=wgslFn("fn stripes(x:f32) -> vec4f { return edge(x); }",[edge]);
    const smooth=wgslFn("fn smoothBand(x:f32) -> f32 { return x*x; }");
    const m=new T.MeshStandardNodeMaterial();
    m.colorNode=fn(uv().x) as T.Node<"vec4">;
    m.roughnessNode=smooth(uv().y) as T.Node<"float">;
    const f=compileNodeMaterial(m,{hybrid:{}});
    assert.deepEqual(f.dropped.map(d=>d.slot),["colorNode"]);
    assert.deepEqual(f.used,["roughnessNode"]);
    assert.match(f.helpers,/smoothBand/);
    assert.doesNotMatch(f.helpers+f.code,/\bdiscard\b|dpdx|stripes|edge/);
  }
});

function testView() {
  const views = new HybridViews(), scene = new T.Scene(), camera = new T.PerspectiveCamera();
  let current: T.RenderTarget | null=null;
  let outputs: T.MRTNode | null=null;
  const renderer = {
    getDrawingBufferSize:(size:T.Vector2)=>size.set(320,200),
    getRenderTarget:()=>current,getMRT:()=>outputs,
  } as unknown as T.WebGPURenderer;
  const present = (node:T.Node,draw=()=>{}) => {
    const m = new T.NodeMaterial();
    m.fragmentNode=node;
    views.present(renderer,new T.QuadMesh(m),draw);
  };
  return {views,scene,camera,renderer,present,
    bind:(target:T.RenderTarget|null,mrt:T.MRTNode|null=null)=>{current=target;outputs=mrt}};
}

test("a current beauty PassNode is recognized only during its actual presentation",()=>{
  const {views,scene,camera,present,bind}=testView();
  const one=pass(scene,camera),two=pass(scene,camera);
  const a=one.renderTarget,b=two.renderTarget;
  const matches=(target:T.RenderTarget)=>views.matches(target,scene,camera);
  const color=one.getTextureNode();
  assert.equal(isRayTracingView(a),false);
  assert.equal(matches(a),false);
  for(const node of [one,color,color.mul(0.5),color.add(one.getTextureNode())]){
    present(node,()=>{
      assert.ok(matches(a) && !matches(b));
      assert.ok(!views.matches(a,scene,new T.Camera()));
      assert.ok(!views.matches(a,new T.Scene(),camera));
      present(two,()=>assert.ok(!matches(b)));
    });
    assert.ok(!matches(a));
  }
  const depth=new T.PassNode(T.PassNode.DEPTH,scene,camera);
  for (const node of [depth,one.getTextureNode("depth"),one.getPreviousTextureNode(),one.getTextureNode("normal")]){
    present(node,()=>assert.ok(!matches(a) && !matches(depth.renderTarget)));
  }
  const mix=color.add(two.getTextureNode());
  present(mix,()=>assert.ok(!matches(a) && !matches(b)));
  b.texture.userData.threeRTMainView=true;
  present(mix,()=>assert.ok(!matches(a) && matches(b)));
  b.texture.userData.threeRTMainView=false;
  present(mix,()=>assert.ok(matches(a) && !matches(b)));
  delete b.texture.userData.threeRTMainView;
  assert.throws(()=>present(color,()=>{throw Error("draw failed")}),/draw failed/);
  assert.ok(!matches(a) && !matches(b));
  bind(b);
  present(one,()=>assert.ok(!matches(a)));
  assert.deepEqual(a.texture.userData,{});
});

test("a rebuilt pipeline with an unchanged root reselects its current color input",()=>{
  const {views,scene,camera,renderer}=testView();
  const a=pass(scene,camera),b=pass(scene,camera);
  const root=a.getTextureNode().context({});
  const pipeline=new T.RenderPipeline(renderer,root);
  pipeline.outputColorTransform=false;
  let expected=a;
  Object.assign(renderer,{
    xr:{enabled:false},
    render(quad:T.QuadMesh) {
      views.present(renderer,quad,()=>{
        for (const p of [a,b]) assert.equal(views.matches(p.renderTarget,scene,camera),p===expected);
      });
    },
  });
  pipeline.render();
  expected=b;
  Object.assign(root,{node:b.getTextureNode()});
  pipeline.needsUpdate=true;
  pipeline.render();
  pipeline.dispose(); a.dispose(); b.dispose();
});

test("a pass context is auxiliary and a velocity or previous input never promotes its owner",()=>{
  const {views,scene,camera,present}=testView();
  const a=pass(scene,camera),b=pass(scene,camera);
  a.contextNode=context({ao:b.getTextureNode().r});
  const matches=(p:T.PassNode)=>views.matches(p.renderTarget,scene,camera);
  for(const data of [a.getTextureNode("velocity"),a.getPreviousTextureNode()]) {
    present(data,()=>assert.ok(!matches(a)&&!matches(b)));
    present(a.getTextureNode().add(data),()=>assert.ok(matches(a)&&!matches(b)));
  }
  a.dispose(); b.dispose();
});

test("a manual target must be uniquely presented at full size by the same scene and camera",()=>{
  const {views,scene,camera,present}=testView();
  const a=new T.RenderTarget(320,200,{type:T.HalfFloatType,count:2,depthTexture:new T.DepthTexture(320,200)});
  const b=new T.RenderTarget(320,200);
  const color=texture(a.texture);
  const show=()=>present(color);
  const match=()=>views.matches(a,scene,camera);
  const write=()=>views.scene(a,scene,camera);
  assert.ok(!write()); show();
  assert.ok(match());
  assert.ok(!views.matches(a,scene,new T.Camera()));
  assert.ok(write());
  views.scene(b,scene,camera);
  present(color.add(texture(b.texture)));
  assert.ok(!match());
  write();views.scene(a,new T.Scene(),camera);show();
  assert.ok(!match());
  write();present(texture(a.depthTexture!));
  assert.ok(!match());
  write();present(texture(a.textures[1]!));
  assert.ok(!match());
  a.setSize(160,100);write();show();assert.ok(!match());
  a.setSize(320,200);write();show();assert.ok(match());
  views.scene(null,scene,camera);assert.ok(!match());
  write();assert.throws(()=>present(color,()=>{throw Error("cancel")}),/cancel/);assert.ok(!match());
  assert.deepEqual(a.texture.userData,{});
});

test("MRT requires an actual output attachment with a corresponding graph output",()=>{
  const {scene,camera,renderer,bind}=testView();
  const a=pass(scene,camera);
  const t=a.renderTarget;
  assert.ok(hasBeautyOutput(renderer));
  bind(t,mrt({normal:normalView}));assert.ok(!hasBeautyOutput(renderer));
  bind(t,mrt({output,normal:normalView}));assert.ok(hasBeautyOutput(renderer));
  t.texture.name="gbuffer";assert.ok(!hasBeautyOutput(renderer));
});

test("custom shadow origins and reflection normals share the optional guide budget",()=>{
  const device={limits:{maxSampledTexturesPerShaderStage:16,maxTextureArrayLayers:256}} as GPUDevice;
  const textures=new HitTextures({} as T.WebGPURenderer,device,()=>{throw Error("no upload")});
  textures.begin();textures.count=12;
  assert.equal(textures.direct,12);
  assert.ok(textures.reserveGuides(1));
  assert.equal(textures.direct,10);
  assert.equal(textures.packed,2);
  assert.ok(textures.reserveGuides(2));
  assert.equal(textures.direct,9);
  assert.equal(textures.packed,3);
  textures.begin();textures.count=12;
  assert.equal(textures.direct,12);
  textures.count=267;
  assert.ok(!textures.reserveGuides(1));
  assert.equal(textures.direct,11);
});

test("a pane reserves its two sampled bindings as a unit",()=>{
  const device={limits:{maxSampledTexturesPerShaderStage:16,maxTextureArrayLayers:256}} as GPUDevice;
  const maps=new HitTextures({} as T.WebGPURenderer,device,()=>{throw Error("no upload")});
  maps.begin();maps.count=266;
  assert.equal(maps.direct,11);
  assert.equal(maps.reserveGuides(2),false);
  assert.equal(maps.direct,11);
  assert.equal(maps.reserveGuides(1),true);
  assert.equal(maps.direct,10);
  maps.begin();maps.count=12;
  assert.equal(maps.reserveGuides(2),true);
  assert.equal(maps.direct,9);
  assert.equal(maps.packed,3);
});

test("HybridRenderer leaves custom pipelines alone until the first standard draw",t=>{
  const canvas = { width: 8, height: 8, style: {} } as HTMLCanvasElement;
  const renderer = new HybridRenderer({canvas});
  assert.ok(renderer instanceof T.WebGPURenderer);
  assert.equal(renderer.initialized,false);
  assert.equal(renderer.hybridStats,null);
  assert.throws(()=>enableHybridRayTracing(renderer),/already manages/);
  const standard = renderer.drawingPipeline;
  class Custom extends T.StandardDrawingPipeline {}
  renderer.drawingPipeline = new Custom();
  const draws = t.mock.method(T.WebGPURenderer.prototype,"render",()=>{});
  let requests = 0;
  Object.defineProperty(renderer, "initialized", { value:true });
  Object.defineProperty(renderer.backend, "device", { value:{ createRayScene(){ requests++; } } });
  const scene = new T.Scene(), camera = new T.PerspectiveCamera();
  const reason = () => renderer.hybridStats?.rasterReason;
  renderer.render(scene,camera);
  assert.equal(reason(),"drawing-pipeline");
  assert.equal(requests,0);
  renderer.drawingPipeline = standard;
  renderer.render(scene,camera);
  assert.equal(reason(),"ray-query-unavailable");
  assert.equal(requests,1);
  renderer.drawingPipeline = new Custom();
  renderer.render(scene,camera);
  assert.equal(reason(),"drawing-pipeline");
  assert.equal(requests,1);
  assert.equal(draws.mock.callCount(),3);
  renderer.dispose();
  assert.equal(renderer.hybridStats,null);
});

test("instance installation forwards compile arguments, rejections, termination and application overrides",async()=>{
  const scene=new T.Scene(), camera=new T.PerspectiveCamera();
  const target=new T.Scene();
  const events:unknown[][]=[];
  const host={
    initialized:false,
    backend:{},
    render(){},
    dispose(){},
    async init(){this.initialized=true;},
    getRenderTarget:()=>null,
    setRenderTarget(){},
    getMRT:()=>null,
    setMRT(){},
    async compileAsync(...args:unknown[]){
      events.push(args);
      assert.equal(this,r);
      if(args[0]===target)throw Error("application compile error");
    },
  };
  const r:T.WebGPURenderer=Object.create(host);
  const prototype = T.WebGPURenderer.prototype;
  const instance = Object.create(prototype) as T.WebGPURenderer;
  const handle = enableHybridRayTracing(instance);
  assert.equal(instance.compile,instance.compileAsync);
  for (const method of ["compileAsync","render","dispose"] as const) {
    assert.equal(instance[method].length,prototype[method].length,method);
  }
  handle.dispose();
  const original=r.compileAsync;
  const progress=()=>{};
  const first=enableHybridRayTracing(r);
  first.setIndirectDiffuseVisible(false);
  first.setIndirectSpecularVisible(false);
  first.setDirectSpecularVisible(false);
  first.reserveGpuTime(5);
  assert.throws(() => first.reserveGpuTime(NaN), /nonnegative/);
  assert.equal(first.enabled, true);
  assert.notEqual(r.compileAsync,original);
  await r.compileAsync(scene,camera,target,progress);
  assert.deepEqual(events[0],[scene,camera,target,progress]);
  await assert.rejects(r.compileAsync(target,camera),/application compile error/);
  const second=enableHybridRayTracing(r);
  await assert.rejects(first.compileAsync(scene,camera),/disposed/);
  assert.throws(() => first.setIndirectDiffuseVisible(true), /disposed/);
  assert.throws(() => first.setIndirectSpecularVisible(true), /disposed/);
  assert.throws(() => first.setDirectSpecularVisible(true), /disposed/);
  await second.compileAsync(scene,camera);
  assert.equal(events.length,3);
  assert.deepEqual(events[2],[scene,camera]);
  second.dispose();
  assert.equal(r.compileAsync,original);
  assert.ok(!Object.hasOwn(r,"compileAsync"));
  const own=async()=>{};
  r.compileAsync=own;
  enableHybridRayTracing(r).dispose();
  assert.equal(r.compileAsync,own);
  assert.ok(Object.hasOwn(r,"compileAsync"));
  const third=enableHybridRayTracing(r);
  const wrapped=async()=>{};
  r.compileAsync=wrapped;
  third.dispose();
  assert.equal(r.compileAsync,wrapped);
});

test("prepared programs coalesce, recover after failure and cannot replace an unrelated live view",async()=>{
  const jobs:Array<{resolve:(p:GPUComputePipeline)=>void;reject:(e:unknown)=>void}>=[];
  const module=[] as string[];
  const device={
    createShaderModule:({code}:{code:string})=>{module.push(code[0]);return {}},
    createComputePipelineAsync:()=>new Promise<GPUComputePipeline>((resolve,reject)=>jobs.push({resolve,reject})),
    createComputePipeline:()=>({label:"sync"}),
    createBindGroupLayout:()=>({}),createPipelineLayout:()=>({}),
  } as unknown as GPUDevice;
  const entries:Entry[]=["traceShadows","resolve","reproject","accumulateShadows"];
  const code=(key:string)=>[{label:"test",code:key+entries.map(name=>` fn ${name}() {}`).join(""),passes:Object.fromEntries(entries.map(name=>[name,name]))}];
  const cache=pipelinesOf(device);
  const make=(key:string)=>cache.compileAsync(key,()=>code(key));
  const use=(key:string)=>cache.use(key,()=>code(key));
  const finish=(to:number)=>jobs.splice(0,to).forEach(j=>j.resolve({label:"prepared"} as GPUComputePipeline));
  const a=make("A"),again=make("A");
  await settled();
  assert.equal(jobs.length,4);
  assert.equal(use("B").source,"render");
  finish(4);await Promise.all([a,again]);
  assert.equal(use("B").source,"cache");
  assert.equal(use("A").source,"compileAsync");
  assert.deepEqual(module,["A","B"]);
  await make("B");
  assert.deepEqual(module,["A","B"]);
  assert.deepEqual([use("B").switched,use("B").switched,use("A").source],[true,false,"cache"]);
  assert.deepEqual(module,["A","B"]);
  const fail=make("C");
  await settled();
  jobs.shift()!.reject(new Error("pipeline error"));finish(3);
  await assert.rejects(fail,/pipeline error/);
  const retry=make("C");
  await settled();
  assert.equal(jobs.length,4);
  const newer=make("D");
  await settled();
  finish(8);await Promise.all([retry,newer]);
  assert.equal(use("C").source,"render");
  assert.equal(use("D").source,"compileAsync");
  const lost=make("E");await settled();cache.dispose();finish(4);await lost;
  assert.equal(use("E").source,"render");
  const late=make("F");
  await settled();
  assert.equal(use("F").source,"render");
  finish(4);await late;
  assert.equal(use("F").batch.traceShadows.pipeline(device).label,"sync");
});
