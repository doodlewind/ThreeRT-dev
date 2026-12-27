import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three/webgpu";
import { share, shortage, ViewCone } from "../src/virtual/view.ts";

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

test("a picture that had to be soft is sharp again soon after there is room, and does not swing near the mark", () => {
  const frames = (short: number, full: number) => { let n = 0; for (; short > 1 && n < 1000; n++) short = shortage(short, full); return n; };
  // After a leap from a crowded place to an empty one: a third of a second at 60 frames, where it took more than two.
  assert.ok(frames(4, 0.1) < 20, `${frames(4, 0.1)} frames`);
  // With hardly any room it goes back as slowly as ever.
  assert.ok(shortage(2, 0.749) > 1.97);
  assert.equal(shortage(2, 0.8), 2);
  assert.equal(shortage(1, 0.2), 1);
  assert.ok(shortage(1, 0.95) > 1 && shortage(1, 9) <= 1.15);
  // What is wanted falls as it gets shorter: the two settle between the marks.
  let short = 1; const wanted = 2.6, seen: number[] = [];
  for (let i = 0; i < 400; i++) { short = shortage(short, wanted / short); if (i > 200) seen.push(wanted / short); }
  assert.ok(Math.max(...seen) < 0.87 && Math.min(...seen) > 0.74, `${Math.min(...seen)} to ${Math.max(...seen)}`);
});
