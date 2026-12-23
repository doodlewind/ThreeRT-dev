// three.js r188 parity of the animation port, differentially (three-compat-animation-harness.test.ts): one action at a
// time. Every loop mode, finishing with and without clamping, the endings of smooth tracks, pausing and disabling,
// time scales of either sign, scheduled starts, reset / stop / halt, and the effective weight and time scale.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bool, clip, col, differential, num, quat, record, rt, same, str, summary, three, turns, vec, type Tracer } from "./three-compat-animation-harness.test.ts";

/** Two seconds on every kind of target of the world. */
function walk(t: Tracer, smooth = false): any {
  const mode = smooth ? t.N.InterpolateSmooth : undefined;
  return clip(t, "walk", [
    vec(t, "hips.position", [0, 0.5, 1, 2], [0, 1, 0, 0.5, 1.25, 0, 1, 1, 0.3, 2, 1, 0], mode),
    quat(t, "hips.quaternion", [0, 1, 2], turns([0, 1, 0], [0, 1.2, 2.9])),
    quat(t, "spine.quaternion", [0, 0.7, 2], turns([1, 0.2, 0], [0.1, -0.8, 0.4])),
    vec(t, "head.scale", [0, 0.8, 2], [1, 1, 1, 0.7, 1.4, 1, 2, 0.5, 1], mode),
    num(t, "head.rotation[x]", [0, 1.1, 2], [0, 0.6, -0.3], mode),
    num(t, "body.material.opacity", [0, 1, 2], [1, 0.25, 0.75], mode),
    col(t, "body.material.color", [0, 0.9, 2], [1, 0, 0, 0.2, 0.9, 0.1, 0, 0, 1], mode),
    num(t, "body.material.emissiveIntensity", [0, 2], [0, 4]),
    num(t, "lamp.intensity", [0, 0.4, 2], [1, 8, 2], mode),
    col(t, "lamp.color", [0, 2], [1, 1, 1, 0.3, 0.2, 0.1]),
    bool(t, "prop.visible", [0, 0.9, 1.3], [true, false, true]),
    num(t, "face.morphTargetInfluences[smile]", [0, 1, 2], [0, 1, 0.2], mode),
    str(t, "sign.text", [0, 1, 1.5], ["walk", "walking", "walked"]),
    num(t, "meter.level", [0, 0.5, 1.5, 2], [0, 1, 1, 0.25]),
  ]);
}

/** A mixer on the world's root with one action of `walk`, named "a". */
function one(t: Tracer, smooth = false): { w: ReturnType<Tracer["world"]>; mixer: any; a: any } {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const a = t.action("a", mixer.clipAction(walk(t, smooth)));
  t.snap("made");
  return { w, mixer, a };
}

// Irregular frame times: zero, a frame, long frames, ones that land on keys and on the clip's end.
const FRAMES = [0, 0.1, 0.25, 0.016, 0.3, 0, 0.334, 0.5, 0.033, 0.467, 0.2, 0.9, 0.0001, 1.1, 0.4, 0.75, 0.05];

