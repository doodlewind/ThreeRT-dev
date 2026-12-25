import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { LightHistory,writeEnvironmentTint } from "../src/hybrid/lights/light-history.ts";
import { packedMapLayout } from "../src/hybrid/scene/textures.ts";
import { ViewParams } from "../src/hybrid/view/view.ts";

test("a directional HDR multiplier is world-space, finite and exclusive to traced sky",()=>{
  const scene=new T.Scene(), data=ViewParams.create();
  scene.environment=new T.Texture();
  data.environment=1;
  const profile=scene.userData.threeRTEnvironmentGradient={
    horizon:new T.Color(1,2,3),falloff:4,forward:new T.Color(6,5,4),direction:new T.Vector3(3,0,4),exponent:16
  };
  const history=new LightHistory();
  const write=()=>{
    writeEnvironmentTint(data,scene,true);
    return history.update(data,scene,[]);
  };
  assert.equal(write(),true);
  assert.equal(write(),false);
  assert.deepEqual([...data.horizonTint,data.horizonFalloff,...data.glowTint,data.glowExponent],[1,2,3,4,6,5,4,16]);
  assert.ok(Math.abs(data.glowDirection[0]-0.6)<1e-6);
  profile.direction.set(-1,0,0);
  assert.equal(write(),true);
  assert.equal(write(),false);
  profile.direction.set(0,0,0);
  write();
  assert.deepEqual([data.horizonFalloff,data.glowExponent],[4,0]);
  profile.horizon.r=Infinity;
  write();
  assert.deepEqual([data.horizonFalloff,data.glowExponent],[0,0]);
  profile.horizon.r=1;
  write();
  writeEnvironmentTint(data,scene,false);
  assert.deepEqual([data.horizonFalloff,data.glowExponent],[0,0]);
});

test("secondary texture growth respects hardware layer and memory limits",()=>{
  assert.deepEqual(packedMapLayout(85,2048),{limit:1024,layers:128,side:256});
  assert.deepEqual(packedMapLayout(256,256),{limit:256,layers:256,side:256});
  assert.deepEqual(packedMapLayout(395,2048),{limit:1024,layers:512,side:176});
  for(const limit of [8,128,256,300,512,2048]) for(const n of [1,8,15,128,255,257,395,513,999,1300]) {
    const {layers,side}=packedMapLayout(n,limit);
    assert.ok(layers<=limit && side<=256 && side>=128);
    assert.ok(side*side*layers*8<=128*1024*1024);
    assert.ok(layers>=Math.min(n,limit,1024));
  }
});
