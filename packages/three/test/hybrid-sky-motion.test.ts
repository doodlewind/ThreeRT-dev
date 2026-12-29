import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { vec4 } from "three/tsl";
import { skyTurns } from "../src/hybrid/passes/history/sky-motion.ts";
import { TemporalFilter } from "../src/hybrid/passes/history/temporal.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import { signalsOf } from "./view-program.ts";

function view() {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(60, 1, 0.1, 1000);
  camera.coordinateSystem = T.WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  return { scene, camera };
}

test("everything behind the scene turns with the view, but not a picture that is fixed to the screen", () => {
  const { scene, camera } = view(), sky = new T.Texture();
  sky.mapping = T.EquirectangularReflectionMapping;
  for (const background of [null, new T.Color(), new T.CubeTexture(), sky]) {
    scene.background = background;
    assert.equal(skyTurns(scene, camera), true);
  }
  scene.background = new T.Texture();
  assert.equal(skyTurns(scene, camera), false);
  scene.backgroundNode = vec4(1);
  assert.equal(skyTurns(scene, camera), true);
  assert.equal(skyTurns(scene, new T.OrthographicCamera()), false);
  assert.equal(skyTurns(scene, new T.ArrayCamera()), false);
});

test("the sky moves while the view turns or zooms, whatever else changes", () => {
  const { scene, camera } = view(), filter = new TemporalFilter({} as GPUDevice, 12), params = ViewParams.create();
  const image = scene.background = new T.CubeTexture();
  function draw(turn = 0.02) {
    filter.motion.begin();
    camera.rotation.y += turn;
    camera.updateMatrixWorld();
    filter.prepare(params, scene, camera, null, signalsOf(), []);
    return params.skyMoves;
  }
  assert.equal(draw(), 0);
  assert.equal(draw(), 1);
  camera.position.set(1, 0.5, 0);
  assert.equal(draw(0), 0);
  camera.fov = 58;
  camera.updateProjectionMatrix();
  assert.equal(draw(0), 1);
  assert.equal(draw(0), 0);
  // A sky that is painted anew, and particles, glass and node materials in front of it.
  image.needsUpdate = true;
  scene.add(new T.Points(), new T.Sprite(), new T.Mesh(new T.BoxGeometry(), new T.MeshPhysicalNodeMaterial({ transmission: 1 })));
  assert.equal(draw(), 1);
  assert.equal(draw(Math.PI / 2), 0);
  assert.equal(params.hasPreviousView, 0);
  assert.equal(draw(), 1);
  filter.reset();
  assert.equal(draw(), 0);
  filter.dispose();
});
