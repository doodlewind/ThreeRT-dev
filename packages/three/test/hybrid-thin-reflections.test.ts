import assert from "node:assert/strict";
import test from "node:test";
import { planRayGrid } from "../src/hybrid/settings/options.ts";
import * as T from "three/webgpu";
import { context, float, reflector, uniform, vec3, vec4 } from "three/tsl";
import { LightLoop } from "../src/hybrid/lights/light-loop.ts";
import { CameraLighting, type CameraLightingFrame, type CameraLightingSetup } from "../src/hybrid/raster/camera-lighting.ts";
import { MeshletVelocity } from "../src/hybrid/raster/meshlet.ts";
import { NormalMaterials } from "../src/hybrid/raster/prepass.ts";
import { KeepLookup } from "../src/hybrid/raster/overrides.ts";
import { PaneReflections } from "../src/hybrid/raster/panes.ts";
import { reflectivePane, sharpGloss, sharpPane } from "../src/hybrid/view/receiver.ts";
import { SkyTint } from "../src/hybrid/raster/sky-tint.ts";
import { flow, type Builder } from "../src/three-compat.ts";
import { cameraShader } from "./camera-shader.ts";
import { shadersOf } from "./view-program.ts";

test("the rays of the receivers trace panes too, in one loop or with a queue in a run of their own",()=>{
  const base={paths:()=>"// test",motion:true,grid:planRayGrid({rayScale:0.5}),guide:true};
  for(const code of Object.values(shadersOf(base))) assert.ok(!code.includes("thinGuide"));
  const {"receiver rays":rays,"pane filter":filter,...others}=shadersOf({...base,thinReflections:true});
  const main=rays.slice(rays.indexOf("fn indirectLight("));
  assert.equal(main.split("indirect(").length-1,1);
  assert.equal(main.split("textureStore(thinOutput").length-1,1);
  assert.ok(main.includes("!paneRay(vec2i(reflectionCell),size,&query)") && main.includes("query = EyeRay("));
  assert.ok(rays.includes("if (z>=textureLoad(depth,spot,0)) { return false; }"),"nothing solid in front");
  assert.ok(rays.includes("n,n,0.0,0.0,0u,1u)"),"one ray in the mirror direction, whatever the sample count");
  assert.ok(main.includes("query.specular,layer==0u)"));
  assert.ok(filter.includes("fn thinHorizontal(") && filter.includes("fn thinVertical("));
  for(const code of Object.values(others)) assert.ok(!code.includes("thinGuide"));

  const queued=shadersOf({...base,thinReflections:true,materialBinning:true})["receiver rays"]!;
  const entry=(name:string)=>queued.slice(queued.indexOf(`fn ${name}(@builtin`)).split("@compute")[0]!;
  for(const name of ["traceHits","indirectLight"]) assert.ok(!/paneRay|thinOutput/.test(entry(name)),name);
  assert.ok(entry("tracePanes").includes("traceDirections(") && entry("lightPanes").includes("textureStore(thinOutput"));
  for(const name of ["tracePanes","lightPanes"]) assert.equal(entry(name).split("paneRay(").length-1,1,name);
});

