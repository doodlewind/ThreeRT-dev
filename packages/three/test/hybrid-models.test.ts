/// <reference types="@webgpu/types" />
import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { float, lights, screenUV, uniform, uv, vec3, vec4 } from "three/tsl";
import { compileNodeMaterial } from "../src/tsl.ts";
import { hitModel, modelProperties, modelLighting } from "../src/hybrid/tables/materials/models.ts";
import { physicalCoordinates, physicalProperties } from "../src/hybrid/tables/materials/physical.ts";
import { LightLists } from "../src/hybrid/tables/lights/light-lists.ts";
import { LightList, SkyLight } from "../src/hybrid/tables/lights/light-table.ts";
import { sunOf } from "../src/hybrid/tables/lights/lights.ts";
import { Light, lightKind } from "../src/hybrid/shared/light.ts";
import { HybridInspector } from "../src/hybrid/tables/diagnostics.ts";
import { BounceMaterials } from "../src/hybrid/tables/bounce.ts";
import { MotionTable } from "../src/hybrid/tables/motion.ts";
import { compileParticles } from "../src/hybrid/passes/prepare/particles.ts";
import { compileVolume } from "../src/hybrid/tables/materials/volumes.ts";
import { Line2 } from "three/addons/lines/webgpu/Line2.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import { materialAt as at, materialFlags, MaterialProperties } from "../src/hybrid/tables/materials/layout.ts";

const slots = (m: T.Material) => Object.keys(m).filter(k=>k.endsWith("Node")).sort();
const scatter = ["thicknessColorNode","thicknessDistortionNode","thicknessAmbientNode",
  "thicknessAttenuationNode","thicknessPowerNode","thicknessScaleNode"];
const phong = ["shininessNode","specularNode"];
const dashed = ["dashScaleNode","dashSizeNode","gapSizeNode","offsetNode"];
const particle = ["rotationNode","scaleNode"];

// Check each class, not just the union. The physical material's individual
// routes and input types are tested in hybrid-api.test.ts.
test("r188 WebGPU exports and node slots across all 17 material classes",()=>{
  const base = slots(new T.NodeMaterial());
  const physical = slots(new T.MeshPhysicalNodeMaterial()).filter(k=>!base.includes(k));
  const fields:Record<string,string[]>={
    NodeMaterial:[], MeshBasicNodeMaterial:[], MeshNormalNodeMaterial:[], MeshMatcapNodeMaterial:[],
    MeshToonNodeMaterial:["emissiveNode"], MeshLambertNodeMaterial:["emissiveNode"],
    MeshPhongNodeMaterial:["emissiveNode",...phong],
    MeshStandardNodeMaterial:["emissiveNode","roughnessNode","metalnessNode"],
    MeshPhysicalNodeMaterial:physical, MeshSSSNodeMaterial:[...physical,...scatter],
    PointsNodeMaterial:[...particle,"sizeNode"],SpriteNodeMaterial:particle,
    LineBasicNodeMaterial:[],Line2NodeMaterial:dashed,LineDashedNodeMaterial:dashed,
    VolumeNodeMaterial:["offsetNode","scatteringAnisotropyNode","scatteringEmissiveNode","scatteringNode"],ShadowNodeMaterial:[],
  };
  assert.equal(base.length,24);
  assert.equal(physical.length,22);
  const classes = Object.entries(T).filter(([k])=>k.endsWith("NodeMaterial"));
  assert.deepEqual(classes.map(([k])=>k).sort(),Object.keys(fields).sort());
  const union = new Set<string>();
  for(const [name,C] of classes) {
    const m=new (C as new()=>T.NodeMaterial)();
    const found=slots(m);
    assert.deepEqual(found,[...base,...fields[name]!].sort(),name);
    found.forEach(s=>union.add(s));
    m.dispose();
  }
  assert.equal(union.size,64);
});

test("Phong slots are typed hit programs, independent from physical specular and the path tracer",()=>{
  const m=new T.MeshPhongNodeMaterial();
  m.specularNode=vec3(uv(),.1);
  m.shininessNode=uniform(37);
  const result=compileNodeMaterial(m,{hybrid:{}});
  assert.deepEqual(result.dropped,[]);
  assert.deepEqual([...result.used].sort(),phong);
  assert.match(result.code,/fx\.model\.z/);
  assert.match(result.code,/fx\.specular/);
  assert.deepEqual(compileNodeMaterial(m).dropped.map(d=>d.slot).sort(),phong);
  m.shininessNode=screenUV.x;
  const partial=compileNodeMaterial(m,{hybrid:{}});
  assert.deepEqual(partial.used,["specularNode"]);
  assert.deepEqual(partial.dropped.map(d=>d.slot),["shininessNode"]);
});

