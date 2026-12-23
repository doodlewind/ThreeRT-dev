// three.js r188 parity of the animation port, differentially (three-compat-animation-harness.test.ts): several actions
// on the same properties. Fades and cross fades, warps, synchronising, weights that sum below and above one, the
// order of activation, additive clips over normal ones, and sub clips.
import { bool, clip, col, differential, num, quat, str, summary, turns, vec, type Tracer } from "./three-compat-animation-harness.test.ts";

/** Three clips on overlapping properties, of different lengths: 2 s, 1.2 s and 0.8 s. */
function clips(t: Tracer): { walk: any; run: any; wave: any } {
  const walk = clip(t, "walk", [
    vec(t, "hips.position", [0, 0.5, 1, 2], [0, 1, 0, 0.5, 1.25, 0, 1, 1, 0.3, 2, 1, 0]),
    quat(t, "hips.quaternion", [0, 1, 2], turns([0, 1, 0], [0, 1.2, 2.9])),
    quat(t, "spine.quaternion", [0, 0.7, 2], turns([1, 0.2, 0], [0.1, -0.8, 0.4])),
    vec(t, "head.scale", [0, 0.8, 2], [1, 1, 1, 0.7, 1.4, 1, 2, 0.5, 1]),
    num(t, "body.material.opacity", [0, 1, 2], [1, 0.25, 0.75]),
    col(t, "body.material.color", [0, 0.9, 2], [1, 0, 0, 0.2, 0.9, 0.1, 0, 0, 1]),
    num(t, "lamp.intensity", [0, 0.4, 2], [1, 8, 2]),
    bool(t, "prop.visible", [0, 0.9, 1.3], [true, false, true]),
    str(t, "sign.text", [0, 1], ["walk", "walking"]),
    num(t, "face.morphTargetInfluences[smile]", [0, 1, 2], [0, 1, 0.2]),
    num(t, "meter.level", [0, 0.5, 1.5, 2], [0, 1, 1, 0.25]),
  ]);
  const run = clip(t, "run", [
    vec(t, "hips.position", [0, 0.3, 0.6, 1.2], [0, 1.5, 0, 1, 1.75, 0.5, 2, 1.5, -0.5, 4, 1.5, 0]),
    quat(t, "hips.quaternion", [0, 0.6, 1.2], turns([0.3, 1, 0], [0, -1.9, 0.6])),
    quat(t, "spine.quaternion", [0, 1.2], turns([0, 0, 1], [3.0, -3.0])),
    num(t, "body.material.opacity", [0, 1.2], [0.5, 0.1]),
    col(t, "body.material.color", [0, 1.2], [0, 1, 0, 1, 1, 0]),
    bool(t, "prop.visible", [0, 0.6], [false, true]),
    str(t, "sign.text", [0, 0.6], ["run", "running"]),
    num(t, "face.morphTargetInfluences[frown]", [0, 1.2], [1, 0]),
    num(t, "meter.level", [0, 1.2], [2, 3]),
  ]);
  const wave = clip(t, "wave", [
    quat(t, "spine.quaternion", [0, 0.4, 0.8], turns([0, 1, 1], [0, 0.9, 0])),
    quat(t, "hips.quaternion", [0, 0.8], turns([1, 0, 0], [0.5, -0.5])),
    vec(t, "head.scale", [0, 0.8], [3, 3, 3, 1, 1, 1]),
    num(t, "lamp.intensity", [0, 0.8], [0, 10]),
    num(t, "body.material.opacity", [0, 0.8], [0, 1]),
    bool(t, "prop.visible", [0, 0.4], [true, false]),
  ]);
  return { walk, run, wave };
}

interface Stage {
  w: ReturnType<Tracer["world"]>;
  mixer: any;
  walk: any;
  run: any;
  wave: any;
}

function stage(t: Tracer): Stage {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const c = clips(t);
  const walk = t.action("walk", mixer.clipAction(c.walk));
  const run = t.action("run", mixer.clipAction(c.run));
  const wave = t.action("wave", mixer.clipAction(c.wave));
  return { w, mixer, walk, run, wave };
}

const DT = [0.1, 0.25, 0.016, 0.3, 0, 0.334, 0.05, 0.2, 0.4, 0.033, 0.15, 0.6, 0.1, 0.1, 0.25, 0.3];

differential("fadeIn: the weight comes up from the original state, and the fade ends", (t) => {
  const { mixer, walk } = stage(t);
  walk.play().fadeIn(0.7);
  t.snap("fadeIn(0.7)");
  t.run(mixer, DT);
  walk.fadeIn(0);
  t.run(mixer, [0, 0.1, 0.1]);
});

