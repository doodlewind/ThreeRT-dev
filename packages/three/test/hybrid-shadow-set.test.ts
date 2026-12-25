import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { ShadowSet } from "../src/hybrid/lights/shadow-set.ts";
import type { DirectLight } from "../src/hybrid/lights/lights.ts";

function lamp(x: number, y: number, z: number, intensity = 30, reach = 4) {
  const light = new T.PointLight(0xffffff, intensity, reach);
  light.position.set(x,y,z);
  return light;
}
const view = () => new T.PerspectiveCamera(70,1,0.1,300);
test("over-budget selection includes a bulb outside the image whose light reaches the frustum", () => {
  const camera = view();
  const sun = new T.DirectionalLight(0xffffff, 7);
  const first = lamp(60,5,-2,1e6);
  const crossing = lamp(3.8,0,-3);
  const weak = lamp(0,0,-3,0.1);
  const dark = lamp(0,0,0,0);
  const strong = lamp(0,1,-4,20);
  const all = [first,weak,dark,sun,crossing,strong];
  for (const lamps of [all.slice(), all.slice().reverse()]) {
    new ShadowSet().select(lamps,camera,3);
    assert.deepEqual(lamps.map(l=>l.id),[sun,crossing,strong].map(l=>l.id));
  }
});
test("disjoint cones, parent transforms, held slots, previews and reordering", () => {
  const camera = view();
  const parent = new T.Group();
  const back = new T.SpotLight(0xffffff,1e6,8,0.1);
  back.position.set(0,0,3);
  back.target.position.set(0,0,10);
  const a = lamp(0,0,-2,1), b = lamp(0,0,-2,0.99);
  parent.add(a);
  const lights = new ShadowSet();
  const pick = (preview = false) => {
    const set: DirectLight[] = [back,b,a];
    lights.select(set,camera,1,preview);
    return set[0];
  };
  assert.equal(pick(),a);
  b.intensity = 2;
  assert.equal(pick(true),b);
  b.intensity = 1.06;
  assert.equal(pick(),a);
  parent.position.x = 50;
  assert.equal(pick(),b);
  const stable = [b,back,a];
  lights.select(stable,camera,3);
  assert.deepEqual(stable.map(l=>l.id),[back,a,b].map(l=>l.id));
});

test("temporal channels go to the strongest lamps, and a lamp keeps its channel", () => {
  const camera = view();
  const night = new T.DirectionalLight(0xffffff, 0);
  const off = lamp(0,0,-2,0), dim = lamp(0,0,-3,1);
  const a = lamp(-1,0,-3,20), b = lamp(1,0,-3,20), c = lamp(0,1,-3,20);
  const all = [night,off,dim,a,b,c];
  const set = new ShadowSet();
  const pick = (ranked = true, preview = false, from = all, budget = 11) => {
    const lights: DirectLight[] = from.slice();
    set.select(lights,camera,budget,preview,ranked);
    assert.equal(new Set(lights).size, Math.min(from.length,budget));
    return lights.map(light => light.id);
  };
  const ids = (...lights: DirectLight[]) => lights.map(light => light.id);
  // The sun is down and the first bulb is off. Neither may hold a channel,
  // and the result does not depend on the traversal order.
  assert.deepEqual(pick(), ids(a,b,c,night,off,dim));
  assert.deepEqual(pick(true,false,all.slice().reverse()), ids(a,b,c,night,off,dim));
  // A slightly stronger challenger does not take over.
  dim.intensity = 26;
  assert.deepEqual(pick(), ids(a,b,c,night,off,dim));
  // A clearly stronger one takes only the weakest lamp's channel.
  b.intensity = 10;
  assert.deepEqual(pick(true,true).slice(0,3), ids(a,dim,c));
  assert.deepEqual(pick(), ids(a,dim,c,night,off,b));
  // An unlit holder yields at once, even to a weak lamp.
  a.intensity = 0;
  assert.deepEqual(pick().slice(0,3), ids(b,dim,c));
  // The channels also follow importance when the scene exceeds the budget.
  assert.deepEqual(pick(true,false,all,4).slice(0,3), ids(b,dim,c));
  // Without a uniform route a new order would rebuild every lit material.
  assert.deepEqual(pick(false), ids(night,off,dim,a,b,c));
});