test("SSS is gated by thickness color, with six independent inputs alongside physical thickness",()=>{
  const m = new T.MeshSSSNodeMaterial();
  const inactive=compileNodeMaterial(m,{hybrid:{}});
  assert.deepEqual(inactive.dropped,[]);
  assert.deepEqual(inactive.used,[]);
  assert.equal(hitModel(m,inactive),"physical");
  m.thicknessColorNode=vec3(.4,1,.7);
  m.thicknessNode=uniform(.25);
  m.thicknessPowerNode=uniform(3);
  const fn=compileNodeMaterial(m,{hybrid:{}});
  assert.deepEqual(fn.dropped,[]);
  assert.deepEqual([...fn.used].sort(),[...scatter,"thicknessNode"].sort());
  assert.equal(hitModel(m,fn),"sss");
  assert.match(fn.code,/fx\.scatterParams\.z/);
  assert.match(fn.code,/fx\.thickness\s*=/);
  m.thicknessColorNode=vec3(screenUV,.5);
  const partial=compileNodeMaterial(m,{hybrid:{}});
  assert.deepEqual(partial.dropped.map(d=>d.slot),["thicknessColorNode"]);
  assert.equal(hitModel(m,partial),"physical");
  assert.ok(partial.used.includes("thicknessNode"));
});

test("physical hit vectors overwrite their full range without touching the neighboring blocks", () => {
  const m = new T.MeshPhysicalNodeMaterial();
  const map = new T.Texture();
  map.image = { width: 8, height: 4 };
  m.specularColor.setRGB(0.125, 0.25, 0.75);
  m.specularColorMap = m.clearcoatNormalMap = m.bumpMap = m.lightMap = m.transmissionMap = map;
  m.bumpScale = m.clearcoat = m.thickness = 0.5;
  m.lightMapIntensity = 3;
  m.transmission = 0.75;
  m.dispersion = 0.25;
  const maps = { add: (t?: T.Texture | null) => t === map ? 13 : 0 };
  const p = new Float32Array(MaterialProperties.size / 4).fill(-1);
  assert.ok(physicalCoordinates(m, physicalProperties(m, p, maps)));
  assert.ok(p.subarray(0, at.specularColor).every(v => v === -1));
  assert.ok(p.subarray(at.model).every(v => v === -1));
  assert.deepEqual([...p.subarray(at.specularColor, at.sheenColor)], [0.125, 0.25, 0.75, 0, 0, 13, 0, 0]);
  assert.deepEqual([...p.subarray(at.clearcoatNormalScale, at.unused)], [1, 1, 13, 13, 0, 1, 13, 3, 13, 0, 0.5, 0.25]);
  assert.deepEqual([p[at.bumpScale], p[at.flags]], [0.5, materialFlags.hidesBack]);
  const plain = new T.MeshPhysicalNodeMaterial();
  const fresh = new Float32Array(MaterialProperties.size / 4).fill(-1);
  physicalProperties(plain, fresh, maps);
  assert.equal(physicalCoordinates(plain, physicalProperties(plain, p, maps)), false);
  assert.deepEqual(p, fresh);
});

