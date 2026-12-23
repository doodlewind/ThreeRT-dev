import test from "node:test";
import assert from "node:assert/strict";
import * as T from "three/webgpu";
import { HitMedia,mediaFloats } from "../src/hybrid-media.ts";
import { visibilityWGSL } from "../src/hybrid-visibility.ts";

test("optional fog scattering leaves the existing homogeneous medium layout unchanged", () => {
  const media=new HitMedia(),scene=new T.Scene();
  const start=16;
  const params=new Float32Array(start+mediaFloats);
  const settings=scene.userData.threeRTFogScattering={albedo:0.75,anisotropy:0.5};
  const fog=new T.Color(0.125,0.25,0.375);
  scene.fog=new T.Fog(fog,2,20);
  media.begin(scene,params);
  assert.equal(media.scattering,false);
  assert.deepEqual([...params.slice(start,start+8)],[1,2,20,0,0.125,0.25,0.375,0]);
  scene.fog=new T.FogExp2(fog,0.0625);
  media.begin(scene,params);
  assert.ok(media.scattering);
  assert.deepEqual([...params.slice(start,start+8)],[2,0.0625,0.5,0,0.125,0.25,0.375,0.75]);
  media.add(new T.Object3D(),{density:0.1,color:fog},params);
  assert.equal(params[start+3],1);
  assert.equal(params[start+7],0.75);
  settings.albedo=0;
  media.begin(scene,params);
  assert.ok(media.scattering);
  assert.equal(params[start+7],0);
  for(const [albedo,anisotropy] of [[-0.1,0.2],[1.2,0.3],[NaN,0],[1,0.99],[1,Infinity]]){
    Object.assign(settings,{albedo,anisotropy});
    media.begin(scene,params);
    assert.equal(media.scattering,false);
    assert.equal(params[start+7],0);
    assert.equal(params[start+2],0);
  }
  scene.fog=null;
  media.begin(scene,params);
  assert.deepEqual([...params.slice(start,start+8)],Array(8).fill(0));
});

test("a split trace evaluates scattering only on its primary visibility pass",()=>{
  const plain=visibilityWGSL("");
  assert.ok(!plain.includes("cameraScattering"));
  const wgsl=visibilityWGSL("",{bounce:"// indirect",split:true,extraShadows:true,scattering:true});
  assert.match(wgsl,/lightVisibility\(eye\+t\*ray,incoming,lampDistance\(d,lamp.shape.x,vec2f\(0\)\),u32\(lamp.shape.y\)\)/);
  assert.equal(wgsl.split("textureStore(scattered,").length,2);
  assert.ok(!wgsl.slice(wgsl.indexOf("fn indirectLight(")).includes("textureStore(scattered,"));
});
