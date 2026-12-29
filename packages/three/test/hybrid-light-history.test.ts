import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { LightWriter, type DirectLight } from "../src/hybrid/tables/lights/lights.ts";
import { EmissionHistory, writeEnvironmentTint } from "../src/hybrid/tables/lights/light-history.ts";
import { TemporalFilter } from "../src/hybrid/passes/history/temporal.ts";
import { Light } from "../src/hybrid/shared/light.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import { signalsOf } from "./view-program.ts";

function view(tracedSky = false) {
  const filter = new TemporalFilter({} as GPUDevice, 12);
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const params = ViewParams.create();
  params.exposure = 1;
  const writer = new LightWriter();
  filter.lighting.writer = writer;
  let sequence = 0;
  function frame(selected: DirectLight[] = [], lights?: T.Light[]) {
    selected.forEach((light, i) => {
      writer.write(light, params.lights[i]);
    });
    params.environment = scene.environment ? 1 : 0;
    writeEnvironmentTint(params, scene, tracedSky);
    const age = filter.prepare(params, scene, camera, null, signalsOf(), selected, lights);
    assert.equal(params.hasHistory, Number(age > 1));
    assert.equal(params.frame, sequence);
    assert.equal(params.phase, [0, 3, 1, 2][sequence % 4]);
    sequence++;
    return age;
  }
  // How long the shadows, the light of the probes and the reflections have added up. All go on but that of the probes.
  function jumps(lights: T.Light[] = []) {
    const shown = lights.filter(light => light instanceof T.DirectionalLight), age = frame(shown, lights);
    if (age > 1) {
      assert.equal(filter.lighting.jumped, params.diffuseAge === 1);
      assert.ok(params.reflectionAge > 1);
      if (shown.length) assert.ok(params.shadowHistory[0] > 0);
    }
    return filter.lighting.jumped;
  }
  return { frame, jumps, params, scene, writer };
}

test("individual light sizes use path units and restore the pass default", () => {
  const writer = new LightWriter(), plain = Light.create();
  // Without a size of their own: a bulb of 2.5 cm, and the sun as wide as it is in the sky.
  writer.write(new T.PointLight(), plain);
  assert.equal(plain.radius, Math.fround(0.025));
  writer.write(new T.DirectionalLight(), plain);
  assert.ok(Math.abs(plain.radius - Math.tan(T.MathUtils.degToRad(0.5357 / 2))) < 1e-9);
  writer.lampRadius = writer.sunRadius = 0.13;
  const row = Light.create();
  const disk = (light: DirectLight) => { writer.write(light, row); return row.radius; };
  const sun = new T.DirectionalLight();
  sun.userData.radius = 10;
  assert.equal(disk(sun), Math.fround(0.13));
  sun.userData.angularDiameter = 0.5357;
  assert.ok(Math.abs(disk(sun) - Math.tan(T.MathUtils.degToRad(0.5357/2))) < 1e-9);
  for (const invalid of [-1, 180, NaN, Infinity, "0"]) {
    sun.userData.angularDiameter = invalid;
    assert.equal(disk(sun), Math.fround(0.13));
  }
  for (const lamp of [new T.PointLight(), new T.SpotLight()]) {
    lamp.userData.angularDiameter = 8;
    for (const size of [0.02, 0, 2]) {
      lamp.userData.radius = size;
      assert.equal(disk(lamp), Math.fround(size));
    }
    lamp.userData.radius = -1;
    assert.equal(disk(lamp), Math.fround(0.13));
    delete lamp.userData.radius;
    assert.equal(disk(lamp), Math.fround(0.13));
  }
});

test("only a jump of the sun or of the sky renews the light of the probes", () => {
  const { jumps, scene } = view();
  const sun = new T.DirectionalLight(0xffffff, 3), moon = new T.DirectionalLight(0x8899ff, 0.1);
  const dome = new T.HemisphereLight(0x8899ff, 0x443322, 1), ambient = new T.AmbientLight(0xffffff, 0.5);
  const lights = [moon, dome, sun, ambient];
  const after = (edit: () => void) => {
    edit();
    const jumped = jumps(lights);
    assert.equal(jumps(lights), false);
    return jumped;
  };
  jumps(lights);
  // Neither the pose nor the colour counts, nor which light comes first.
  assert.equal(after(() => sun.position.set(1, 0, 0)), false);
  assert.equal(after(() => sun.color.set(0xff9955)), false);
  assert.equal(after(() => dome.position.set(1, 0, 0)), false);
  assert.equal(after(() => sun.intensity = 0.8), false);
  assert.equal(after(() => sun.intensity = 0), true);
  assert.equal(after(() => sun.intensity = 3), true);
  // The dimmer of the suns does not count.
  assert.equal(after(() => moon.intensity = 0), false);
  // All parts of the sky count together.
  assert.equal(after(() => ambient.intensity = 0), false);
  assert.equal(after(() => dome.intensity = 0.2), true);
  assert.equal(after(() => scene.environment = new T.Texture()), true);
  assert.equal(after(() => scene.environment = new T.Texture()), false);
  assert.equal(after(() => scene.environmentRotation.y = Math.PI), false);
  assert.equal(after(() => scene.environmentIntensity = 0.3), false);
  assert.equal(after(() => scene.environmentIntensity = 0.01), true);
  // One light can stand in for another.
  assert.equal(after(() => { lights.splice(lights.indexOf(sun), 1, sun.clone()); }), false);
});

