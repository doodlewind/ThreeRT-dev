import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three/webgpu";
import { share, ViewCone } from "../src/virtual/view.ts";

const camera = (turn = 0) => { const c = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 1000); c.rotation.y = turn; c.updateMatrixWorld(); return c; };
const ball = (angle: number, d: number) => new THREE.Vector3(-Math.sin(angle) * d, 0, -Math.cos(angle) * d);

test("what is in the picture counts in full, what is behind the camera does not", () => {
  const v = new ViewCone(); v.update(camera(), 0); v.update(camera(), 1 / 60);
  assert.equal(v.beside(ball(0, 500), 10), 0);
  assert.equal(v.beside(ball(0.7, 500), 10), 0); // the edge of the picture is at 0.69
  assert.equal(v.beside(ball(Math.PI, 500), 10), 1);
  assert.ok(v.beside(ball(1.2, 500), 10) > 0 && v.beside(ball(1.2, 500), 10) < 1);
});

test("what stands round the eye or reaches into the picture is never beside it", () => {
  const v = new ViewCone(); v.update(camera(), 0); v.update(camera(), 1 / 60);
  assert.equal(v.beside(ball(Math.PI, 25), 1), 0);
  assert.equal(v.beside(ball(Math.PI, 500), 490), 0);
  assert.equal(v.beside(ball(1.2, 500), 400), 0);
});

test("a turn is followed ahead, a cut is not", () => {
  const v = new ViewCone(); v.update(camera(), 0); v.update(camera(), 1 / 60);
  const before = v.beside(ball(1.1, 500), 10);
  v.update(camera(0.03), 1 / 60);
  assert.ok(v.beside(ball(1.1, 500), 10) < before);
  const w = new ViewCone(); w.update(camera(), 0); w.update(camera(2), 1 / 60);
  assert.equal(w.beside(ball(2 + Math.PI, 500), 10), 1);
});

test("the picture is softer only once the rest is as coarse as it may be", () => {
  assert.deepEqual(share(1, 6), { beside: 1, picture: 1 });
  assert.deepEqual(share(4, 6), { beside: 4, picture: 1 });
  assert.deepEqual(share(12, 6), { beside: 6, picture: 2 });
  assert.deepEqual(share(3, 1), { beside: 1, picture: 3 });
});