test("the harness tells a difference of one bit, of a zero's sign, and of a type", () => {
  assert.equal(same([1, [2, { a: NaN }]], [1, [2, { a: NaN }]]), 3);
  assert.throws(() => same([0.1 + 0.2], [0.3]), /value\[0\]: this package has 0.30000000000000004, three.js 0.3/);
  assert.throws(() => same({ a: -0 }, { a: 0 }), /value.a: this package has -0, three.js 0/);
  assert.throws(() => same([1], [1, 2]), /length/);
  assert.throws(() => same({ a: 1 }, { b: 1 }), /keys/);
  assert.throws(() => same("1", 1), /this package has "1", three.js 1/);
  assert.throws(() => same(new Float64Array(2), new Float32Array(2)), /the array's type/);
  // and a record on the two libraries holds what it says: three.js's own state against this package's
  const scenario = (t: Tracer) => {
    const { mixer, a } = one(t);
    a.play();
    t.step(mixer, 0.5);
  };
  const theirs = record(three, scenario) as any[], ours = record(rt, scenario) as any[];
  assert.deepEqual(theirs.at(-1).targets.hips.position, [0.5, 1.25, 0]);
  assert.deepEqual(ours.at(-1).targets.hips.position, [0.5, 1.25, 0]);
  assert.equal(theirs.at(-1).mixers.mixer.bindings.length, 14);
  assert.equal(ours.at(-1).actions.a.time, 0.5);
});

differential("LoopRepeat without end: frames of every length, several loops in one frame", (t) => {
  const { mixer, a } = one(t);
  a.play();
  t.snap("play");
  t.run(mixer, FRAMES);
  t.run(mixer, [4.5, 0.3, 6, 2, 0, 1.999, 0.001]);
});

for (const clamp of [false, true]) {
  differential(`LoopRepeat, 3 repetitions, clampWhenFinished = ${clamp}: the last round, the end, and frames after it`, (t) => {
    const { mixer, a } = one(t);
    a.setLoop(t.N.LoopRepeat, 3);
    a.clampWhenFinished = clamp;
    a.play();
    t.run(mixer, FRAMES);
    t.run(mixer, [0.7, 0.7, 0.7, 0.7, 0.7, 0.1, 0, 0.2]);
    a.reset();
    t.snap("reset");
    t.run(mixer, [0.3, 1.9, 4.1, 0.2]);
  });

  differential(`LoopOnce, clampWhenFinished = ${clamp}: forwards, then again backwards from the end`, (t) => {
    const { mixer, a } = one(t);
    a.setLoop(t.N.LoopOnce, 1);
    a.clampWhenFinished = clamp;
    a.play();
    t.run(mixer, FRAMES.slice(0, 9));
    t.run(mixer, [0.6, 0.6, 0.1, 0]);
    a.reset();
    a.time = a.getClip().duration;
    a.timeScale = -1;
    t.snap("reset at the end, timeScale -1");
    t.run(mixer, [0.4, 0.9, 0.5, 0.5, 0.2]);
    // LoopOnce played backwards from time 0 finishes at once
    a.reset();
    t.run(mixer, [0.1, 0.1]);
  });

  for (const repetitions of [1, 2, 3, Infinity]) {
    differential(`LoopPingPong, ${repetitions} repetitions, clampWhenFinished = ${clamp}`, (t) => {
      const { mixer, a } = one(t);
      a.setLoop(t.N.LoopPingPong, repetitions);
      a.clampWhenFinished = clamp;
      a.play();
      t.run(mixer, FRAMES);
      t.run(mixer, [1.3, 0, 2.2, 0.9, 5, 0.3, 0.3]);
    });
  }
}

differential("LoopRepeat and LoopPingPong with 0 repetitions end at the first wrap", (t) => {
  const { mixer, a } = one(t, true);
  a.setLoop(t.N.LoopRepeat, 0).play();
  t.run(mixer, [0.5, 1.2, 0.5, 0.5]);
  a.stop().setLoop(t.N.LoopPingPong, 0).play();
  t.snap("ping pong");
  t.run(mixer, [0.5, 1.2, 0.5, 0.5]);
});

differential("a negative time scale: the first pass through zero counts as a repetition", (t) => {
  const { mixer, a } = one(t);
  a.timeScale = -1;
  a.play();
  t.run(mixer, FRAMES);
  a.setLoop(t.N.LoopRepeat, 2);
  t.snap("2 repetitions");
  t.run(mixer, [0.9, 0.9, 0.9, 0.9, 0.9, 0.9]);
  a.reset().setLoop(t.N.LoopPingPong, 3);
  t.run(mixer, [0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9]);
});

differential("the time scale changed while playing: faster, zero, backwards, the mixer's own", (t) => {
  const { mixer, a } = one(t);
  a.play();
  t.run(mixer, [0.3, 0.3]);
  a.timeScale = 2.5;
  t.run(mixer, [0.3, 0.3, 0.3]);
  a.timeScale = 0;
  t.run(mixer, [0.3, 0.3]);
  a.timeScale = -0.75;
  t.run(mixer, [0.3, 0.3, 1.7, 0.3]);
  a.timeScale = 1;
  mixer.timeScale = -2;
  t.run(mixer, [0.3, 0.3, 0.9]);
  mixer.timeScale = 0;
  t.run(mixer, [0.3, 0.3]);
  mixer.timeScale = 0.5;
  t.run(mixer, [0.3, -0.3, -0.7, 0.3]);
});

differential("paused, and enabled = false, while playing", (t) => {
  const { mixer, a } = one(t);
  a.play();
  t.run(mixer, [0.3, 0.3]);
  a.paused = true;
  t.run(mixer, [0.3, 0.3]);
  a.paused = false;
  t.run(mixer, [0.3]);
  a.enabled = false;
  t.run(mixer, [0.3, 0.3]);
  a.enabled = true;
  t.run(mixer, [0.3, 0.3]);
  a.paused = true;
  a.enabled = false;
  t.run(mixer, [0.3]);
  a.reset();
  t.run(mixer, [0.3, 0.3]);
});

differential("setDuration and setEffectiveTimeScale", (t) => {
  const { mixer, a } = one(t);
  a.setDuration(0.5).play();
  t.run(mixer, [0.1, 0.1, 0.1, 0.3, 0.07]);
  a.setDuration(8);
  t.run(mixer, [0.5, 0.5, 0.5]);
  a.setEffectiveTimeScale(-3);
  t.snap("setEffectiveTimeScale(-3)");
  t.run(mixer, [0.2, 0.2, 0.2]);
  a.paused = true;
  a.setEffectiveTimeScale(2);
  t.snap("paused, setEffectiveTimeScale(2)");
  t.run(mixer, [0.2]);
  a.paused = false;
  t.run(mixer, [0.2, 0.2]);
  a.setDuration(0);
  t.run(mixer, [0.2, 0.2]);
});

differential("setEffectiveWeight: part of the original shows through below 1; above 1; zero; disabled", (t) => {
  const { mixer, a } = one(t);
  a.play().setEffectiveWeight(0.3);
  t.snap("0.3");
  t.run(mixer, [0.2, 0.2, 0.7]);
  a.setEffectiveWeight(1.7);
  t.run(mixer, [0.2, 0.2]);
  a.setEffectiveWeight(0);
  t.run(mixer, [0.2, 0.2]);
  a.setEffectiveWeight(1);
  t.run(mixer, [0.2]);
  a.enabled = false;
  a.setEffectiveWeight(0.6);
  t.snap("disabled, 0.6");
  t.run(mixer, [0.2]);
  a.enabled = true;
  a.weight = 0.45;
  t.run(mixer, [0.2, 0.2]);
});

differential("startAt: a start in the mixer's future, reached, overshot, and with time running backwards", (t) => {
  const { mixer, a } = one(t);
  a.startAt(0.75).play();
  t.snap("startAt(0.75)");
  t.run(mixer, [0.25, 0.25, 0, 0.25, 0.25, 0.25]);
  a.stop().startAt(mixer.time + 0.3).play();
  t.run(mixer, [0.1, 0.5, 0.1]);
  // scheduled, then the mixer runs backwards past the start
  a.stop().startAt(mixer.time - 0.4).play();
  mixer.timeScale = -1;
  t.run(mixer, [0.1, 0.1, 0.3, 0.3]);
  mixer.timeScale = 1;
  a.stop().startAt(mixer.time + 1).play();
  t.run(mixer, [0.5]);
  a.startAt(mixer.time);
  t.run(mixer, [0, 0.2, 0.2]);
  a.stop().startAt(mixer.time + 0.2).play();
  a.timeScale = 0;
  t.run(mixer, [0.5, 0.1]);
});

differential("reset, stop and play again: the original state comes back on stop", (t) => {
  const { w, mixer, a } = one(t);
  a.play();
  t.run(mixer, [0.4, 0.4]);
  a.reset();
  t.snap("reset");
  t.run(mixer, [0.4]);
  a.stop();
  t.snap("stop");
  t.run(mixer, [0.4]);
  // what the scene holds when the action starts again is the new original
  w.hips.position.set(7, 8, 9);
  w.body.material.opacity = 0.33;
  w.sign.text = "changed";
  a.play();
  a.setEffectiveWeight(0.5);
  t.run(mixer, [0.4, 0.4]);
  a.stop();
  t.snap("stop");
  a.play().play();
  t.run(mixer, [0.1]);
  a.stop().stop();
  t.snap("stopped twice");
});

differential("halt: the time scale runs down to zero, then the action is paused", (t) => {
  const { mixer, a } = one(t);
  a.play();
  t.run(mixer, [0.3]);
  a.halt(0.6);
  t.snap("halt(0.6)");
  t.run(mixer, [0.2, 0.2, 0.2, 0.2, 0.2]);
  a.paused = false;
  t.run(mixer, [0.2, 0.2]);
  a.timeScale = 2;
  a.halt(0);
  t.run(mixer, [0.2, 0.2]);
});

for (const [atStart, atEnd] of [[true, true], [true, false], [false, true], [false, false]]) {
  for (const loop of ["LoopOnce", "LoopRepeat", "LoopPingPong"]) {
    differential(`smooth tracks, ${loop}, zeroSlopeAtStart = ${atStart}, zeroSlopeAtEnd = ${atEnd}: the endings of every round`, (t) => {
      const { mixer, a } = one(t, true);
      a.zeroSlopeAtStart = atStart;
      a.zeroSlopeAtEnd = atEnd;
      a.setLoop(t.N[loop], 3).play();
      t.run(mixer, FRAMES);
      t.run(mixer, [0.21, 0.21, 0.21, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6]);
      a.reset();
      a.timeScale = -1;
      t.run(mixer, [0.3, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6]);
    });
  }
}

differential("a clip of single keys (no duration): the action's time is what three.js makes of it", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const still = clip(t, "still", [vec(t, "hips.position", [0], [3, 2, 1]), quat(t, "spine.quaternion", [0], turns([0, 0, 1], [1])), num(t, "lamp.intensity", [0], [5]), str(t, "sign.text", [0], ["still"])]);
  t.note("duration", still.duration);
  const a = t.action("a", mixer.clipAction(still));
  a.play();
  t.run(mixer, [0, 0.1, 0.1]);
  a.stop();
  a.setLoop(t.N.LoopOnce, 1).play();
  t.run(mixer, [0, 0.1, 0.1]);
});