test("what nobody can see at this exposure is no jump", () => {
  for (const exposure of [1, 0.001]) {
    const { jumps, params } = view();
    params.exposure = exposure;
    const sun = new T.DirectionalLight(0xffffff, 0.009 / exposure);
    jumps([sun]);
    sun.intensity = 0;
    assert.equal(jumps([sun]), false);
    sun.intensity = 0.05 / exposure;
    assert.equal(jumps([sun]), true);
  }
});

test("smooth solar motion, fades and environment rotations preserve temporal convergence", () => {
  const { frame, params, scene } = view();
  scene.environment = new T.Texture();
  const light = new T.DirectionalLight();
  const lamp = new T.SpotLight();
  for (let i = 0; i <= 200; i++) {
    const t = i / 200;
    light.intensity = 1 - t;
    light.position.set(Math.sin(t), Math.cos(t), 0);
    lamp.intensity = 380 * t * t;
    scene.environmentIntensity = 1 - 0.97 * t;
    scene.environmentRotation.y = t;
    assert.equal(frame([light, lamp]), Math.min(12, i + 1));
    assert.equal(params.diffuseAge > 1, i > 0);
  }
});

test("sky tint stays neutral for invalid or additive inputs", () => {
  const scene = new T.Scene();
  const params = ViewParams.create();
  const channels = () => [...params.environmentTint];
  scene.userData.threeRTEnvironmentTint = new T.Color(0,0.5,2);
  writeEnvironmentTint(params, scene, true);
  assert.deepEqual(channels(), [0,0.5,2]);
  writeEnvironmentTint(params, scene, false);
  assert.deepEqual(channels(), [1,1,1]);
  for (const bad of [undefined, null, 0xff4400, new T.Color(-1,0,0), new T.Color(1,NaN,0),
    new T.Color(1,0,Infinity), new T.Color(0,1,1e39)]) {
    scene.userData.threeRTEnvironmentTint = bad;
    writeEnvironmentTint(params, scene, true);
    assert.deepEqual(channels(), [1,1,1]);
  }
});

test("the tint of a traced sky counts with its intensity", () => {
  const { scene, jumps } = view(true);
  scene.environment = new T.CubeTexture();
  const tint = scene.userData.threeRTEnvironmentTint = new T.Color(1,1,1);
  jumps();
  assert.equal(jumps(), false);
  tint.setRGB(0.2,0.1,0.1);
  assert.equal(jumps(), true);
  scene.environmentIntensity = 0.5;
  tint.multiplyScalar(2);
  assert.equal(jumps(), false);
  delete scene.userData.threeRTEnvironmentTint;
  assert.equal(jumps(), false);
  scene.environmentIntensity = 0;
  assert.equal(jumps(), true);
  scene.userData.threeRTEnvironmentTint = tint;
  assert.equal(jumps(), false);
});

test("off-camera emission follows shared materials, not draw order or mesh count", () => {
  const history = new EmissionHistory();
  const red = new T.MeshStandardMaterial({ emissive: 0xff0000 });
  const blue = new T.MeshPhysicalMaterial({ emissive: 0x0000ff });
  function frame(...materials: T.MeshStandardMaterial[]) {
    history.begin();
    for (const m of materials) history.record(m);
    return history.finish();
  }
  assert.equal(frame(), false);
  assert.equal(frame(red, blue, red), true);
  assert.equal(frame(blue, red), false);
  red.emissive.set(0x0000ff);
  blue.emissive.set(0xff0000);
  assert.equal(frame(red, blue), true); // the total RGB did not change
  assert.equal(frame(blue, red), false);
  blue.emissiveMap = new T.Texture();
  assert.equal(frame(blue, red), true);
  blue.emissiveMap.needsUpdate = true; // a streaming texture can upload every frame
  assert.equal(frame(blue, red), false);
  blue.emissiveMap = new T.Texture();
  assert.equal(frame(blue, red), true);
  assert.equal(frame(blue), true);
  assert.equal(frame(blue), false);
  blue.emissiveIntensity = 0;
  assert.equal(frame(blue), true);
  assert.equal(frame(), false);
});

test("windows can fade from zero and back without interrupting accumulation", () => {
  const history = new EmissionHistory();
  const m = new T.MeshStandardMaterial({ emissive: 0xffcc77 });
  for (let i = 0; i <= 400; i++) {
    m.emissiveIntensity = 1.15 * (1 - Math.abs(i / 200 - 1));
    history.begin();
    history.record(m);
    assert.equal(history.finish(), false, "frame " + i);
  }
});

test("a basic material can be the sole indirect emitter, even with default bounce depth", () => {
  const history = new EmissionHistory();
  const panel = new T.MeshBasicMaterial({ color: 0xff7020 });
  function frame(visible = true) {
    history.begin();
    if (visible) history.recordSource(panel.id, panel.color, 1, panel.map);
    return history.finish();
  }
  assert.equal(frame(), true);
  assert.equal(frame(), false);
  panel.map = new T.Texture();
  assert.equal(frame(), true);
  assert.equal(frame(), false);
  panel.color.set(0x2060ff);
  assert.equal(frame(), true);
  assert.equal(frame(false), true);
  assert.equal(frame(false), false);
  assert.equal(frame(), true);
});
