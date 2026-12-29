import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { lights } from "three/tsl";
import { LightLists } from "../src/hybrid/tables/lights/light-lists.ts";
import { LightWriter } from "../src/hybrid/tables/lights/lights.ts";
import { TemporalFilter } from "../src/hybrid/passes/history/temporal.ts";
import type { SignalPlan } from "../src/hybrid/shared/signals.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import { signalsOf } from "./view-program.ts";

test("a light that changes takes no history from the others", () => {
  const filter = new TemporalFilter({} as GPUDevice, 3);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(), p = ViewParams.create();
  const sun = new T.DirectionalLight(), spot = new T.SpotLight(0xffccaa, 10), bulb = new T.PointLight(0x99bbff, 3, 5);
  const panel = new T.RectAreaLight(0xffffff, 5, 2, 1), post = new T.Group().add(bulb);
  const shown = [sun, spot, bulb], all: T.Light[] = [...shown, panel];
  // How many frames of light there are, whether the filter looks for a change, and the history of the three shadows.
  const frame = () => [filter.prepare(p, scene, camera, null, signalsOf(), shown, all), p.lightChanged, ...p.shadowHistory.subarray(0, 3)];
  const after = (edit: () => void) => {
    edit();
    const row = frame();
    assert.deepEqual([p.diffuseAge, p.reflectionAge, p.regionCount], [4, 4, 0]);
    for (let i = 0; i < 3; i++) frame();
    assert.deepEqual(frame(), [3, 0, 1, 1, 1]);
    return row;
  };
  assert.deepEqual(frame(), [1, 1, 0, 0, 0]);
  assert.deepEqual(frame(), [2, 0, 1, 1, 1]);
  // How bright a lamp is does not matter for its shadow, with or without an end.
  for (const lamp of [spot, bulb]) {
    assert.deepEqual(after(() => lamp.intensity = 90), [3, 1, 1, 1, 1]);
    assert.deepEqual(after(() => lamp.intensity = 0), [3, 1, 1, 1, 1]);
    assert.deepEqual(after(() => lamp.color.set(0xff0000)), [3, 0, 1, 1, 1]);
    lamp.intensity = 5;
    for (let i = 0; i < 4; i++) frame();
  }
  // Where it is, where it points and what it reaches do.
  assert.deepEqual(after(() => bulb.position.x = 0.001), [3, 1, 1, 1, 0]);
  assert.deepEqual(after(() => post.position.z = 18), [3, 1, 1, 1, 0]);
  assert.deepEqual(after(() => bulb.distance = 0), [3, 1, 1, 1, 0]);
  assert.deepEqual(after(() => bulb.userData.radius = 0.3), [3, 1, 1, 1, 0]);
  assert.deepEqual(after(() => spot.target.position.x = 5), [3, 1, 1, 0, 1]);
  assert.deepEqual(after(() => spot.angle = 0.4), [3, 1, 1, 0, 1]);
  assert.deepEqual(after(() => spot.penumbra = 0.4), [3, 1, 1, 1, 1]);
  // The sun turns all day long.
  assert.deepEqual(after(() => sun.position.set(3, 4, 0)), [3, 0, 1, 1, 1]);
  for (const edit of [() => panel.position.set(0, 9, 0), () => panel.rotation.x = 1, () => panel.width = 6, () => panel.intensity = 0,
    () => all.push(new T.PointLight(0xff8333, 8)), () => all.pop()]) assert.deepEqual(after(edit), [3, 1, 1, 1, 1]);
});

test("a lamp that keeps moving gathers its shadow anew, and goes on when it stands", () => {
  const filter = new TemporalFilter({} as GPUDevice, 12);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(), p = ViewParams.create(), lamps = [new T.PointLight(), new T.PointLight()];
  const frame = () => { filter.prepare(p, scene, camera, null, signalsOf(), lamps); return [...p.shadowHistory.subarray(0, 2)]; };
  frame();
  for (let i = 0; i < 5; i++) {
    lamps[0].position.x += 0.01;
    assert.deepEqual(frame(), [0, 1]);
  }
  assert.deepEqual(frame(), [0.5, 1]);
  assert.deepEqual(frame(), [Math.fround(2 / 3), 1]);
});

test("the shadow of a lamp that only a material has starts over when it moves", () => {
  const filter = new TemporalFilter({} as GPUDevice, 12);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(), p = ViewParams.create(), shared = new T.PointLight(), own = new T.PointLight();
  const frame = () => { filter.prepare(p, scene, camera, null, signalsOf(), [shared, own], [shared]); return [...p.shadowHistory.subarray(0, 2)]; };
  for (let i = 0; i < 4; i++) frame();
  own.position.x = 1;
  assert.deepEqual(frame(), [1, 0]);
  assert.deepEqual(frame(), [1, 0.5]);
  shared.position.x = 1;
  assert.deepEqual(frame(), [0, Math.fround(2 / 3)]);
});