test("regular and node material properties select the same hit models and maps",()=>{
  const map=new T.Texture();
  map.magFilter=T.NearestFilter;
  const maps={add:(t?:T.Texture|null)=>t===map?9:0};
  const p=new Float32Array(MaterialProperties.size/4);
  for(const [kind,key,a,b] of [
    ["phong","specularMap",new T.MeshPhongMaterial(),new T.MeshPhongNodeMaterial()],
    ["toon","gradientMap",new T.MeshToonMaterial(),new T.MeshToonNodeMaterial()],
    ["matcap","matcap",new T.MeshMatcapMaterial(),new T.MeshMatcapNodeMaterial()],
  ] as const) {
    const samples=[];
    for(const m of [a,b]){
      p.fill(0);
      Object.assign(m,{[key]:map});
      assert.equal(hitModel(m),kind);
      assert.equal(modelProperties(kind,m,p,maps),modelLighting);
      assert.equal(p[at.modelMap],9);
      assert.equal(p[at.modelMapNearest],1);
      samples.push(p.slice());
    }
    assert.deepEqual(samples[0],samples[1]);
  }
  const m=new T.MeshPhongMaterial({shininess:55});
  m.specular.setRGB(0.5,0.25,0.75);
  modelProperties("phong",m,p,maps);
  assert.equal(p[at.shininess],55);
  assert.deepEqual([...p.slice(at.specularColor,at.diffuseRoughness)],[0.5,0.25,0.75]);
  const basic=new T.MeshBasicNodeMaterial();
  assert.equal(hitModel(basic),"unlit");
  assert.equal(hitModel(new T.MeshLambertMaterial()),"lambert");
  const final=new T.MeshPhongNodeMaterial();
  final.fragmentNode=vec4(.2);
  assert.equal(hitModel(final,compileNodeMaterial(final,{hybrid:{}})),"unlit");
});

test("line, particle and volume slots need the corresponding hit context",()=>{
  const fields=new Set<string>();
  for(const [material,names] of [
    [new T.Line2NodeMaterial(),dashed],[new T.LineDashedNodeMaterial(),dashed],
    [new T.SpriteNodeMaterial(),particle],[new T.PointsNodeMaterial(),[...particle,"sizeNode"]],
    [new T.VolumeNodeMaterial(),["scatteringNode","scatteringEmissiveNode","offsetNode"]],
  ] as const){
    for(const slot of names){
      fields.add(slot);
      Object.assign(material,{[slot]:slot.startsWith("scattering")?()=>vec3(1):float(.5)});
      const fn=compileNodeMaterial(material,{hybrid:{}});
      assert.ok(fn.dropped.some(d=>d.slot===slot),slot);
      if (material instanceof T.PointsNodeMaterial || material instanceof T.SpriteNodeMaterial) {
        const points=material instanceof T.PointsNodeMaterial;
        if (points) {
          const native=compileParticles(new T.Points(new T.PlaneGeometry(),material),material);
          assert.ok(!("reason" in native) && native.program.dropped.some(d=>d.slot===slot && d.needs[0]?.includes("point-list")));
          material.positionNode=vec3(0);
        }
        const plan=compileParticles(new T.Sprite(material),material);
        assert.ok(!("reason" in plan) && plan.program.used.includes(slot) && plan.program.particle,slot);
        material.positionNode=null;
      } else if (material instanceof T.VolumeNodeMaterial) {
        assert.ok(compileVolume(material).used.includes(slot),slot);
      } else {
        let line;
        if (material instanceof T.Line2NodeMaterial) {
          material.dashed=true;
          line=new Line2(new LineGeometry().setPositions([0,0,0,1,0,0]),material);
        } else {
          line=new T.Line(new T.BufferGeometry().setFromPoints([new T.Vector3(),new T.Vector3(1,0,0)]),material);
        }
        line.computeLineDistances();
        const plan=compileParticles(line,material);
        assert.ok(!("reason" in plan) && plan.program.used.includes(slot),slot);
      }
      Object.assign(material,{[slot]:null});
    }
  }
  assert.equal(fields.size,9);

});

/** Light lists whose rows can be read by the struct in them. */
function readableLists() {
  const lists=new LightLists();
  const rows:Float32Array<ArrayBuffer>[]=[];
  const set=lists.rows.set.bind(lists.rows);
  lists.rows.set=(slot,row)=>{rows[slot]=row.slice() as Float32Array<ArrayBuffer>;set(slot,row);};
  return {lists,
    head:(row=0)=>LightList.view(rows[row]!.buffer),
    sky:(row:number)=>SkyLight.view(rows[row]!.buffer),
    light:(row:number)=>Light.view(rows[row]!.buffer)};
}

