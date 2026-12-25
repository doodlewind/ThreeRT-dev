import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { vec4 } from "three/tsl";
import { directPlan } from "../src/hybrid/view/frame-plan.ts";
import { directionalSky, skyOccluder } from "../src/hybrid/lighting/sky-motion.ts";
import { TemporalFilter } from "../src/hybrid/lighting/temporal.ts";
import { ViewParams } from "../src/hybrid/view/view.ts";

function view() {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(60, 1, 0.1, 1000);
  camera.coordinateSystem = T.WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  return { scene, camera };
}

test("only a projected environment can describe motion in the cleared part of the view", () => {
  const { scene, camera } = view();
  scene.environment = new T.CubeTexture();
  for (const background of [null, new T.Color(), new T.Texture()]) {
    scene.background = background;
    assert.equal(directionalSky(scene, camera), undefined);
  }
  const image = scene.background = new T.Texture();
  image.mapping = T.EquirectangularReflectionMapping;
  assert.equal(directionalSky(scene, camera), image);
  Object.assign(image, { isRenderTargetTexture: true });
  assert.equal(directionalSky(scene, camera), undefined);
  scene.background = new T.CubeTexture();
  scene.backgroundNode = vec4(1);
  assert.equal(directionalSky(scene, camera), undefined);
  scene.backgroundNode = null;
  assert.equal(directionalSky(scene, camera), scene.background);
  assert.equal(directionalSky(scene, new T.OrthographicCamera()), undefined);
  assert.equal(directionalSky(scene, new T.ArrayCamera()), undefined);
  scene.onAfterRender = () => {};
  assert.equal(directionalSky(scene, camera), undefined);
  scene.onAfterRender = T.Object3D.prototype.onAfterRender;
  camera.projectionMatrix.identity();
  assert.equal(directionalSky(scene, camera), undefined);
});

test("non-opaque coverage, particles and draw hooks make the view ambiguous", () => {
  const mesh = new T.Mesh();
  const opaque = new T.MeshStandardMaterial();
  assert.equal(skyOccluder(mesh, opaque), true);
  assert.equal(skyOccluder(new T.Points(), opaque), false);
  assert.equal(skyOccluder(new T.Sprite(), opaque), false);
  for (const material of [
    new T.MeshStandardMaterial({ transparent: true }),
    new T.MeshStandardMaterial({ depthWrite: false }),
    new T.MeshPhysicalMaterial({ transmission: 0.5 }),
    new T.MeshBasicNodeMaterial(),
  ]) assert.equal(skyOccluder(mesh, material), false);
  mesh.onBeforeRender = () => {};
  assert.equal(skyOccluder(mesh, opaque), false);
});

test("a sky vector needs a rotating view and the same covered background in both frames", () => {
  const { scene, camera } = view();
  const image = scene.background = new T.CubeTexture();
  const filter = new TemporalFilter({} as GPUDevice, 12);
  const params = ViewParams.create();
  let plan = directPlan;
  function draw(turn = 0.02, covered = true, bundle = false) {
    filter.motion.begin();
    if (bundle) filter.motion.hasBundle = true;
    camera.rotation.y += turn;
    camera.updateMatrixWorld();
    filter.prepare(params, scene, camera, null, [], [], false, covered ? directionalSky(scene, camera) : undefined, plan);
    return params.skyMoves;
  }
  assert.equal(draw(), 0);
  assert.equal(draw(), 1);
  camera.position.set(1, 0.5, 0);
  plan = { ...directPlan, jitter: [0.25, -0.25] };
  assert.equal(draw(0), 0);
  assert.equal(params.hasPreviousView, 1);
  assert.equal(draw(), 1);
  assert.equal(draw(0.02, false), 0);
  assert.equal(draw(), 0);
  assert.equal(draw(), 1);
  assert.equal(draw(0.02, true, true), 0);
  assert.equal(draw(), 0);
  assert.equal(draw(), 1);
  image.needsUpdate = true;
  assert.equal(draw(), 0);
  assert.equal(draw(), 1);
  scene.backgroundRotation.y += 0.2;
  assert.equal(draw(), 0);
  scene.background = new T.CubeTexture();
  assert.equal(draw(), 0);
  assert.equal(draw(), 1);
  assert.equal(draw(Math.PI / 2), 0);
  assert.equal(params.hasPreviousView, 0);
  assert.equal(draw(), 1);
  filter.reset();
  assert.equal(draw(), 0);
  filter.dispose();
});