differential("fadeOut: the weight goes down to the original state, and the action is disabled", (t) => {
  const { mixer, walk } = stage(t);
  walk.play();
  t.run(mixer, [0.2]);
  walk.fadeOut(0.7);
  t.run(mixer, DT);
  walk.enabled = true;
  t.run(mixer, [0.1, 0.1]);
});

for (const warp of [false, true]) {
  differential(`crossFadeTo, warp = ${warp}: one action gives way to another of a different length`, (t) => {
    const { mixer, walk, run } = stage(t);
    walk.play();
    t.run(mixer, [0.3, 0.3]);
    run.play();
    t.note("returns the action faded in", walk.crossFadeTo(run, 0.9, warp) === run);
    t.snap("crossFadeTo");
    t.run(mixer, DT);
    // and back, before the first has gone
    run.crossFadeTo(walk.reset(), 0.5, warp);
    t.run(mixer, DT);
  });

  differential(`crossFadeFrom, warp = ${warp}: started while another cross fade runs`, (t) => {
    const { mixer, walk, run, wave } = stage(t);
    walk.play();
    run.play();
    wave.play();
    run.setEffectiveWeight(0);
    wave.setEffectiveWeight(0);
    t.run(mixer, [0.2]);
    run.enabled = true;
    run.crossFadeFrom(walk, 1, warp);
    t.run(mixer, [0.3, 0.3]);
    wave.crossFadeFrom(run, 0.6, warp);
    t.run(mixer, DT);
    walk.enabled = true;
    walk.crossFadeFrom(wave, 0.2, warp);
    t.run(mixer, DT.slice(0, 8));
  });
}

differential("warp: the time scale is led from one value to another, forwards and backwards", (t) => {
  const { mixer, walk } = stage(t);
  walk.play();
  t.run(mixer, [0.2]);
  walk.warp(1, 3, 0.8);
  t.snap("warp(1, 3, 0.8)");
  t.run(mixer, DT.slice(0, 9));
  walk.warp(3, -2, 0.5);
  t.run(mixer, DT.slice(0, 9));
  walk.timeScale = 0.5;
  walk.warp(0.25, 0.25, 0.3);
  t.run(mixer, [0.2, 0.2, 0.2]);
  // a warp of a time scale of zero divides by it
  walk.timeScale = 0;
  walk.warp(1, 2, 0.5);
  t.run(mixer, [0.2, 0.2, 0.4, 0.1]);
});

differential("stopFading and stopWarping part way, and a fade taken over by another", (t) => {
  const { mixer, walk, run } = stage(t);
  walk.play().fadeIn(1);
  run.play().fadeOut(1);
  walk.warp(1, 4, 1);
  run.warp(2, 0.5, 1);
  t.run(mixer, [0.2, 0.2]);
  walk.stopFading();
  run.stopWarping();
  t.snap("stopFading / stopWarping");
  t.run(mixer, [0.2, 0.2]);
  run.fadeIn(0.5);
  walk.fadeOut(0.3).fadeIn(0.6);
  walk.stopWarping().stopWarping();
  t.run(mixer, DT.slice(0, 10));
  // the control interpolants go back to the mixer and are lent again
  walk.fadeIn(1).warp(1, 2, 1);
  run.fadeOut(1).halt(1);
  t.snap("lent again");
  walk.stopFading();
  run.stopFading();
  walk.stopWarping();
  t.run(mixer, [0.5, 0.6, 0.1]);
});

differential("syncWith: the time and time scale of another action", (t) => {
  const { mixer, walk, run } = stage(t);
  walk.play();
  walk.timeScale = 1.5;
  t.run(mixer, [0.2, 0.31]);
  run.play().warp(1, 2, 1).syncWith(walk);
  t.snap("syncWith");
  t.run(mixer, DT.slice(0, 8));
  walk.syncWith(walk).syncWith(run);
  t.run(mixer, [0.1]);
});

differential("weights that sum below one let the original through; above one they are shared out", (t) => {
  const { mixer, walk, run, wave } = stage(t);
  walk.play().setEffectiveWeight(0.3);
  run.play().setEffectiveWeight(0.4);
  t.run(mixer, DT.slice(0, 8));
  wave.play().setEffectiveWeight(0.2);
  t.run(mixer, DT.slice(0, 8));
  walk.setEffectiveWeight(0.8);
  run.setEffectiveWeight(0.9);
  wave.setEffectiveWeight(0.7);
  t.run(mixer, DT.slice(0, 8));
  run.setEffectiveWeight(0);
  walk.setEffectiveWeight(0.0001);
  wave.setEffectiveWeight(1e-12);
  t.run(mixer, [0.1, 0.1]);
  walk.setEffectiveWeight(-0.5);
  wave.setEffectiveWeight(1);
  t.run(mixer, [0.1, 0.1]);
  mixer.stopAllAction();
  t.snap("stopAllAction");
});

