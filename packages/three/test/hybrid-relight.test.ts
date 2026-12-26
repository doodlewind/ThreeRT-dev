import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { lights } from "three/tsl";
import { directPlan } from "../src/hybrid/view/frame-plan.ts";
import { LightLists } from "../src/hybrid/lights/light-lists.ts";
import { LightWriter } from "../src/hybrid/lights/lights.ts";
import { LightRegions } from "../src/hybrid/lights/relight.ts";
import { TemporalFilter } from "../src/hybrid/lighting/temporal.ts";
import type { SignalSources } from "../src/hybrid/view/program.ts";
import { regionCapacity, ViewParams } from "../src/hybrid/view/view.ts";

test("bounded lighting records both old and new volumes and handles stable traversal", () => {
  const regions = new LightRegions();
  const p = ViewParams.create();
  const group = new T.Group();
  const red = new T.PointLight(0xff0000,10,5);
  const green = new T.SpotLight(0x00ff00,10,7);
  green.position.set(1,2,3);
  group.add(red);
  const run = (lights:T.Light[]) => { assert.equal(regions.update(p,lights),false); return p.regionCount; };
  assert.equal(run([red,green]),2);
  assert.equal(run([green,red]),0);
  red.intensity = 0;
  assert.equal(run([green,red]),1);
  assert.deepEqual([...p.regions.slice(0,4)],[0,0,0,5]);
  red.intensity = 50;
  assert.equal(run([green,red]),1);
  group.position.z = 18;
  assert.equal(run([red,green]),2);
  assert.deepEqual([...p.regions.slice(0,8)],[0,0,0,5,0,0,18,5]);
  group.position.z += 0.2;
  assert.equal(run([red,green]),1);
  assert.ok(p.regions[3]<-5);
  green.target.position.y += 5;
  assert.equal(run([red,green]),1);
  assert.equal(run([]),2);
  assert.equal(run([]),0);
});

test("a finite lamp does not discard distant history, unbounded changes and overflow still cut", () => {
  const filter = new TemporalFilter({} as GPUDevice, 24);
  const p = ViewParams.create();
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const lights = [new T.PointLight(0xffffff,0,6)];
  const tick = (emission=false) => filter.prepare(p,scene,camera,null,[],lights,emission);
  assert.equal(tick(),1);
  assert.equal(tick(),2);
  lights[0].intensity=30;
  assert.equal(tick(true),3);
  assert.equal(p.regionCount,1);
  assert.equal(p.lightChanged,1);
  assert.equal(tick(),4);
  assert.equal(p.regionCount,0);
  lights[0].distance=0;
  assert.equal(tick(),1);
  assert.equal(tick(),2);
  for (let j=0;j<=regionCapacity;j++) lights.push(new T.PointLight(0x442200,10,4));
  assert.equal(tick(),1);
  assert.equal(filter.regions.overflow,true);
  assert.equal(tick(),2);
});

test("only material light edits cut history when scene and material rows share a buffer", t => {
  if (!("GPUBufferUsage" in globalThis)) {
    Reflect.set(globalThis, "GPUBufferUsage", { STORAGE: 128, COPY_DST: 8 });
    t.after(() => { Reflect.deleteProperty(globalThis, "GPUBufferUsage"); });
  }
  const device = {
    limits: { maxStorageBufferBindingSize: 2 ** 27 },
    createBuffer: ({size}: {size: number}) => ({size}),
    queue: { writeBuffer() {} },
  } as unknown as GPUDevice;
  const lists = new LightLists();
  const view = new T.PerspectiveCamera();
  const lamp = new T.PointLight(0xffffff, 10, 5);
  const privateLight = new T.AmbientLight();
  const a = lights([privateLight]), b = lights([]);
  const panel = new T.MeshStandardNodeMaterial();
  function tick(node?: T.LightsNode, sceneLight = true) {
    lists.begin();
    if (node) { lists.add(a); lists.add(b); }
    lists.bind(panel, node);
    if (sceneLight) lists.scene.push(lamp);
    lists.finishScene(view);
    const bytes = lists.rows.upload(device);
    return [lists.materialChanged, bytes > 0];
  }
  assert.deepEqual(tick(a), [true, true]);
  assert.deepEqual(tick(a), [false, false]);
  lamp.position.x = 2;
  assert.deepEqual(tick(a), [false, true]);
  privateLight.intensity = 2;
  assert.deepEqual(tick(a), [true, true]);
  assert.deepEqual(tick(b), [true, false]);
  assert.deepEqual(tick(b, false), [false, true]);
  assert.deepEqual(tick(undefined, false), [true, true]);
  assert.deepEqual(tick(undefined, false), [false, false]);
});