differential("single keys beside longer tracks, and a key that is not at time 0", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const c = clip(t, "mixed", [vec(t, "hips.position", [0.5], [3, 2, 1]), num(t, "lamp.intensity", [0.25, 1.5], [5, 1]), bool(t, "prop.visible", [1], [false]), vec(t, "head.scale", [0, 1], [1, 1, 1, 2, 2, 2], t.N.InterpolateSmooth)]);
  const a = t.action("a", mixer.clipAction(c));
  a.play();
  t.run(mixer, [0, 0.1, 0.2, 0.3, 0.5, 0.5, 0.2, 1.4]);
});

differential("an action's accessors and its mixer's", (t) => {
  const { w, mixer, a } = one(t);
  t.note("getMixer", a.getMixer() === mixer);
  t.note("getClip", a.getClip().name);
  t.note("getRoot", a.getRoot() === w.root);
  t.note("mixer.getRoot", mixer.getRoot() === w.root);
  t.note("chains", [a.play() === a, a.stop() === a, a.reset() === a, a.startAt(1) === a, a.setLoop(t.N.LoopOnce, 1) === a, a.setEffectiveWeight(1) === a, a.fadeIn(1) === a, a.fadeOut(1) === a, a.stopFading() === a, a.setEffectiveTimeScale(1) === a, a.setDuration(1) === a, a.syncWith(a) === a, a.halt(1) === a, a.warp(1, 2, 1) === a, a.stopWarping() === a, a.crossFadeFrom(a, 1) === a, a.crossFadeTo(a, 1) === a]);
  t.note("mixer chains", [mixer.update(0) === mixer, mixer.setTime(0) === mixer, mixer.stopAllAction() === mixer]);
  // (An action's fields here beyond three.js's: whether a root samples its clip, and what the last update made of it.)
  t.note("own keys of an action", Object.keys(a).filter((k) => !["_host", "_tracks", "_clipTime", "_layerWeight"].includes(k)));
  t.note("own keys of a mixer", Object.keys(mixer));
  t.snap();
}, { still: true });

summary();
