import test from "node:test";
import assert from "node:assert/strict";
import * as T from "three/webgpu";
import { HitMedia } from "../src/hybrid/materials/media.ts";
import { ViewParams } from "../src/hybrid/view/view.ts";
import { shadersOf } from "./view-program.ts";

test("optional fog scattering only applies to exponential fog, within its range", () => {
  const media=new HitMedia(),scene=new T.Scene();
  const params=ViewParams.create();
  const fogOf=({linearFog,fogStart,fogEnd,fogDensity,fogColor,fogAlbedo,fogAnisotropy}=params)=>
    [linearFog,fogStart,fogEnd,fogDensity,...fogColor,fogAlbedo,fogAnisotropy];
  const settings=scene.userData.threeRTFogScattering={albedo:0.75,anisotropy:0.5};
  const fog=new T.Color(0.125,0.25,0.375);
  scene.fog=new T.Fog(fog,2,20);
  media.begin(scene,params);
  assert.equal(media.scattering,false);
  assert.deepEqual(fogOf(),[1,2,20,0,0.125,0.25,0.375,0,0]);
  scene.fog=new T.FogExp2(fog,0.0625);
  media.begin(scene,params);
  assert.ok(media.scattering);
  assert.deepEqual(fogOf(),[0,0,0,0.0625,0.125,0.25,0.375,0.75,0.5]);
  media.add(new T.Object3D(),{density:0.1,color:fog},params);
  assert.equal(params.mediaCount,1);
  assert.equal(params.fogAlbedo,0.75);
  settings.albedo=0;
  media.begin(scene,params);
  assert.ok(media.scattering);
  assert.equal(params.fogAlbedo,0);
  for(const [albedo,anisotropy] of [[-0.1,0.2],[1.2,0.3],[NaN,0],[1,0.99],[1,Infinity]]){
    Object.assign(settings,{albedo,anisotropy});
    media.begin(scene,params);
    assert.equal(media.scattering,false);
    assert.equal(params.fogAlbedo,0);
    assert.equal(params.fogAnisotropy,0);
  }
  scene.fog=null;
  media.begin(scene,params);
  assert.equal(media.fog,false);
  assert.equal(params.linearFog,0);
  assert.equal(params.fogDensity,0);
});

test("only the shadow pass evaluates scattering",()=>{
  assert.ok(!shadersOf().shadows.includes("cameraScattering"));
  const {shadows,...others}=shadersOf({paths:()=>"// indirect",extraShadows:true,scattering:true});
  assert.match(shadows,/lightVisibility\(eye\+t\*ray,incoming,lampDistance\(d,lamp.radius,vec2f\(0\)\),lightCasters\(lamp\)\)/);
  assert.equal(shadows.split("textureStore(scattered,").length,2);
  assert.ok(others["receiver rays"]);
  for(const code of Object.values(others)) assert.ok(!code.includes("scattered"));
});