test("the scene list has every light of the scene, with and without a shadow",()=>{
  const {lists,head,sky,light}=readableLists();
  const camera=new T.PerspectiveCamera();
  const sun=new T.DirectionalLight(0xffffff,3);
  sun.castShadow=true;
  const fill=new T.PointLight(0xffffff,5);
  const hemisphere=new T.HemisphereLight(0xffffff,0x000000,2);
  const ambient=new T.AmbientLight(0xffffff,.5);
  // Rays read a list even without any light in it.
  lists.begin();
  lists.finishScene(camera);
  assert.equal(head().count,0);
  assert.equal(lists.rows.bytes,16*4);
  lists.begin();
  lists.scene.push(fill,sun,ambient,hemisphere);
  lists.finishScene(camera);
  const {ambient:open,count,first,skies,endless,stride}=head();
  assert.deepEqual([...open,count,first,skies,endless,stride],[.5,.5,.5,2,2,1,1,0]);
  assert.deepEqual([...sky(first-1).sky,...sky(first-1).ground],[2,2,2,0,0,0]);
  // Lights are in the order of their creation, and only one with a shadow has casters.
  assert.deepEqual([light(first).kind&255,light(first).kind>>8,light(first).color[0]],[lightKind.distant,1,3]);
  assert.deepEqual([light(first+1).kind,light(first+1).color[0]],[lightKind.local,5]);
  lists.begin();
  lists.scene.push(hemisphere,new T.HemisphereLight());
  lists.finishScene(camera);
  assert.deepEqual([head().count,head().skies,head().first],[0,2,3]);
  lists.begin();
  lists.scene.push(new T.RectAreaLight());
  lists.finishScene(camera);
  assert.deepEqual(lists.sceneMissing,[]);
  assert.equal(lists.sceneArea,true);
  assert.equal(light(head().first).kind,lightKind.area);
  lists.begin();
  assert.deepEqual(lists.sceneMissing,[]);
});

test("only the scene list has a light grid, and its cells follow the usual range of a light",()=>{
  const grid=(...ranges:number[])=>{
    const {lists,head,sky}=readableLists();
    lists.begin();
    const own=lists.add(lights([new T.PointLight(),new T.HemisphereLight()]));
    assert.equal(lists.rows.tail,0);
    lists.scene.push(...ranges.map(range=>new T.PointLight(0xffffff,1,range)),new T.HemisphereLight());
    lists.finishScene(new T.PerspectiveCamera());
    const local=head(own.offset), scene=head();
    assert.deepEqual([local.count,local.skies,local.stride],[1,1,0]);
    // Rays that hit nothing only read the hemisphere lights, so those are before all others.
    for (const {first} of [local,scene]) assert.equal(sky(first-1).direction[1],1);
    assert.equal(scene.cells,scene.stride && lists.rows.capacity*4);
    assert.ok(lists.rows.extent>=lists.rows.bytes+lists.rows.tail);
    return {width:scene.width,stride:scene.stride,endless:scene.endless};
  };
  const near=grid(8,8,8,8);
  assert.deepEqual(near,{width:2,stride:1,endless:0});
  assert.ok(grid(8,8,8,1e6).width<=64*2*8*20);
  assert.equal(grid(8,Infinity,0,8).endless,2);
  assert.equal(grid(...Array<number>(128).fill(8)).stride,1);
  assert.equal(grid(...Array<number>(129).fill(8)).stride,2);
  // A few lights are all visited instead.
  assert.equal(grid(8,8,8).stride,0);
});

test("the sun is the strongest distant light, and one with a shadow comes first",()=>{
  const light=(intensity:number,castShadow=false)=>Object.assign(new T.DirectionalLight(0xffffff,intensity),{castShadow});
  const pick=(...lights:T.DirectionalLight[])=>lights.reduce<ReturnType<typeof sunOf>>(sunOf,undefined);
  const [day,moon,fill,off]=[light(3,true),light(.2,true),light(9),light(0,true)];
  assert.equal(pick(fill,moon,day),day);
  assert.equal(pick(day,moon,fill),day);
  assert.equal(pick(off,moon),moon);
  assert.equal(pick(off,fill),fill);
  assert.equal(pick(off),undefined);
});

