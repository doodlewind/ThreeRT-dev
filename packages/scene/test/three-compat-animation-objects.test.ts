// three.js r188 parity of the animation port on this package's objects exactly as they are (`rtAsIs` of
// three-compat-animation-harness.test.ts: no test-side help). What binds without a Vector3 read whole is held to
// three.js here, strictly. What needs `Vector3.toArray(array, offset)` (a `.position` or `.scale` track's original
// state: what weights below one blend with, and what a stop restores) is held to three.js too, and marked `todo`
// while src/math.ts has no such `toArray`: those tests run, and report what differs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bool, clip, col, differential, num, quat, RT, rtAsIs, summary, THREE, turns, vec, vectorToArrayWrites, type Tracer } from "./three-compat-animation-harness.test.ts";

const GAP = vectorToArrayWrites ? false : "Vector3.toArray(array, offset) does not write into the array (src/math.ts): a PropertyBinding cannot read a Vector3";
const DT = [0, 0.1, 0.25, 0.016, 0.3, 0, 0.334, 0.05, 0.2, 0.4, 0.033, 0.15, 0.6, 0.1];

/** Every kind of property of the real objects, a Vector3 only by its elements. */
function parts(t: Tracer, name: string, k: number): any {
  return clip(t, name, [
    quat(t, "hips.quaternion", [0, 1, 2], turns([0, 1, k], [0, 1.2 + k, 2.9])),
    quat(t, "spine.quaternion", [0, 0.7, 2], turns([1, 0.2, 0], [0.1, -0.8 * (k + 1), 0.4])),
    num(t, "hips.position[x]", [0, 1, 2], [0, 2 + k, -1]),
    num(t, "hips.position[z]", [0, 2], [k, 3], t.N.InterpolateSmooth),
    num(t, "head.scale[y]", [0, 0.5, 2], [1, 2, 0.5 + k]),
    num(t, "head.rotation[x]", [0, 1.1, 2], [0, 0.6, -0.3 * (k + 1)]),
    num(t, "head.rotation[z]", [0, 2], [0.2, -0.2]),
    num(t, "body.material.opacity", [0, 1, 2], [1, 0.25, 0.75]),
    col(t, "body.material.color", [0, 0.9, 2], [1, 0, 0, 0.2, 0.9, 0.1, 0, k, 1]),
    col(t, "body.material.emissive", [0, 2], [0, 0, 0, 1, 0.5, 0.25]),
    num(t, "body.material.emissiveIntensity", [0, 2], [0, 4 + k]),
    num(t, "body.material.roughness", [0, 2], [1, 0]),
    num(t, "lamp.intensity", [0, 0.4, 2], [1, 8, 2]),
    col(t, "lamp.color", [0, 2], [1, 1, 1, 0.3, 0.2, 0.1]),
    bool(t, "prop.visible", [0, 0.9 + 0.2 * k, 1.3], [true, false, true]),
    bool(t, "lamp.visible", [0, 1], [false, true]),
  ], 2 - 0.4 * k);
}

differential("objects as they are: quaternions, vector elements, Euler angles, colours, numbers and booleans, on two roots, faded, weighted, additive, stopped", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const a = t.action("a", mixer.clipAction(parts(t, "a", 0))), b = t.action("b", mixer.clipAction(parts(t, "b", 1)));
  const c = t.action("a on other", mixer.clipAction(a.getClip(), w.other.root));
  const d = t.action("additive", mixer.clipAction(t.N.AnimationUtils.makeClipAdditive(parts(t, "added", 1), 20), w.root));
  a.play();
  t.run(mixer, DT);
  b.play().crossFadeFrom(a, 0.6, true);
  c.play().setEffectiveWeight(0.4);
  t.run(mixer, DT);
  d.play().fadeIn(0.3);
  a.enabled = true;
  a.setEffectiveWeight(0.3);
  b.setEffectiveWeight(0.2);
  t.run(mixer, DT);
  a.setLoop(t.N.LoopPingPong, 2);
  b.setLoop(t.N.LoopOnce, 1).reset();
  b.clampWhenFinished = true;
  t.run(mixer, [0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7]);
  d.stop();
  t.snap("the additive action stopped");
  mixer.uncacheRoot(w.other.root);
  t.snap("uncacheRoot(other)");
  t.run(mixer, [0.1, 0.1]);
  mixer.stopAllAction();
  t.snap("stopAllAction: the originals are back");
}, { on: rtAsIs });

differential("objects as they are: an AnimationObjectGroup of them", (t) => {
  const w = t.world();
  const group = t.label(new t.N.AnimationObjectGroup(w.hips, w.other.hips, w.head), "group");
  const mixer = t.mixer(group);
  const a = t.action("a", mixer.clipAction(clip(t, "shared", [quat(t, ".quaternion", [0, 1, 2], turns([0, 1, 0], [0, 2, -1])), num(t, ".position[y]", [0, 2], [0, 4]), bool(t, ".visible", [0, 1], [true, false]), num(t, ".rotation[x]", [0, 2], [0, 1])])));
  a.play().setEffectiveWeight(0.5);
  t.run(mixer, DT.slice(0, 6));
  group.remove(w.hips);
  group.add(w.other.head);
  t.run(mixer, DT.slice(0, 6));
  group.add(w.hips);
  group.uncache(w.head);
  t.run(mixer, DT.slice(0, 6));
  a.stop();
  t.snap("stop");
}, { on: rtAsIs });