for (const order of [["walk", "run", "wave"], ["wave", "run", "walk"], ["run", "walk", "wave"]]) {
  differential(`the order of activation is the order of accumulation: ${order.join(", ")}`, (t) => {
    const s = stage(t) as any;
    for (const name of order) s[name].play().setEffectiveWeight(0.5);
    t.run(s.mixer, DT);
    // stopping the first and playing it again moves it to the end
    s[order[0]].stop().play().setEffectiveWeight(0.5);
    t.run(s.mixer, DT.slice(0, 6));
    s[order[1]].stop();
    t.run(s.mixer, DT.slice(0, 4));
    s[order[1]].play();
    s[order[2]].paused = true;
    t.run(s.mixer, DT.slice(0, 4));
  });
}

differential("many overlapping fades, on a mixer whose time also runs backwards", (t) => {
  const { mixer, walk, run, wave } = stage(t);
  walk.play().fadeIn(0.4);
  run.play().startAt(0.2).fadeIn(0.8);
  t.run(mixer, [0.1, 0.1, 0.1, 0.1]);
  wave.play().fadeIn(0.3);
  walk.fadeOut(0.5);
  t.run(mixer, [0.1, 0.1, 0.1]);
  mixer.timeScale = -1;
  t.run(mixer, [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1]);
  mixer.timeScale = 1.5;
  run.fadeOut(0.4);
  wave.fadeOut(0.2).fadeIn(0.4);
  t.run(mixer, DT.slice(0, 10));
});

/** Additive clips, made each way `makeClipAdditive` can make them. */
function additives(t: Tracer): { lean: any; nod: any; shrug: any } {
  const U = t.N.AnimationUtils;
  // relative to its own first frame
  const lean = U.makeClipAdditive(clip(t, "lean", [
    quat(t, "spine.quaternion", [0, 0.5, 1], turns([0, 0, 1], [0.3, 0.9, 0.3])),
    vec(t, "hips.position", [0, 1], [0.5, 1, 0, 0.5, 1.5, 1]),
    num(t, "body.material.opacity", [0, 1], [0.5, 0.75]),
    col(t, "body.material.color", [0, 1], [0.1, 0.1, 0.1, 0.3, 0.2, 0.1]),
    bool(t, "prop.visible", [0, 0.5], [false, true]),
    str(t, "sign.text", [0, 0.5], ["lean", "leaning"]),
  ]));
  // relative to frame 12 at 24 frames a second of itself: between keys (interpolated), a quaternion not of unit length
  const nod = U.makeClipAdditive(clip(t, "nod", [
    quat(t, "spine.quaternion", [0, 0.4, 0.9], [0, 0, 0, 2, 0.6, 0, 0, 1.6, 0, 0.3, 0, 0.9]),
    quat(t, "hips.quaternion", [0, 0.9], turns([1, 1, 0], [0.2, 1.1])),
    vec(t, "head.scale", [0, 0.9], [1, 1, 1, 1.5, 0.5, 2], t.N.InterpolateSmooth),
    num(t, "lamp.intensity", [0, 0.3, 0.9], [2, 5, 3], t.N.InterpolateDiscrete),
  ]), 12, undefined, 24);
  // relative to the last frame of another clip (a frame past its end; tracks the reference has not are left alone)
  const reference = clip(t, "reference", [
    quat(t, "spine.quaternion", [0, 1], turns([0, 1, 0], [0.2, 0.7])),
    vec(t, "hips.position", [0, 1], [1, 1, 1, 2, 3, 4]),
    num(t, "meter.level", [0, 1], [1, 2]),
    vec(t, "body.material.opacity", [0, 1], [9, 9]),
  ]);
  const shrug = U.makeClipAdditive(clip(t, "shrug", [
    quat(t, "spine.quaternion", [0, 0.6], turns([0, 1, 0], [0.2, -0.6])),
    vec(t, "hips.position", [0, 0.6], [2, 3, 4, 2, 3.5, 4]),
    num(t, "body.material.opacity", [0, 0.6], [0.1, 0.2]),
    num(t, "lamp.intensity", [0, 0.6], [1, 2]),
  ]), 45, reference, 0);
  return { lean, nod, shrug };
}