test("a pane reflects the rays in place of the sky, with its own BRDF",()=>{
  const panes=new PaneReflections(), sky=new SkyTint();
  for (const clearcoat of [0,1]) {
    const pane=new T.MeshPhysicalNodeMaterial({transparent:true,opacity:0.4,clearcoat});
    pane.envNode=vec3(0.2,0.3,0.4);
    const code=cameraShader(pane,[new T.AmbientLight()],lights=>new Map([[lights,(b:Builder)=>{
      panes.light(b,true,uniform(1));
      sky.apply(b);
      return new KeepLookup(lights,entries=>entries);
    }]])).split("fn main(")[1]!;
    // Every lobe exchanges what it has gathered once, and only its BRDF reads the result.
    const lobes=["radiance",...(clearcoat?["clearcoatRadiance"]:[])];
    for (const lobe of lobes) {
      const all=(pattern:string)=>[...code.matchAll(new RegExp(pattern,"g"))];
      const gathered=all(`\\b${lobe} = \\( ${lobe} \\+.*`), tinted=all(`\\b${lobe} = mix\\( (nodeVar\\d+), ${lobe}, nodeVar\\d+ \\)`);
      const exchanged=all(`\\b${lobe} = \\( mix\\( ${lobe}, `);
      const shaded=code.search(new RegExp(lobe==="radiance"?"\\bindirectSpecular = \\( indirectSpecular \\+":"\\bclearcoatSpecularIndirect = \\( clearcoatSpecularIndirect \\+"));
      // The color of the sky is for the environment, not for the ambient light beside it.
      assert.deepEqual([gathered.length,tinted.length,exchanged.length],[2,1,1],code);
      const from=code.indexOf(`${tinted[0]![1]} = ${lobe};`), inside=gathered.filter(({index})=>index>from && index<tinted[0]!.index);
      assert.ok(from>0 && inside.length===1 && inside[0]![0].includes("0.2, 0.3, 0.4"),code);
      assert.ok(Math.max(...gathered.concat(tinted).map(({index})=>index))<exchanged[0]!.index && exchanged[0]!.index<shaded,code);
    }
    assert.equal(code.match(/textureLoad\(/g)?.length,4,"one bilinear fetch for all lobes");
  }
  panes.dispose();
});

test("a pane is changed once when its lights move into a loop",()=>{
  const lamp=new T.PointLight(), loop=new LightLoop([lamp]);
  const setup={mask:{first:vec4(1)},outputs:[new T.Texture(),new T.Texture()],panes:new PaneReflections(),skyTint:new SkyTint(),
    media:{cameraCount:0},writer:{finiteLightSpecular:true,lampRadius:0.1},loops:{of:()=>loop},
    specularVisibility:uniform(1),receives:()=>false} as unknown as CameraLightingSetup;
  let filtered=0;
  const specularAA={filterMaterial:()=>{ filtered++; }};
  const frame={original:context({}),lights:[],candidates:[],variant:{},grid:{reflection:1},glass:true,environment:true,directSpecular:true,specularAA} as unknown as CameraLightingFrame;
  const lighting=new CameraLighting(setup);
  const {overrideNodes}=flow(lighting.update(frame,false));
  const pane=new T.MeshStandardNodeMaterial({transparent:true});
  const code=cameraShader(pane,[lamp],()=>overrideNodes!,false,{environmentNode:vec3(0.2,0.3,0.4)}).split("fn main(")[1]!;
  assert.match(code,/\bfor \(/);
  assert.equal(filtered,1,"one filter");
  assert.equal(code.match(/\bradiance = mix\( nodeVar\d+, radiance, /g)?.length,1,"one tint");
  assert.equal(code.match(/\bradiance = \( mix\( radiance, /g)?.length,1,"one exchange");
  // A display provider that denoises gets a ray for every pixel. The picture then finds one there, and not four around it.
  const loads=(reflection:1|2)=>cameraShader(new T.MeshStandardNodeMaterial({transparent:true}),[],
    ()=>flow(lighting.update({...frame,grid:{...frame.grid,reflection}},false)).overrideNodes!,false,{environmentNode:vec3(0.2,0.3,0.4)}).match(/textureLoad\(/g)?.length ?? 0;
  assert.equal(loads(2)-loads(1),3);
  setup.panes?.dispose();
  lighting.dispose();
});

test("sharp glass is found by its material alone",()=>{
  const glass={transparent:true,opacity:0.4,roughness:0.1}, texture=new T.Texture();
  const sheet=(m:T.Material)=>reflectivePane(m,null) ? sharpPane(m) : "none";
  assert.equal(sheet(new T.MeshStandardMaterial(glass)),"all");
  assert.equal(sheet(new T.MeshPhysicalMaterial({transmission:1,roughness:0.1})),"all","transmission needs no blending");
  assert.equal(sheet(new T.MeshStandardMaterial({...glass,transparent:false})),"none","solid");
  assert.equal(sheet(new T.MeshStandardMaterial({...glass,blending:T.AdditiveBlending})),"none","glow");
  assert.equal(sheet(new T.MeshStandardMaterial({...glass,envMap:texture})),"none","its own environment");
  assert.ok(reflectivePane(new T.MeshStandardMaterial({...glass,envMap:texture}),texture),"the sky of the scene");
  assert.equal(sheet(new T.MeshBasicMaterial({transparent:true}) as T.Material),"none","unlit");
  // The roughness only decides about the rays, so that a change needs no new shader for the camera.
  const rough=new T.MeshStandardMaterial({...glass,roughness:sharpGloss});
  assert.ok(reflectivePane(rough,null) && !sharpPane(rough));
  assert.equal(sharpPane(new T.MeshStandardMaterial({...glass,opacity:0})),undefined);
  // Where a map tells, each pixel decides.
  for (const maps of [{roughness:1,roughnessMap:texture},{normalMap:texture},{alphaMap:texture},{map:texture}])
    assert.equal(sheet(new T.MeshStandardMaterial({...glass,...maps})),"some");
  assert.equal(sharpPane(new T.MeshStandardMaterial({...glass,roughness:0.7,normalMap:texture})),undefined);
  assert.equal(sharpPane(new T.MeshPhysicalMaterial({...glass,roughness:0.7,clearcoat:1})),"some","a sharp coat over a rough base");
  const water=new T.MeshStandardNodeMaterial(glass);
  water.roughnessNode=float(0.05);
  assert.equal(sheet(water),"some");
  // A second draw of a node that renders would render again. Its mesh and its number have to do.
  water.colorNode=reflector() as unknown as T.Node<"vec3">;
  assert.equal(sheet(water),"all");
});

test("a mapped guide drops the pixels that are rough or clear",()=>{
  const map=new T.Texture(), geometry=new T.PlaneGeometry(), materials=new NormalMaterials(true);
  const pane=new T.MeshStandardMaterial({transparent:true,roughness:1,roughnessMap:map,normalMap:map,map});
  materials.begin(undefined,{reflectionSurfaces:new Set([pane])});
  const guide=materials.get(pane,geometry,false) as T.MeshStandardNodeMaterial;
  assert.ok(guide.roughnessMap===map && guide.normalMap===map && guide.map===map);
  assert.ok(guide.alphaTest>0 && guide.alphaTest<1/255 && pane.alphaTest===0);
  assert.equal(guide.mrtNode,null,"the guide has one output");
  const code=cameraShader(guide,[],()=>new Map()).split("fn main(")[1]!;
  assert.equal(code.match(/discard;/g)?.length,2,"coverage and roughness");
  assert.match(code,/>= 0\.4/);
  materials.end();
  materials.dispose();
  geometry.dispose();
});

test("a thin guide writes independent depth and preserves the source alpha blend",()=>{
  const pane=new T.MeshStandardMaterial({transparent:true,depthWrite:false,opacity:0.43,side:T.DoubleSide});
  const geometry=new T.PlaneGeometry();
  const materials=new NormalMaterials(true);
  materials.begin();
  const guide=materials.get(pane,geometry,false);
  assert.ok(guide.depthWrite && guide.depthTest && !guide.transparent);
  assert.ok(pane.transparent && !pane.depthWrite);
  assert.equal(pane.opacity,0.43);
  assert.equal(guide.side,T.DoubleSide);
  materials.end();
  materials.dispose();
  pane.dispose();
  geometry.dispose();
});

test("what streams in needs room for its poses, and no new programs",()=>{
  const setup={mask:{first:vec4(1)},outputs:[new T.Texture(),new T.Texture()],panes:new PaneReflections(),skyTint:new SkyTint(),
    media:{cameraCount:0},writer:{finiteLightSpecular:true,lampRadius:0.1},loops:{of:()=>undefined},
    specularVisibility:uniform(1),receives:()=>true,batch:()=>undefined} as unknown as CameraLightingSetup;
  const velocity=new MeshletVelocity(), camera=new T.PerspectiveCamera(), lighting=new CameraLighting(setup);
  const frame={original:context({}),lights:[],candidates:[],variant:{},grid:{reflection:1},environment:true,velocity} as unknown as CameraLightingFrame;
  let last: T.StorageBufferAttribute | undefined;
  const contexts=[1,16,17,2000].map((count,i)=>{
    const crowd=new T.InstancedMesh(new T.BoxGeometry(),new T.MeshBasicMaterial(),count);
    velocity.begin(camera,i+1);
    velocity.add(crowd,count,0);
    const lit=lighting.update(frame,false), table=velocity.finish()!;
    assert.ok(table.count>=count);
    assert.equal(table===last,count===16,"the table grows where it has to");
    last=table;
    return lit;
  });
  assert.equal(new Set(contexts).size,1);
  assert.equal((velocity as unknown as {matrices: T.StorageBufferNode<"mat4">}).matrices.value,last,"and is read where it is now");
  velocity.dispose();
  lighting.dispose();
});
