import assert from "node:assert/strict";
import test from "node:test";
import { Texture } from "three/webgpu";
import { texture } from "three/tsl";
import { createExposureMeter, createWhiteBalance, exposureSettings, whiteBalanceSettings } from "../src/hybrid/scene/exposure.ts";

test("exposure validates gain, elapsed time and half-lives",()=>{
  assert.deepEqual(exposureSettings({minimum:1}),{middleGrey:.18,minimum:1,maximum:8,brighten:.48,dim:.16});
  for(const k of ["middleGrey","minimum","maximum","brighten","dim"]) {
    for(const n of [0,-1,NaN,Infinity])assert.throws(()=>exposureSettings({[k]:n}),RangeError);
  }
  for(const o of [{minimum:12},{maximum:65505},{minimum:1e-9}])assert.throws(()=>exposureSettings(o),RangeError);
  const source=texture(new Texture());
  const a=createExposureMeter(source),b=createExposureMeter(source);
  assert.notEqual(a.gain,b.gain);
  for(const o of [{strength:-1},{strength:1.1},{shadows:-.1},{highlights:Infinity},{shadows:13}])
    assert.throws(()=>a.localGain(o),RangeError);
  assert.equal(a.localGain({strength:0}),a.gain);
  assert.equal(a.localGain({shadows:0,highlights:0}),a.gain);
  assert.notEqual(a.localGain(),a.gain);
  a.advance(0);
  assert.throws(()=>b.advance(NaN),RangeError);
  assert.throws(()=>a.advance(-1),RangeError);
  b.reset();
  a.dispose();
  b.dispose();
});

test("white balance validates strength, limit, half-life and reference",()=>{
  assert.deepEqual(whiteBalanceSettings({limit:.4}),{strength:.6,limit:.4,settle:.6,reference:1});
  for(const o of [{strength:-.1},{strength:1.1},{strength:NaN},{limit:-1},{limit:5},{settle:0},{settle:Infinity},{reference:0},{reference:NaN}])
    assert.throws(()=>whiteBalanceSettings(o),RangeError);
  const balance=createWhiteBalance(texture(new Texture()));
  balance.advance(0);
  assert.throws(()=>balance.advance(-1),RangeError);
  balance.reset();
  balance.dispose();
});