differential("makeClipAdditive: the clips it makes, each way", (t) => {
  const made = additives(t);
  for (const c of Object.values(made)) {
    t.note(c.name, { blendMode: c.blendMode, duration: c.duration, tracks: c.tracks.map((k: any) => [k.name, k.ValueTypeName, k.times.constructor.name, [...k.times], k.values.constructor.name, [...k.values]]) });
  }
}, { still: true });

differential("additive actions over normal ones, at changing weights", (t) => {
  const { mixer, walk, run } = stage(t);
  const { lean, nod, shrug } = additives(t);
  const a = t.action("lean", mixer.clipAction(lean)), b = t.action("nod", mixer.clipAction(nod)), c = t.action("shrug", mixer.clipAction(shrug));
  walk.play();
  a.play();
  t.run(mixer, DT.slice(0, 8));
  b.play().setEffectiveWeight(0.6);
  run.play().setEffectiveWeight(0.5);
  t.run(mixer, DT.slice(0, 8));
  c.play().fadeIn(0.5);
  a.fadeOut(0.5);
  t.run(mixer, DT);
  b.setEffectiveWeight(2.5);
  walk.stop();
  t.run(mixer, DT.slice(0, 6));
  run.stop();
  t.snap("only additive actions are left");
  t.run(mixer, DT.slice(0, 6));
  mixer.stopAllAction();
  t.snap("stopAllAction");
});

differential("additive actions alone, on the original state, in either order", (t) => {
  const { mixer } = stage(t);
  const { lean, nod, shrug } = additives(t);
  const a = t.action("lean", mixer.clipAction(lean)), b = t.action("nod", mixer.clipAction(nod)), c = t.action("shrug", mixer.clipAction(shrug));
  c.play();
  b.play();
  a.play();
  t.run(mixer, DT.slice(0, 10));
  a.stop();
  b.stop();
  c.stop();
  t.snap("stopped");
  a.play().setEffectiveWeight(0.25);
  b.play().setEffectiveWeight(1.5);
  c.play().setEffectiveWeight(-1);
  t.run(mixer, DT.slice(0, 10));
});

differential("the blend mode given to clipAction: a normal clip played additively, and both ways at once", (t) => {
  const { w, mixer, walk, run } = stage(t);
  const added = t.action("run, additive", mixer.clipAction(run.getClip(), undefined, t.N.AdditiveAnimationBlendMode));
  t.note("another action than the normal one", added !== run);
  t.note("the same again for the same mode", mixer.clipAction(run.getClip(), w.root, t.N.AdditiveAnimationBlendMode) === added);
  t.note("existingAction answers the later one", [mixer.existingAction(run.getClip()) === added, mixer.existingAction(run.getClip()) === run]);
  walk.play();
  added.play().setEffectiveWeight(0.5);
  t.run(mixer, DT.slice(0, 8));
  run.play().setEffectiveWeight(0.5);
  t.run(mixer, DT.slice(0, 8));
  const again = mixer.clipAction(run.getClip());
  t.note("asked for normally again", [again === run, again === added]);
  t.action("run, asked again", again).play();
  t.run(mixer, DT.slice(0, 4));
  // a clip made additive, played normally
  const { lean } = additives(t);
  const normal = t.action("lean, normal", mixer.clipAction(lean, null, t.N.NormalAnimationBlendMode));
  normal.play();
  t.run(mixer, DT.slice(0, 6));
});

differential("subclip: frames cut out of a clip, shifted to start at zero, and played", (t) => {
  const { mixer, walk } = stage(t);
  const U = t.N.AnimationUtils;
  const cuts = [U.subclip(walk.getClip(), "middle", 12, 40), U.subclip(walk.getClip(), "start", 0, 15, 24), U.subclip(walk.getClip(), "tail", 30, 1000), U.subclip(walk.getClip(), "nothing", 500, 600)];
  for (const c of cuts) {
    t.note(c.name, { duration: c.duration, blendMode: c.blendMode, own: c !== walk.getClip(), tracks: c.tracks.map((k: any) => [k.constructor.name, k.name, k.times.constructor.name, [...k.times], k.values.constructor.name, [...k.values], k.getInterpolation()]) });
  }
  t.note("the source is not changed", walk.getClip().tracks.map((k: any) => [...k.times]));
  const middle = t.action("middle", mixer.clipAction(cuts[0]));
  middle.play();
  t.run(mixer, DT.slice(0, 8));
  const tail = t.action("tail", mixer.clipAction(cuts[2]));
  tail.play().crossFadeFrom(middle, 0.4, true);
  t.run(mixer, DT.slice(0, 10));
});

summary();