// three.js's Euler takes an array without an offset and gives its order as a fourth element, so a whole `.rotation`
// vector track is no use in three.js either (the angles are read from the wrong part of the buffer, the order becomes
// a number): the port does the same to this package's Euler. Only three.js's Quaternion says so each time; this
// package's `Quaternion.setFromEuler` (src/math.ts) keeps silent about an order it does not know.
differential("objects as they are: a whole `.rotation` track does what it does in three.js", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const a = t.action("a", mixer.clipAction(clip(t, "turn", [vec(t, "head.rotation", [0, 1], [0, 0, 0, 1, 2, 3]), vec(t, ".rotation", [0, 1], [0.5, 0.25, 0, 0, 0, 0.5])])));
  a.play().setEffectiveWeight(0.75);
  t.run(mixer, [0, 0.25, 0.25, 0.4, 0.4]);
  a.stop();
  t.snap("stop");
}, { on: rtAsIs, unheard: /^THREE\.Quaternion: \.setFromEuler\(\) encountered an unknown order/ });

test("what the mixer writes goes through the object's own setters: the scene's change tracking sees the objects it moved", () => {
  const root = new RT.Group(), moved = new RT.Object3D(), turned = new RT.Object3D(), hidden = new RT.Object3D(), still = new RT.Object3D();
  moved.name = "moved";
  turned.name = "turned";
  hidden.name = "hidden";
  still.name = "still";
  root.add(moved, turned, hidden, still);
  const mixer = new RT.AnimationMixer(root);
  const action = mixer.clipAction(new RT.AnimationClip("c", -1, [
    new RT.VectorKeyframeTrack("moved.position", [0, 1], [0, 0, 0, 1, 2, 3]),
    new RT.QuaternionKeyframeTrack("turned.quaternion", [0, 1], [0, 0, 0, 1, 0, 1, 0, 0]),
    new RT.BooleanKeyframeTrack("hidden.visible", [0, 0.5], [true, false]),
    new RT.VectorKeyframeTrack("still.scale", [0, 1], [1, 1, 1, 1, 1, 1]),
  ]));
  action.play();
  mixer.update(0);
  const changes = { objects: new Set<unknown>(), structure: false };
  const stop = RT.trackChanges(changes);
  try {
    mixer.update(0.75);
    assert.deepEqual([...changes.objects].map((o: any) => o.name).sort(), ["hidden", "moved", "turned"], "the objects whose values changed, and not the one whose did not");
    assert.deepEqual(moved.position.toArray(), [0.75, 1.5, 2.25]);
    assert.equal(hidden.visible, false);
    assert.deepEqual(turned.rotation.toArray().slice(0, 3), new THREE.Euler().setFromQuaternion(new THREE.Quaternion().fromArray(turned.quaternion.toArray())).toArray().slice(0, 3), "the rotation follows the quaternion written");
    changes.objects.clear();
    mixer.update(0);
    assert.equal(changes.objects.size, 0, "an update that changes no value writes nothing");
  } finally {
    stop();
  }
});

test("Vector3.toArray(array, offset) writes into the array given, as three.js's does: what PropertyBinding reads a vector with", { todo: GAP }, () => {
  const o = new RT.Object3D();
  o.position.set(1, 2, 3);
  o.scale.set(4, 5, 6);
  for (const [name, ours, theirs] of [["Vector3", new RT.Vector3(1, 2, 3), new THREE.Vector3(1, 2, 3)], ["Object3D.position", o.position, new THREE.Vector3(1, 2, 3)], ["Object3D.scale", o.scale, new THREE.Vector3(4, 5, 6)], ["Vector2", new RT.Vector2(7, 8), new THREE.Vector2(7, 8)]] as const) {
    const a = new Float64Array(6).fill(-1), b = new Float64Array(6).fill(-1);
    const returned = ours.toArray(a, 2);
    theirs.toArray(b, 2);
    assert.deepEqual([...a], [...b], `${name}.toArray(array, 2) fills the array from index 2`);
    assert.equal(returned, a, `${name}.toArray(array, 2) returns the array`);
    assert.deepEqual(ours.toArray(), theirs.toArray(), `${name}.toArray() is a new array`);
  }
});

differential("objects as they are: whole `.position` and `.scale` tracks blend with the original below a weight of one, and a stop restores it", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const a = t.action("a", mixer.clipAction(clip(t, "move", [vec(t, "hips.position", [0, 1, 2], [0, 1, 0, 1, 1.25, 0.5, 2, 1, 0]), vec(t, "head.scale", [0, 2], [1, 1, 1, 2, 0.5, 1]), vec(t, ".position", [0, 2], [0, 0, 0, 0, 5, 0]), quat(t, "spine.quaternion", [0, 2], turns([0, 1, 0], [0, 2]))])));
  a.play();
  t.run(mixer, [0, 0.25, 0.25]);
  a.setEffectiveWeight(0.5);
  t.run(mixer, [0.25, 0.25]);
  a.stop();
  t.snap("stop");
  a.play().fadeIn(0.5);
  t.run(mixer, [0.1, 0.1, 0.1, 0.4]);
  mixer.uncacheRoot(w.root);
  t.snap("uncacheRoot");
}, { on: rtAsIs, todo: GAP });

differential("objects as they are: the first frame of a `.position` track that begins where the object is not", (t) => {
  // (three.js compares the first blended value with the original it saved, and writes when they differ)
  const w = t.world();
  w.hips.position.set(3, 4, 5);
  const mixer = t.mixer(w.root);
  const a = t.action("a", mixer.clipAction(clip(t, "origin", [vec(t, "hips.position", [0, 1], [0, 0, 0, 0, 0, 0]), vec(t, "prop.scale", [0, 1], [2, 2, 2, 2, 2, 2])])));
  a.play();
  t.run(mixer, [0, 0.5]);
}, { on: rtAsIs, todo: GAP });

summary();
