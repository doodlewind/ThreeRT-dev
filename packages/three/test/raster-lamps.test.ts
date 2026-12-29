import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three/webgpu";
import { compileHybridView } from "../src/hybrid.ts";
import { RasterLamps } from "../src/hybrid/passes/camera/lamps.ts";

function hall(lamps: number, shadows = false) {
  const scene = new THREE.Scene();
  for (let i = 0; i < lamps; i++) {
    const l = new THREE.PointLight(0xffffff, 1, 5);
    l.castShadow = shadows;
    scene.add(l);
  }
  return scene;
}
const make = (maps = false) => {
  const renderer = { lighting: new THREE.Lighting(), shadowMap: { enabled: maps } };
  return { renderer, own: renderer.lighting, lamps: new RasterLamps(renderer as unknown as THREE.WebGPURenderer) };
};

test("without ray tracing many lamps go into clusters, and few are written out", () => {
  const { renderer, own, lamps } = make();
  const used = (scene: THREE.Scene) => lamps.draw(scene, () => renderer.lighting);
  assert.equal(used(hall(16)), own);
  const crowd = hall(17), clusters = used(crowd);
  assert.notEqual(clusters, own);
  assert.equal(used(crowd), clusters);
  assert.equal(renderer.lighting, own, "only while the scene is drawn");
  assert.throws(() => lamps.draw(crowd, () => { throw Error("draw"); }));
  assert.equal(renderer.lighting, own);
});

test("a scene that gets more lamps later goes into clusters, too", () => {
  const { renderer, own, lamps } = make(), scene = hall(2);
  assert.equal(lamps.draw(scene, () => renderer.lighting), own);
  own.getNode(scene).setLights(hall(40).children as THREE.Light[]); // As the renderer does with each draw.
  assert.notEqual(lamps.draw(scene, () => renderer.lighting), own);
});

test("lighting that the page has chosen stays", () => {
  const { renderer, lamps } = make();
  class Mine extends THREE.Lighting {}
  const mine = renderer.lighting = new Mine();
  assert.equal(lamps.draw(hall(200), () => renderer.lighting), mine);
});

test("a lamp's shadow keeps it out of the clusters only where there are shadow maps", () => {
  for (const maps of [false, true]) {
    const { renderer, lamps } = make(maps), scene = hall(20, true), lights = scene.children as THREE.PointLight[];
    // What the renderer's node library gives each lamp.
    for (const l of lights) (l as unknown as { _lightNode: unknown })._lightNode = THREE.PointLightNode;
    const node = lamps.draw(scene, () => renderer.lighting.getNode(scene).setLights(lights)) as unknown as { clusteredLights: unknown[] };
    assert.equal(node.clusteredLights.length, maps ? 0 : 20);
    assert(lights.every(l => l.castShadow));
  }
});

test("a lamp that is off is in no cluster, and comes back with its light", () => {
  const { renderer, lamps } = make(), scene = hall(30), lights = scene.children as THREE.PointLight[];
  for (const l of lights) (l as unknown as { _lightNode: unknown })._lightNode = THREE.PointLightNode;
  const node = lamps.draw(scene, () => renderer.lighting.getNode(scene).setLights(lights)) as unknown as {
    clusteredLights: THREE.Light[]; _updateLightsTexture(camera: THREE.Camera): void;
  };
  const camera = new THREE.PerspectiveCamera(), seen: number[] = [];
  const base = Object.getPrototypeOf(Object.getPrototypeOf(node)) as { _updateLightsTexture(camera: THREE.Camera): void };
  const own = base._updateLightsTexture;
  base._updateLightsTexture = function (this: typeof node) { seen.push(this.clusteredLights.length); };
  try {
    node._updateLightsTexture(camera);
    lights.slice(0, 12).forEach(l => { l.intensity = 0; });
    node._updateLightsTexture(camera);
    lights.forEach(l => { l.intensity = 1; });
    node._updateLightsTexture(camera);
  } finally { base._updateLightsTexture = own; }
  assert.deepEqual(seen, [30, 18, 30]);
  assert.equal(node.clusteredLights.length, 30, "the programs are made for all of them");
});

test("what is compiled ahead has the lighting its frames will have", async () => {
  const { renderer, own } = make(), scene = hall(30), camera = new THREE.PerspectiveCamera();
  const used = async (traced: boolean, target: THREE.RenderTarget | null = null) => {
    let lighting: unknown;
    const view = { compile: () => traced ? Promise.resolve() : undefined };
    Object.assign(renderer, { getRenderTarget: () => target });
    await compileHybridView(renderer as unknown as THREE.WebGPURenderer, [scene, camera],
      async () => { lighting = renderer.lighting; }, () => view);
    assert.equal(renderer.lighting, own);
    return lighting;
  };
  assert.notEqual(await used(false), own);
  assert.equal(await used(true), own, "rays read the lamps themselves");
  assert.equal(await used(false, new THREE.RenderTarget(8, 8)), own, "not the main view");
});
