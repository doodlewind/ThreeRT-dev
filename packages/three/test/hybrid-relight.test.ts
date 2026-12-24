import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { lights } from "three/tsl";
import { LightWriter, MaterialLights } from "../src/hybrid-lights.ts";
import { historyControl, LightRegions, regionStart, regionFloats, regionCapacity } from "../src/hybrid-relight.ts";
import { TemporalFilter } from "../src/hybrid-temporal.ts";

test("bounded lighting records both old and new volumes and handles stable traversal", () => {
  const regions = new LightRegions();
  const p = new Float32Array(regionStart+regionFloats);
  const group = new T.Group();
  const red = new T.PointLight(0xff0000,10,5);
  const green = new T.SpotLight(0x00ff00,10,7);
  green.position.set(1,2,3);
  group.add(red);
  const run = (lights:T.Light[]) => { assert.equal(regions.update(p,lights),false); return p[regionStart]; };
  assert.equal(run([red,green]),2);
  assert.equal(run([green,red]),0);
  red.intensity = 0;
  assert.equal(run([green,red]),1);
  assert.deepEqual([...p.slice(regionStart+4,regionStart+8)],[0,0,0,5]);
  red.intensity = 50;
  assert.equal(run([green,red]),1);
  group.position.z = 18;
  assert.equal(run([red,green]),2);
  assert.deepEqual([...p.slice(regionStart+4,regionStart+12)],[0,0,0,5,0,0,18,5]);
  group.position.z += 0.2;
  assert.equal(run([red,green]),1);
  assert.ok(p[regionStart+7]<-5);
  green.target.position.y += 5;
  assert.equal(run([red,green]),1);
  assert.equal(run([]),2);
  assert.equal(run([]),0);
});

test("a finite lamp does not discard distant history, unbounded changes and overflow still cut", () => {
  const filter = new TemporalFilter(24);
  const p = new Float32Array(regionStart+regionFloats);
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const lights = [new T.PointLight(0xffffff,0,6)];
  const tick = (emission=false) => filter.prepare(p,scene,camera,null,[],lights,emission);
  assert.equal(tick(),1);
  assert.equal(tick(),2);
  lights[0].intensity=30;
  assert.equal(tick(true),3);
  assert.equal(p[regionStart],1);
  assert.equal(p[regionStart+1],1);
  assert.equal(tick(),4);
  assert.equal(p[regionStart],0);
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
  const lists = new MaterialLights();
  const view = new T.PerspectiveCamera();
  const p = new Float32Array(regionStart + regionFloats);
  const lamp = new T.PointLight(0xffffff, 10, 5);
  const privateLight = new T.AmbientLight();
  const a = lights([privateLight]), b = lights([]);
  const panel = new T.MeshStandardNodeMaterial();
  function tick(node?: T.LightsNode, sceneLight = true) {
    lists.begin();
    if (node) { lists.add(a); lists.add(b); }
    lists.bind(panel, node);
    if (sceneLight) lists.scene.push(lamp);
    lists.finishScene([], p, view);
    const bytes = lists.rows.bytes ? lists.rows.upload(device) : 0;
    return [lists.materialChanged, bytes > 0];
  }
  assert.deepEqual(tick(a), [true, true]);
  assert.deepEqual(tick(a), [false, false]);
  lamp.position.x = 2;
  assert.deepEqual(tick(a), [false, true]);
  privateLight.intensity = 2;
  assert.deepEqual(tick(a), [true, true]);
  assert.deepEqual(tick(b), [true, false]);
  assert.deepEqual(tick(b, false), [false, false]);
  assert.deepEqual(tick(undefined, false), [true, false]);
  assert.deepEqual(tick(undefined, false), [false, false]);
});

test("shadow routing only rejects replaced channels, lighting cuts keep geometric motion", () => {
  const filter = new TemporalFilter(12);
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const sun = new T.DirectionalLight();
  const spot = new T.SpotLight(0xffccaa, 10);
  const bulb = new T.PointLight(0x99bbff, 3, 5);
  const other = new T.PointLight(0xffffff, 2, 9);
  const all = [sun, spot, bulb, other];
  const writer = new LightWriter();
  filter.lighting.writer = writer;
  const p = new Float32Array(regionStart + regionFloats);
  function frame(...selected: typeof all) {
    selected.forEach((light,i) => {
      p[28+i] = writer.write(light,p,16+4*i,40+4*i,72+4*i,84+4*i);
    });
    return [filter.prepare(p,scene,camera,null,selected,all), ...p.slice(historyControl, historyControl + 4)];
  }
  assert.deepEqual(frame(sun,spot,bulb), [1,0,0,0,0]);
  assert.deepEqual(frame(sun,spot,bulb), [2,1,1,1,1]);
  assert.deepEqual(frame(sun,other,bulb), [3,1,0,1,1]);
  assert.deepEqual(frame(spot,other), [4,0,0.5,0,1]);
  // A lamp that just took over a channel must not weigh its first noisy
  // frame like the long history of the receiver it falls on.
  assert.deepEqual(frame(spot,other,bulb), [5,0.5,Math.fround(2/3),0,1]);
  // A previously unselected source can change on the same frame it enters.
  sun.intensity = 8;
  assert.deepEqual(frame(sun,other,bulb), [1,0,0,0,1]);
  assert.deepEqual(frame(sun,other,bulb), [2,1,1,1,1]);
  camera.position.x = 10;
  sun.intensity = 0;
  assert.deepEqual(frame(sun,other,bulb), [1,0,0,0,0]);
});

test("a provider receiving motion guides keeps local light changes scoped", () => {
  for (const joint of [false, true]) {
    const filter = new TemporalFilter(12, joint);
    filter.joint = joint;
    assert.equal(filter.usesLightingHistory, false);
    const scene = new T.Scene();
    const camera = new T.PerspectiveCamera();
    const lamp = new T.SpotLight(0xffffff, 0, 5);
    const p = new Float32Array(regionStart + regionFloats);
    const tick = (emission = false) => filter.prepare(p, scene, camera, null, [], [lamp], emission);
    assert.equal(tick(), 1);
    assert.equal(p[historyControl+3], 0);
    lamp.intensity = 2;
    assert.equal(tick(), 2);
    assert.equal(p[regionStart], 1);
    assert.equal(p[regionStart+7], 5);
    lamp.position.x += 0.02;
    assert.equal(tick(), 3);
    assert.ok(p[regionStart+7] < -5);
    assert.equal(tick(true), 4);
    assert.equal(p[regionStart], 0);
    assert.equal(p[regionStart+1], 1);
    lamp.distance = 0;
    assert.equal(tick(), 1);
    assert.equal(p[historyControl+3], 1);
    camera.position.z += 10;
    assert.equal(tick(), 1);
    assert.equal(p[historyControl+3], 0);
    filter.dispose();
  }
});