test("shadow routing only rejects replaced channels, lighting cuts keep geometric motion", () => {
  const filter = new TemporalFilter({} as GPUDevice, 12);
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const sun = new T.DirectionalLight();
  const spot = new T.SpotLight(0xffccaa, 10);
  const bulb = new T.PointLight(0x99bbff, 3, 5);
  const other = new T.PointLight(0xffffff, 2, 9);
  const all = [sun, spot, bulb, other];
  const writer = new LightWriter();
  filter.lighting.writer = writer;
  const p = ViewParams.create();
  function frame(...selected: typeof all) {
    selected.forEach((light,i) => {
      writer.write(light,p.lights[i]);
    });
    return [filter.prepare(p,scene,camera,null,selected,all), ...p.shadowHistory.subarray(0, 3), p.hasPreviousView];
  }
  assert.deepEqual(frame(sun,spot,bulb), [1,0,0,0,0]);
  assert.deepEqual(frame(sun,spot,bulb), [2,1,1,1,1]);
  assert.deepEqual(frame(sun,other,bulb), [3,1,0,1,1]);
  assert.deepEqual(frame(spot,other), [4,0,0.5,0,1]);
  // A lamp that just took over a channel must not weigh its first noisy
  // frame like the long history of the receiver it falls on.
  assert.deepEqual(frame(spot,other,bulb), [5,0.5,Math.fround(2/3),0,1]);
  // A shadow does not depend on how bright its light is, but the one of a lamp without an end can go anywhere.
  sun.intensity = 8;
  assert.deepEqual(frame(sun,other,bulb), [6,0,0.75,0.5,1]);
  spot.intensity = 90;
  assert.deepEqual(frame(sun,other,bulb), [1,0,0,0,1]);
  assert.deepEqual(frame(sun,other,bulb), [2,1,1,1,1]);
  camera.position.x = 10;
  assert.deepEqual(frame(sun,other,bulb), [1,0,0,0,0]);
});

test("the shadow of every light has a history of its own", () => {
  const filter = new TemporalFilter({} as GPUDevice, 3);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera();
  const lamps = [1,2,3,4,5,6].map(() => new T.PointLight()), other = new T.PointLight();
  const p = ViewParams.create(), writer = filter.lighting.writer = new LightWriter();
  const frame = (lights: T.PointLight[], layers = 2) => {
    for (const [i, light] of lights.entries()) writer.write(light, p.lights[i]);
    filter.prepare(p, scene, camera, null, lights, [...lamps, other], false, undefined, directPlan, { occlusion: "rays" }, layers);
    return [...p.shadowHistory.subarray(0, 8)];
  };
  assert.deepEqual(frame(lamps), [0,0,0,0, 0,0,0,0]);
  // The fourth channel is the occlusion. The fourth light is in the next layer.
  assert.deepEqual(frame(lamps), [1,1,1,1, 1,1,1,0]);
  assert.deepEqual(frame(lamps.with(4, other)), [1,1,1,1, 1,0,1,0]);
  assert.deepEqual(frame(lamps.with(4, other)), [1,1,1,1, 1,0.5,1,0]);
  // More layers are a new mask, which has nothing of the last frame.
  assert.deepEqual(frame(lamps.with(4, other), 3), [0,0,0,0, 0,0,0,0]);
});

test("a signal that is made in another way starts over alone", () => {
  const filter = new TemporalFilter({} as GPUDevice, 3);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(), sun = new T.DirectionalLight();
  const p = ViewParams.create();
  const frame = (sources: SignalSources, plan = directPlan) => {
    const frames = filter.prepare(p, scene, camera, null, [sun], undefined, false, undefined, plan, sources);
    return [frames, p.shadowHistory[0], p.shadowHistory[3], p.diffuseAge, p.reflectionAge];
  };
  const rays = { occlusion: "rays", diffuse: "rays", reflections: "rays" }, probes = { ...rays, diffuse: "probes" };
  assert.deepEqual(frame(rays), [1, 0, 0, 1, 1]);
  // Every surface is as new as its light. Nothing else has to hold the history back.
  assert.deepEqual(frame(rays), [2, 1, 1, 4, 4]);
  assert.deepEqual(frame(probes), [3, 1, 1, 1, 4]);
  assert.deepEqual(frame(probes), [3, 1, 1, 2, 4]);
  assert.deepEqual(frame({ ...probes, occlusion: "sparse rays" }), [3, 1, 0, 3, 4]);
  assert.deepEqual(frame({ occlusion: "sparse rays" }), [3, 1, 0.5, 0, 0]);
  assert.deepEqual(frame({ ...rays, occlusion: "sparse rays" }), [3, 1, Math.fround(2 / 3), 1, 1]);
  // A provider takes all of the light away, and nothing is left when it returns.
  assert.deepEqual(frame(rays, { ...directPlan, joint: true }).slice(3), [0, 0]);
  assert.equal(p.accumulates, 0);
  assert.deepEqual(frame(rays), [1, 0, 0, 1, 1]);
  filter.dispose();
});

