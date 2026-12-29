import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { ShadowSet } from "../src/hybrid/tables/lights/shadow-set.ts";
import type { DirectLight } from "../src/hybrid/tables/lights/lights.ts";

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

test("a lamp keeps its place while others come and go", () => {
  const camera = view();
  const lamps = [1,2,3,4,5].map(x => lamp(x * 0.1,0,-3,20));
  const [a,b,c,d,e] = lamps;
  const set = new ShadowSet();
  const pick = (from: DirectLight[], free = true, preview = false, budget = 11) => {
    const lights = from.slice();
    set.select(lights,camera,budget,preview,free);
    assert.equal(new Set(lights).size, Math.min(from.length,budget));
    return lights.map(light => light.id);
  };
  const ids = (...lights: DirectLight[]) => lights.map(light => light.id);
  assert.deepEqual(pick([d,b,a,c]), ids(a,b,c,d));
  // The last one moves into the gap, and the rest stay.
  assert.deepEqual(pick([a,c,d]), ids(a,d,c));
  assert.deepEqual(pick([e,d,c,b,a], true, true), ids(a,d,c,b,e));
  assert.deepEqual(pick([a,b,c,d,e]), ids(a,d,c,b,e));
  // So it is when the scene exceeds the budget.
  a.intensity = 0.1;
  assert.deepEqual(pick(lamps, true, false, 4), ids(e,d,c,b));
  // Without a uniform route a new order would rebuild every lit material.
  assert.deepEqual(pick(lamps, false), ids(a,b,c,d,e));
});