test("missing model inputs and unsupported lighting cannot silently claim full secondary coverage",()=>{
  const renderer = {shadowMap:{transmitted:false}} as T.WebGPURenderer;
  const device={limits:{maxSampledTexturesPerShaderStage:16,maxTextureArrayLayers:256}} as GPUDevice;
  const hits=new BounceMaterials(renderer,device,()=>{throw Error("unexpected GPU query")});
  const inspector=new HybridInspector();
  const geometry=new T.PlaneGeometry();
  const inspect=(m:T.Material,light?:T.Light)=>{
    const params=ViewParams.create();
    inspector.begin();
    hits.begin(new T.Scene(),new T.PerspectiveCamera(),params,0);
    if (light) hits.sceneLight(light);
    const mesh=new T.Mesh(geometry,m);
    const row=inspector.record(mesh,m,-1,0,6);
    const {info}=hits.reserve(m,geometry,mesh);
    hits.finishLights(new T.PerspectiveCamera());
    hits.describe(inspector,row,m,geometry,info);
    return row;
  };
  for(const [material,key] of [
    [new T.MeshToonMaterial(),"gradientMap"],[new T.MeshToonNodeMaterial(),"gradientMap"],
    [new T.MeshPhongMaterial(),"specularMap"],[new T.MeshPhongNodeMaterial(),"specularMap"],
    [new T.MeshMatcapMaterial(),"matcap"],[new T.MeshMatcapNodeMaterial(),"matcap"],
  ] as const){
    Object.assign(material,{[key]:new T.Texture()});
    const row=inspect(material);
    assert.equal(row.coverage,"partial",material.type);
    assert.equal(hits.partial,1);
    assert.ok(row.issues.some(i=>i.reason==="texture" && i.slot===key),key);
  }
  assert.equal(inspect(new T.MeshToonNodeMaterial()).issues[0]?.reason,"toon-step");
  for (const m of [new T.MeshNormalMaterial(), new T.MeshNormalNodeMaterial()]) {
    assert.equal(inspect(m,new T.RectAreaLight()).hitModel,"normal");
    assert.equal(inspect(m).coverage,"full");
  }
  for (const m of [new T.ShadowMaterial(), new T.ShadowNodeMaterial()]) {
    assert.equal(inspect(m).hitModel,"shadow");
    assert.equal(hits.dropped,0);
  }
  class Inherited extends T.MeshPhongNodeMaterial {}
  class Custom extends T.MeshPhongNodeMaterial {
    override setupLightingModel() { return super.setupLightingModel(); }
  }
  assert.equal(inspect(new Inherited()).hitModel,"phong");
  assert.equal(inspect(new Custom()).coverage,"risk");
  const env=new T.MeshPhongMaterial({envMap:new T.CubeTexture()});
  assert.equal(inspect(env).issues[0]?.slot,"envMap");
  assert.equal(hits.partial,1);
  assert.equal(inspect(new T.NodeMaterialInstance(new Custom())).issues[0]?.reason,"material-model");
  assert.equal(inspect(new T.MeshStandardMaterial(),new T.RectAreaLight()).issues[0]?.reason,"area-light");
  assert.equal(hits.partial,1);
  assert.equal(inspect(new T.MeshPhongMaterial(),new T.LightProbe()).coverage,"full");
  assert.equal(hits.partial,0);
  class Unknown extends T.Light {}
  assert.equal(inspect(new T.MeshPhongMaterial(),new Unknown()).issues[0]?.reason,"scene-light");
  assert.equal(hits.partial,1);
  assert.equal(inspect(new T.MeshMatcapMaterial(),new T.RectAreaLight()).coverage,"full");
  assert.equal(hits.partial,0);
  assert.equal(inspect(new T.MeshSSSNodeMaterial()).coverage,"full");
  const m=new T.MeshSSSNodeMaterial();
  m.thicknessColorNode=vec3(1,0,0);
  const sss=inspect(m);
  assert.equal(sss.hitModel,"sss");
  assert.equal(sss.coverage,"full");
  assert.deepEqual([...sss.compiled].sort(),[...scatter].sort());
  const missing=new T.MeshPhongNodeMaterial();
  missing.specularNode=vec3(screenUV,1);
  assert.equal(inspect(missing).coverage,"risk");
  missing.specularNode=vec3(1,0,0);
  missing.needsUpdate=true;
  assert.equal(inspect(missing).coverage,"full");
  hits.dispose();geometry.dispose();
});

test("view-dependent classic materials cannot reuse a stale camera highlight in a reflection",()=>{
  const motion=new MotionTable(true);
  motion.begin();
  for(const m of [new T.MeshMatcapMaterial(),new T.MeshToonMaterial(),new T.MeshPhongMaterial(),new T.MeshNormalMaterial()]){
    const obj=new T.Mesh(new T.PlaneGeometry(),m);
    assert.ok(motion.register(obj,1).color<0,m.type);
  }
});