test("a provider receiving motion guides keeps local light changes scoped", () => {
  for (const joint of [false, true]) {
    const filter = new TemporalFilter({} as GPUDevice, 12, joint);
    const plan = { ...directPlan, joint };
    assert.equal(filter.keepsLight(plan), false);
    const scene = new T.Scene();
    const camera = new T.PerspectiveCamera();
    const lamp = new T.SpotLight(0xffffff, 0, 5);
    const p = ViewParams.create();
    const tick = (emission = false) => filter.prepare(p, scene, camera, null, [], [lamp], emission, undefined, plan);
    assert.equal(tick(), 1);
    assert.equal(p.hasPreviousView, 0);
    lamp.intensity = 2;
    assert.equal(tick(), 2);
    assert.equal(p.regionCount, 1);
    assert.equal(p.regions[3], 5);
    lamp.position.x += 0.02;
    assert.equal(tick(), 3);
    assert.ok(p.regions[3] < -5);
    assert.equal(tick(true), 4);
    assert.equal(p.regionCount, 0);
    assert.equal(p.lightChanged, 1);
    lamp.distance = 0;
    assert.equal(tick(), 1);
    assert.equal(p.hasPreviousView, 1);
    camera.position.z += 10;
    assert.equal(tick(), 1);
    assert.equal(p.hasPreviousView, 0);
    filter.dispose();
  }
});

test("a street of lamps that fade together keeps the view's history", () => {
  const regions = new LightRegions(), p = ViewParams.create();
  const lamps = Array.from({ length: 26 }, (_, i) => { const l = new T.SpotLight(0xffffff, 10, 30, 1.2); l.position.set(i*20,8,0); l.target.position.set(i*20,0,0); l.updateMatrixWorld(); l.target.updateMatrixWorld(); return l; });
  regions.update(p,lamps); assert.equal(regions.update(p,lamps),false);
  lamps.forEach(l => { l.intensity *= 1.15; });
  assert.equal(regions.update(p,lamps),false);
  assert.equal(p.regionCount,regionCapacity);
  assert.equal(p.lightChanged,1);
  // One that is switched off meanwhile takes the place of one that fades.
  lamps.forEach(l => { l.intensity *= 1.15; }); lamps[25].intensity = 0;
  assert.equal(regions.update(p,lamps),false);
  assert.deepEqual([...p.regions.slice(0,4)],[500,8,0,30]);
  // More than there is room for at once still restarts everything.
  lamps.forEach(l => { l.intensity = l.intensity ? 0 : 10; });
  assert.equal(regions.update(p,lamps),true);
});

test("a headlight's region follows its cone", () => {
  const regions = new LightRegions(), p = ViewParams.create();
  const lamp = new T.SpotLight(0xffffff, 10, 40, 0.4); lamp.position.set(0,1,0); lamp.target.position.set(10,1,0); lamp.updateMatrixWorld(); lamp.target.updateMatrixWorld();
  regions.update(p,[lamp]);
  const half = 40 / (2*Math.cos(0.4));
  assert.ok(Math.abs(p.regions[0]-half) < 1e-3 && Math.abs(p.regions[3]-half) < 1e-3);
});

test("a gradual lamp keeps the history round it until it jumps", () => {
  const regions = new LightRegions(), p = ViewParams.create(), lamp = new T.SpotLight(0xffffff, 0, 30, 1.2); lamp.updateMatrixWorld(); lamp.target.updateMatrixWorld(); lamp.position.set(0,8,0); lamp.updateMatrixWorld(); lamp.userData.threeRTGradual = true;
  regions.update(p,[lamp]);
  for (let on = 0.02; on < 100; on *= 1.1) { lamp.intensity = on; assert.equal(regions.update(p,[lamp]),false); assert.equal(p.regionCount,0,`${on}`); }
  assert.equal(p.lightChanged,0);
  lamp.position.x += 0.5; lamp.updateMatrixWorld(); regions.update(p,[lamp]); assert.equal(p.regionCount,0);
  lamp.intensity = 0; regions.update(p,[lamp]); assert.equal(p.regionCount,1); assert.ok(p.regions[3] > 0);
});
