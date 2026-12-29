import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { texture } from "three/tsl";
import { createMotionResolve, offsets, resolveSettings } from "../src/hybrid/passes/upscale/resolve.ts";

test("motion resolve validates sample weights and starts centred",()=>{
  assert.deepEqual(offsets[0],[0,0]);
  for(const axis of [0,1]) assert.equal(offsets.reduce((s,p)=>s+p[axis],0),0);
  assert.equal(new Set(offsets.map(String)).size,offsets.length);
  for(const opt of [{motion:0},{motion:NaN},{jitter:-1},{jitter:.51},{jitter:Infinity},
      {current:0},{current:1.1},{current:NaN}])assert.throws(()=>resolveSettings(opt),RangeError);
  const image=texture(new T.Texture()),depth=texture(new T.DepthTexture(1,1)),camera=new T.PerspectiveCamera();
  const original=camera.projectionMatrix.clone();
  const a=createMotionResolve(image,depth,image,camera),b=createMotionResolve(image,depth,image,camera,{jitter:0});
  assert.notEqual(a.getTextureNode().value,b.getTextureNode().value);
  for(const share of [0,-1,1.5,NaN])assert.throws(()=>a.setResolutionScale(share),RangeError);
  assert.equal(a.setResolutionScale(2/3),a);
  a.reset();b.reset();a.dispose();b.dispose();
  assert.ok(camera.projectionMatrix.equals(original));
});