test("the lights of materials are told apart from those of the scene in the same buffer", t => {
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

test("a new lamp takes only the history of its own place, a camera cut takes them all", () => {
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
    return [filter.prepare(p,scene,camera,null,signalsOf(),selected,all), ...p.shadowHistory.subarray(0, 3), p.hasPreviousView];
  }
  assert.deepEqual(frame(sun,spot,bulb), [1,0,0,0,0]);
  assert.deepEqual(frame(sun,spot,bulb), [2,1,1,1,1]);
  assert.deepEqual(frame(sun,other,bulb), [3,1,0,1,1]);
  assert.deepEqual(frame(spot,other), [4,0,0.5,0,1]);
  // A lamp that just took a place must not weigh its first noisy
  // frame like the long history of the receiver it falls on.
  assert.deepEqual(frame(spot,other,bulb), [5,0.5,Math.fround(2/3),0,1]);
  assert.deepEqual(frame(sun,other,bulb), [6,0,0.75,0.5,1]);
  camera.position.x = 10;
  assert.deepEqual(frame(sun,other,bulb), [1,0,0,0,0]);
});

test("the shadow of every light has a history of its own", () => {
  const filter = new TemporalFilter({} as GPUDevice, 3);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera();
  const lamps = [1,2,3,4,5,6].map(() => new T.PointLight()), other = new T.PointLight();
  const p = ViewParams.create(), writer = filter.lighting.writer = new LightWriter();
  const frame = (lights: T.PointLight[], lightSlots = 7) => {
    for (const [i, light] of lights.entries()) writer.write(light, p.lights[i]);
    filter.prepare(p, scene, camera, null, signalsOf({ occlusion: true, lightSlots }, false), lights, [...lamps, other]);
    return [p.occlusionHistory, ...p.shadowHistory.subarray(0, 7)];
  };
  assert.deepEqual(frame(lamps), [0, 0,0,0,0,0,0,0]);
  assert.deepEqual(frame(lamps), [1, 1,1,1,1,1,1,0]);
  assert.deepEqual(frame(lamps.with(4, other)), [1, 1,1,1,1,0,1,0]);
  assert.deepEqual(frame(lamps.with(4, other)), [1, 1,1,1,1,0.5,1,0]);
  // One that leaves takes nothing along.
  assert.deepEqual(frame(lamps.slice(0, 4)), [1, 1,1,1,1,0,0,0]);
  assert.deepEqual(frame(lamps), [1, 1,1,1,1,0,0,0]);
  // Another number of slots is a new mask, which has nothing of the last frame.
  assert.deepEqual(frame(lamps, 3), [0, 0,0,0,0,0,0,0]);
});

test("a signal that is made in another way starts over alone", () => {
  const filter = new TemporalFilter({} as GPUDevice, 3);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(), sun = new T.DirectionalLight();
  const p = ViewParams.create();
  const frame = (signals: SignalPlan) => {
    const frames = filter.prepare(p, scene, camera, null, signals, [sun]);
    return [frames, p.shadowHistory[0], p.occlusionHistory, p.diffuseAge, p.reflectionAge];
  };
  const occlusion = true, sparse = { occlusion: false, interleavedAO: true }, denoiser = "provider";
  const rays = signalsOf({ occlusion }), probes = signalsOf({ occlusion, screenProbes: true });
  assert.deepEqual(frame(rays), [1, 0, 0, 1, 1]);
  // Every surface is as new as its light. Nothing else has to hold the history back.
  assert.deepEqual(frame(rays), [2, 1, 1, 4, 4]);
  assert.deepEqual(frame(probes), [3, 1, 1, 1, 1]);
  assert.deepEqual(frame(probes), [3, 1, 1, 2, 2]);
  assert.deepEqual(frame(signalsOf({ ...sparse, screenProbes: true })), [3, 1, 0, 3, 3]);
  assert.deepEqual(frame(signalsOf(sparse, false)), [3, 1, 0.5, 0, 0]);
  assert.deepEqual(frame(signalsOf(sparse)), [3, 1, Math.fround(2 / 3), 1, 1]);
  // A provider takes the light of the rays away, and nothing of it is left when the provider gives up.
  assert.deepEqual(frame(signalsOf({ occlusion, denoiser })).slice(3), [0, 0]);
  assert.deepEqual([p.accumulates, p.probesAccumulate], [0, 0]);
  assert.deepEqual(frame(rays), [3, 0, 0, 1, 1]);
  assert.deepEqual(frame(rays), [3, 0.5, 0.5, 2, 2]);
  // That of the probes stays here and goes on, whoever denoises the rays.
  assert.deepEqual(frame(probes), [3, Math.fround(2 / 3), Math.fround(2 / 3), 1, 1]);
  assert.deepEqual(frame(signalsOf({ occlusion, screenProbes: true, denoiser })).slice(3), [2, 0]);
  assert.deepEqual([p.accumulates, p.probesAccumulate], [0, 1]);
  assert.deepEqual(frame(probes), [3, 0, 0, 3, 1]);
  assert.deepEqual([p.accumulates, p.probesAccumulate], [1, 1]);
  filter.dispose();
});

test("a provider of the light still gets motion guides", () => {
  for (const denoiser of ["spatial", "provider"] as const) {
    const filter = new TemporalFilter({} as GPUDevice, 12), signals = signalsOf({ denoiser });
    const scene = new T.Scene();
    const camera = new T.PerspectiveCamera();
    const lamp = new T.SpotLight(0xffffff, 0, 5);
    const p = ViewParams.create();
    const tick = (changed = false) => filter.prepare(p, scene, camera, null, signals, [], [lamp], changed);
    assert.equal(tick(), 1);
    assert.equal(p.hasPreviousView, 0);
    assert.equal(tick(), 2);
    assert.equal(p.lightChanged, 0);
    lamp.intensity = 2;
    assert.equal(tick(), 3);
    assert.equal(p.lightChanged, 1);
    assert.equal(tick(true), 4);
    assert.equal(p.lightChanged, 1);
    assert.equal(p.hasPreviousView, 1);
    camera.position.z += 10;
    assert.equal(tick(), 1);
    assert.equal(p.hasPreviousView, 0);
    filter.dispose();
  }
});
