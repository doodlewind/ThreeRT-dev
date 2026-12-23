// What three.js r188 changed in the parts this package ports, against three.js itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE_NS from "three";
import * as RT_NS from "../src/index.ts";

const both = (run: (N: any) => unknown) => assert.deepEqual(run(RT_NS), run(THREE_NS));
/** What `run` reported to the console, without the objects that come after the sentence. */
function said(run: () => void): string[] {
  const lines: string[] = [], { warn, error } = console;
  console.warn = console.error = (...a: unknown[]) => { lines.push(String(a[0]).replace(/^THREE\./, "")); };
  try { run(); } finally { console.warn = warn; console.error = error; }
  return lines;
}

test("setTime counts from the start, whatever was played before", () => both((N) => {
  const o = new N.Object3D();
  o.level = 0;
  const mixer = new N.AnimationMixer(o);
  const action = mixer.clipAction(new N.AnimationClip("c", 1, [new N.NumberKeyframeTrack(".level", [0, 1], [0, 1])]));
  action.setLoop(N.LoopRepeat, 3).play();
  const seen: unknown[] = [];
  for (const t of [2.5, 1.25, 2.75, 3.5, 0.5]) {
    action.paused = false; action.enabled = true;
    mixer.setTime(t);
    seen.push([t, action.time, action._loopCount, action.enabled, o.level]);
  }
  return seen;
}));

test("a rotation taken out of a spline clip turns its tangents too", () => both((N) => {
  const turn = (a: number) => [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
  const spline = [turn(0.1), turn(0.5), turn(0.2), turn(0.3), turn(1), turn(0.4)].flat();
  const track = new N.QuaternionKeyframeTrack(".quaternion", [0, 1], spline);
  track.createInterpolant = () => { throw new Error("not evaluated"); };
  track.createInterpolant.isInterpolantFactoryMethodGLTFCubicSpline = true;
  N.AnimationUtils.makeClipAdditive(new N.AnimationClip("c", 1, [track]));
  return [...track.values];
}));

test("a track that names what is not there, or the prototype chain, is refused", () => both((N) => {
  const o = new N.Object3D();
  o.list = [1, 2];
  const lines = said(() => {
    for (const path of [".list[1]", ".list[5]", ".constructor", ".userData[__proto__]"]) new N.PropertyBinding(o, path).setValue([7], 0);
  });
  return [lines, o.list, Object.hasOwn(Object.prototype, "7")];
}));

test("an empty sphere holds and touches nothing", () => both((N) => {
  const empty = new N.Sphere(), unit = new N.Sphere(new N.Vector3(), 1), box = new N.Box3(new N.Vector3(-1, -1, -1), new N.Vector3(1, 1, 1));
  return [empty.containsPoint(new N.Vector3()), empty.intersectsSphere(unit), unit.intersectsSphere(empty), box.intersectsSphere(empty), box.intersectsSphere(unit)];
}));

test("powers of two are found exactly", () => both((N) => {
  const seen: number[] = [];
  for (let i = 0; i <= 30; i++) for (const v of [2 ** i, 2 ** i + 1]) seen.push(N.MathUtils.ceilPowerOfTwo(v), N.MathUtils.floorPowerOfTwo(v));
  return seen;
}));
