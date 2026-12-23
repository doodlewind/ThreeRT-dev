// three.js r188 parity of the animation port, differentially (three-compat-animation-harness.test.ts): the mixer and
// what it binds. Several roots, clips by name, the caches and uncaching, stopAllAction and setTime, what a stop
// restores, a property changed by other code between updates, bindings of every path kind and the ones that fail,
// and AnimationObjectGroup with objects coming and going.
import { bool, clip, col, differential, num, quat, str, summary, turns, vec, type Tracer } from "./three-compat-animation-harness.test.ts";

function walk(t: Tracer): any {
  return clip(t, "walk", [
    vec(t, "hips.position", [0, 0.5, 1, 2], [0, 1, 0, 0.5, 1.25, 0, 1, 1, 0.3, 2, 1, 0]),
    quat(t, "spine.quaternion", [0, 0.7, 2], turns([1, 0.2, 0], [0.1, -0.8, 0.4])),
    vec(t, "head.scale", [0, 0.8, 2], [1, 1, 1, 0.7, 1.4, 1, 2, 0.5, 1]),
    num(t, "body.material.opacity", [0, 1, 2], [1, 0.25, 0.75]),
    col(t, "body.material.emissive", [0, 2], [0, 0, 0, 1, 0.5, 0.25]),
    num(t, "lamp.intensity", [0, 0.4, 2], [1, 8, 2]),
    bool(t, "prop.visible", [0, 0.9, 1.3], [true, false, true]),
  ]);
}

function run(t: Tracer): any {
  return clip(t, "run", [
    vec(t, "hips.position", [0, 0.6, 1.2], [0, 1.5, 0, 2, 1.5, -0.5, 4, 1.5, 0]),
    quat(t, "spine.quaternion", [0, 1.2], turns([0, 0, 1], [3.0, -3.0])),
    quat(t, "hips.quaternion", [0, 0.6, 1.2], turns([0.3, 1, 0], [0, -1.9, 0.6])),
    num(t, "lamp.intensity", [0, 1.2], [4, 0.5]),
  ]);
}

const DT = [0.1, 0.25, 0.016, 0.3, 0, 0.334, 0.05, 0.2, 0.4, 0.033];

differential("one mixer, two roots: clipAction(clip, root), existingAction, and actions that are the same or not", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const c = walk(t), r = run(t);
  const a = t.action("walk on root", mixer.clipAction(c));
  const b = t.action("walk on other", mixer.clipAction(c, w.other.root));
  const d = t.action("run on other", mixer.clipAction(r, w.other.root));
  t.note("same clip and root, same action", [mixer.clipAction(c) === a, mixer.clipAction(c, w.root) === a, mixer.clipAction(c, w.other.root) === b, a !== b]);
  t.note("existingAction", [mixer.existingAction(c) === a, mixer.existingAction(c, w.other.root) === b, mixer.existingAction(r), mixer.existingAction(r, w.other.root) === d, mixer.existingAction(c, w.hips)]);
  t.note("roots", [a.getRoot() === w.root, b.getRoot() === w.other.root, mixer.getRoot() === w.root, a._localRoot === null, b._localRoot === w.other.root]);
  t.snap("made");
  b.play();
  t.run(mixer, DT.slice(0, 4));
  a.play();
  d.play().setEffectiveWeight(0.5);
  t.run(mixer, DT);
  b.stop();
  t.run(mixer, DT.slice(0, 3));
  mixer.stopAllAction();
  t.snap("stopAllAction");
  t.run(mixer, [0.1]);
});

differential("clips by name: an object's animations, a geometry's, an array; and a name nobody has", (t) => {
  const w = t.world();
  const A = t.N.AnimationClip;
  const c = walk(t), r = run(t);
  w.root.animations = [c, r];
  w.other.root.animations = [r];
  w.body.geometry.animations = [r];
  w.body.animations = [c];
  w.other.body.animations = [c];
  t.note("findByName", [A.findByName(w.root, "run") === r, A.findByName(w.root, "walk") === c, A.findByName(w.root, "fly"), A.findByName([c, r], "run") === r, A.findByName([], "run"), A.findByName(w.body, "run") === r, A.findByName(w.body, "walk"), A.findByName(w.other.body, "walk") === c]);
  const mixer = t.mixer(w.root);
  const a = t.action("walk", mixer.clipAction("walk"));
  t.note("by name is by clip", [mixer.clipAction("walk") === a, mixer.clipAction(c) === a, mixer.existingAction("walk") === a, mixer.existingAction("run"), mixer.clipAction("fly"), mixer.existingAction("fly")]);
  t.note("a name the other root has not", [mixer.clipAction("walk", w.other.root), mixer.existingAction("walk", w.other.root)]);
  const b = t.action("run on other", mixer.clipAction("run", w.other.root));
  t.note("its clip", b.getClip() === r);
  a.play();
  b.play();
  t.run(mixer, DT.slice(0, 5));
  mixer.uncacheAction("walk");
  mixer.uncacheAction("fly");
  mixer.uncacheAction("run");
  t.snap("uncacheAction by name");
  // a root with no animations at all, as a plain object has none: three.js reads the length of nothing
  t.attempt("a clip name on a root without animations", () => mixer.clipAction("walk", w.sign));
  t.attempt("existingAction likewise", () => mixer.existingAction("walk", w.sign));
  t.attempt("findByName likewise", () => A.findByName({}, "walk"));
});

differential("uncacheAction, uncacheClip and uncacheRoot while actions run, and new actions made for what was forgotten", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const c = walk(t), r = run(t);
  const a = t.action("walk on root", mixer.clipAction(c));
  const b = t.action("walk on other", mixer.clipAction(c, w.other.root));
  const d = t.action("run on root", mixer.clipAction(r));
  const e = t.action("run on other", mixer.clipAction(r, w.other.root));
  for (const x of [a, b, d, e]) x.play().setEffectiveWeight(0.6);
  t.run(mixer, DT.slice(0, 4));
  mixer.uncacheAction(c);
  t.snap("uncacheAction(walk)");
  t.run(mixer, DT.slice(0, 3));
  const a2 = t.action("walk on root, made again", mixer.clipAction(c));
  t.note("a new action for the clip", [a2 !== a, mixer.clipAction(c) === a2, mixer.existingAction(c) === a2]);
  a2.play();
  t.run(mixer, DT.slice(0, 3));
  mixer.uncacheClip(r);
  t.snap("uncacheClip(run)");
  t.run(mixer, DT.slice(0, 3));
  const d2 = t.action("run on root, made again", mixer.clipAction(r)), e2 = t.action("run on other, made again", mixer.clipAction(r, w.other.root));
  t.note("new actions", [d2 !== d, e2 !== e]);
  d2.play();
  e2.play().setEffectiveWeight(0.3);
  t.run(mixer, DT.slice(0, 3));
  mixer.uncacheRoot(w.other.root);
  t.snap("uncacheRoot(other)");
  t.run(mixer, DT.slice(0, 3));
  mixer.uncacheRoot(w.root);
  t.snap("uncacheRoot(root)");
  t.run(mixer, DT.slice(0, 2));
  mixer.uncacheRoot(w.root);
  mixer.uncacheClip(c);
  mixer.uncacheAction(c, w.other.root);
  t.snap("uncached again: nothing to forget");
  t.run(mixer, [0.1]);
  // after stopping, as three.js's documentation asks
  const again = t.action("walk, after it all", mixer.clipAction(c));
  again.play();
  t.run(mixer, DT.slice(0, 3));
  again.stop();
  mixer.uncacheAction(c);
  t.snap("stopped, then uncached");
});

differential("a forgotten action played again beside the one made in its place: both are known, and uncacheRoot then breaks three.js's bookkeeping", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const c = walk(t);
  const a = t.action("walk", mixer.clipAction(c));
  a.play();
  t.run(mixer, DT.slice(0, 3));
  mixer.uncacheAction(c);
  const a2 = t.action("walk, made again", mixer.clipAction(c));
  a2.play();
  a.play();
  t.snap("the forgotten action is bound again, to the new one's bindings");
  t.note("existingAction is the forgotten one now", [mixer.existingAction(c) === a, mixer.clipAction(c) === a]);
  t.run(mixer, DT.slice(0, 3));
  t.attempt("uncacheRoot", () => mixer.uncacheRoot(w.root));
  t.snap("uncacheRoot");
  t.run(mixer, [0.1, 0.1]);
  t.attempt("stopAllAction", () => mixer.stopAllAction());
  t.snap("stopAllAction");
});

differential("a forgotten action whose bindings went with it cannot be played again: what three.js throws, and the state it leaves", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const a = t.action("walk", mixer.clipAction(walk(t))), b = t.action("run", mixer.clipAction(run(t)));
  a.play();
  b.play();
  t.run(mixer, DT.slice(0, 3));
  mixer.uncacheClip(b.getClip());
  t.snap("uncacheClip(run)");
  t.attempt("play the forgotten action", () => b.play());
  t.snap("after it");
  t.attempt("update", () => mixer.update(0.1));
  t.snap("updated");
  t.attempt("stop it", () => b.stop());
  t.attempt("stopAllAction", () => mixer.stopAllAction());
  t.snap("stopped");
});

differential("setTime, the mixer's time scale, and stopAllAction", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const a = t.action("walk", mixer.clipAction(walk(t))), b = t.action("run", mixer.clipAction(run(t)));
  a.play();
  b.play().setEffectiveWeight(0.25);
  t.run(mixer, DT.slice(0, 4));
  for (const time of [1.5, 0.2, 0, 7.3, -0.4]) {
    mixer.setTime(time);
    t.snap(`setTime(${time})`);
  }
  mixer.timeScale = 0.5;
  mixer.setTime(1.5);
  t.snap("timeScale 0.5, setTime(1.5)");
  t.run(mixer, DT.slice(0, 4));
  mixer.timeScale = -3;
  mixer.setTime(0.1);
  t.snap("timeScale -3, setTime(0.1)");
  t.run(mixer, DT.slice(0, 4));
  mixer.stopAllAction();
  t.snap("stopAllAction");
  mixer.stopAllAction();
  mixer.setTime(2);
  t.snap("nothing plays");
});

differential("a property changed by other code between updates stays until the blended value changes", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.root);
  // values that hold still for a while, then move
  const c = clip(t, "steps", [
    vec(t, "hips.position", [0, 1, 2], [1, 1, 1, 1, 1, 1, 2, 2, 2]),
    quat(t, "spine.quaternion", [0, 1, 2], turns([0, 1, 0], [0.5, 0.5, 1.5])),
    num(t, "body.material.opacity", [0, 1, 2], [0.5, 0.5, 1]),
    num(t, "lamp.intensity", [0, 1, 2], [3, 3, 6], t.N.InterpolateDiscrete),
    bool(t, "prop.visible", [0, 1.5], [true, false]),
    str(t, "sign.text", [0, 1.5], ["idle", "busy"]),
    num(t, "meter.level", [0, 1, 2], [0.5, 0.5, 0.75]),
    num(t, "sign.count", [0, 1, 2], [2, 2, 5]),
    vec(t, "sign.values", [0, 1, 2], [1, 2, 3, 1, 2, 3, 4, 5, 6]),
  ]);
  const a = t.action("steps", mixer.clipAction(c));
  a.play();
  const poke = (k: number) => {
    w.hips.position.set(k, k, k);
    w.spine.quaternion.set(0, 0, 0, 1);
    w.body.material.opacity = k / 10;
    w.lamp.intensity = k * 10;
    w.prop.visible = !w.prop.visible;
    w.sign.text = "poked " + k;
    w.meter.level = -k;
    w.sign.count = -k;
    w.sign.values[2] = -k;
  };
  for (const [k, dt] of [0.1, 0.2, 0.2, 0.3, 0.3, 0.2, 0.2, 0.3, 0.1, 0.4, 0, 0.2].entries()) {
    t.step(mixer, dt);
    poke(k + 1);
    t.snap("poked");
  }
  a.paused = true;
  t.step(mixer, 0.1);
  poke(20);
  t.step(mixer, 0.1);
  a.stop();
  t.snap("stop puts the original back, over the pokes");
});

differential("two mixers on one root: each restores what it found", (t) => {
  const w = t.world();
  const first = t.mixer(w.root, "first"), second = t.mixer(w.root, "second");
  const c = walk(t);
  const a = t.action("walk, first", first.clipAction(c)), b = t.action("walk, second", second.clipAction(c)), d = t.action("run, second", second.clipAction(run(t)));
  a.play();
  t.step(first, 0.3);
  b.play().setEffectiveWeight(0.5);
  d.play().setEffectiveWeight(0.25);
  for (const dt of DT) {
    t.step(first, dt);
    t.step(second, dt * 1.5);
  }
  a.stop();
  t.snap("the first stopped");
  t.step(second, 0.1);
  second.stopAllAction();
  t.snap("the second stopped");
});

differential("paths of every kind: bones by name and index, legacy materials, a root's own properties, array elements, nodes by uuid", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.rig, "rig");
  const arm = clip(t, "arm", [
    quat(t, "foreArm.quaternion", [0, 1], turns([0, 0, 1], [0.2, 1.4])),
    vec(t, ".bones[hand].position", [0, 1], [0, 0, 0, 1, 2, 3]),
    vec(t, ".bones[0].scale", [0, 1], [1, 1, 1, 2, 3, 4]),
    num(t, "upperArm.position[y]", [0, 1], [5, 6]),
    num(t, "hand.quaternion[w]", [0, 1], [1, 0.5]),
    num(t, ".bones[foreArm].rotation[z]", [0, 1], [0, 1]),
    bool(t, ".bones[2].visible", [0, 0.5], [false, true]),
  ]);
  const a = t.action("arm", mixer.clipAction(arm));
  a.play();
  t.run(mixer, DT.slice(0, 6));
  const multi = t.mixer(w.multi, "multi");
  const b = t.action("legacy materials", multi.clipAction(clip(t, "fade", [num(t, ".materials[1].opacity", [0, 1], [0, 1]), num(t, ".materials[0].opacity", [0, 1], [1, 0.5], t.N.InterpolateDiscrete), vec(t, ".materials[0].levels", [0, 1], [5, 6, 7, 8]), num(t, ".materials[1].levels[1]", [0, 1], [0, 9])])));
  b.play();
  t.run(multi, DT.slice(0, 6));
  const body = t.mixer(w.body, "body");
  const own = clip(t, "own", [
    num(t, ".material.opacity", [0, 1], [0, 1]),
    col(t, ".material.color", [0, 1], [0, 0, 0, 1, 1, 1]),
    num(t, ".material.color[g]", [0, 1], [0.5, 0.25]),
    vec(t, ".scale", [0, 1], [1, 1, 1, 2, 2, 2]),
    num(t, ".position[y]", [0, 1], [0, 5]),
    num(t, "body.position[x]", [0, 1], [0, -5]),
    num(t, ".position.z", [0, 1], [1, 2]),
    bool(t, ".visible", [0, 0.5], [true, false]),
    num(t, ".material.emissiveIntensity", [0, 1], [1, 3]),
    num(t, ".material.roughness", [0, 1], [0, 1]),
  ]);
  const d = t.action("own", body.clipAction(own));
  d.play();
  t.run(body, DT.slice(0, 6));
  const main = t.mixer(w.root, "main");
  const e = t.action("by uuid and by directory", main.clipAction(clip(t, "named", [
    num(t, "duck-sign.count", [0, 1], [0, 10]),
    num(t, "some/dir/sign.values[0]", [0, 1], [0, 10]),
    num(t, "group:meter.level", [0, 1], [0, 10]),
    str(t, "root.sign.text", [0, 1], ["never", "bound"]),
    num(t, "root.name.length", [0, 1], [0, 1]),
    // an array, a colour and a vector of an object that is neither an Object3D nor a material: written, nothing marked
    vec(t, "face.weights", [0, 1], [0, 1, 1, 0]),
    col(t, "face.tint", [0, 1], [1, 0, 0, 0, 0, 1]),
    vec(t, "face.anchor", [0, 1], [0, 0, 0, 3, 2, 1]),
    num(t, "face.anchor[y]", [0, 1], [7, 8]),
  ])));
  e.play();
  t.run(main, DT.slice(0, 6));
  for (const m of [mixer, multi, body, main]) m.stopAllAction();
  t.snap("stopped");
});

differential("paths that cannot be bound: the warnings and errors, once, and an action that then does nothing there", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const c = clip(t, "broken", [
    num(t, "lamp.intensity", [0, 1], [0, 1]),
    vec(t, "nobody.position", [0, 1], [0, 0, 0, 1, 1, 1]),
    num(t, "hips.nothing", [0, 1], [0, 1]),
    num(t, "hips.materials[0].opacity", [0, 1], [0, 1]),
    num(t, "body.materials[0].opacity", [0, 1], [0, 1]),
    vec(t, "hips.bones[0].position", [0, 1], [0, 0, 0, 1, 1, 1]),
    num(t, "hips.map.offset", [0, 1], [0, 1]),
    num(t, "body.map.offset", [0, 1], [0, 1]),
    num(t, "hips.missing[3].x", [0, 1], [0, 1]),
    num(t, "face.morphTargetDictionary[nope].x", [0, 1], [0, 1]),
    num(t, "sign.morphTargetInfluences[0]", [0, 1], [0, 1]),
    num(t, "sign.values[7]", [0, 1], [0, 1]),
    num(t, "face.morphTargetInfluences[nose]", [0, 1], [0, 1]),
    num(t, "hips.position.w", [0, 1], [0, 1]),
    num(t, "hips.position.x", [0, 1], [0, 1]),
  ]);
  w.body.material.map = null;
  const a = t.action("broken", mixer.clipAction(c));
  t.snap("made");
  a.play();
  t.snap("play");
  t.run(mixer, DT.slice(0, 4));
  a.stop();
  t.snap("stop");
  a.play();
  t.run(mixer, [0.1]);
  // morph targets asked of a node without the geometry for them
  const bare = { name: "bare", uuid: "bare", morphTargetInfluences: [0, 0], morphTargetDictionary: {} } as any;
  const m2 = t.mixer(bare, "bare");
  t.action("no geometry", m2.clipAction(clip(t, "morph", [num(t, ".morphTargetInfluences[0]", [0, 1], [0, 1])]))).play();
  bare.geometry = {};
  t.action("no morphAttributes", m2.clipAction(clip(t, "morph 2", [num(t, ".morphTargetInfluences[1]", [0, 1], [0, 1])]))).play();
  t.watch("bare", () => [...bare.morphTargetInfluences]);
  t.run(m2, [0.5]);
  // a node whose own `map` is null: three.js reads a property of it
  w.sign.map = null;
  const m3 = t.mixer(w.sign, "sign");
  const viaMap = t.action("through a null map", m3.clipAction(clip(t, "map", [num(t, ".map.offset", [0, 1], [0, 1])])));
  t.attempt("play", () => viaMap.play());
  t.snap("after it");
  w.sign.map = { offset: 0.5 };
  t.attempt("play, with a map", () => viaMap.play());
  t.watch("sign.map", () => w.sign.map.offset);
  t.attempt("update", () => m3.update(0.25));
  t.snap("updated");
});

differential("a node is found when the action is made, and looked for again when bound if it was not there", (t) => {
  const w = t.world();
  const mixer = t.mixer(w.root);
  const late = t.L.node("late");
  t.watchNode("late", late);
  const c = clip(t, "late", [vec(t, "late.position", [0, 1], [0, 0, 0, 1, 2, 3]), vec(t, "head.scale", [0, 1], [1, 1, 1, 3, 3, 3])]);
  const a = t.action("late", mixer.clipAction(c));
  w.prop.add(late);
  // the head leaves the tree after the action has found it: the binding keeps the node
  w.spine.remove(w.head);
  a.play();
  t.run(mixer, DT.slice(0, 4));
  a.stop();
  t.snap("stop");
  // unbind makes the binding look again
  for (const b of a._propertyBindings) b.binding.unbind();
  w.prop.remove(late);
  a.play();
  t.run(mixer, DT.slice(0, 3));
});

function readGroup(t: Tracer, group: any): unknown {
  return {
    objects: group._objects.map((o: any) => o.name), nCachedObjects: group.nCachedObjects_, indices: Object.values(group._indicesByUUID), paths: [...group._paths],
    parsedPaths: group._parsedPaths.map((p: any) => [p.nodeName, p.objectName, p.objectIndex, p.propertyName, p.propertyIndex]),
    bindings: group._bindings.map((forPath: any[]) => Array.from(forPath, (b) => (b === undefined ? b : [b.node ? b.node.name : b.node, b.path, b.getValue.name]))),
    indicesByPath: { ...group._bindingsIndicesByPath }, stats: [group.stats.objects.total, group.stats.objects.inUse, group.stats.bindingsPerObject],
    flags: [group.isAnimationObjectGroup, typeof group.uuid, group.uuid.length],
  };
}

differential("AnimationObjectGroup: one action on several objects, with objects added, removed (cached), added back and uncached while it runs", (t) => {
  const w = t.world();
  const extra = ["e0", "e1", "e2"].map((name, k) => {
    const o = t.L.node(name);
    o.position.set(k, k, k);
    return t.watchNode(name, o);
  });
  const group = t.label(new t.N.AnimationObjectGroup(w.hips, w.other.hips, extra[0]), "group");
  t.watch("group", () => readGroup(t, group));
  const mixer = t.mixer(group);
  const c = clip(t, "shared", [vec(t, ".position", [0, 1, 2], [0, 0, 0, 1, 2, 3, -1, 0, 1]), quat(t, ".quaternion", [0, 2], turns([0, 1, 0], [0, 2])), bool(t, ".visible", [0, 1], [true, false]), vec(t, "spine.scale", [0, 2], [1, 1, 1, 2, 2, 2])]);
  const a = t.action("shared", mixer.clipAction(c));
  t.snap("made");
  a.play();
  t.run(mixer, DT.slice(0, 4));
  group.add(extra[1]);
  t.snap("add(e1)");
  t.run(mixer, DT.slice(0, 3));
  group.remove(w.hips, extra[0]);
  t.snap("remove(hips, e0)");
  t.run(mixer, DT.slice(0, 3));
  group.add(extra[2], w.hips, w.hips);
  t.snap("add(e2, hips, hips)");
  t.run(mixer, DT.slice(0, 3));
  group.remove(extra[2], extra[2], w.spine);
  group.uncache(extra[0], w.other.hips, w.spine);
  t.snap("remove(e2) and uncache(e0, other.hips)");
  t.run(mixer, DT.slice(0, 3));
  group.remove(w.hips, extra[1]);
  t.snap("every object cached");
  t.run(mixer, DT.slice(0, 2));
  group.uncache(extra[2], extra[1]);
  group.add(extra[0], w.hips);
  t.snap("uncache(e2, e1), add(e0, hips)");
  t.run(mixer, DT.slice(0, 3));
  const second = t.action("second", mixer.clipAction(clip(t, "more", [vec(t, ".scale", [0, 1], [1, 1, 1, 3, 3, 3]), vec(t, ".position", [0, 1], [9, 9, 9, 8, 8, 8])])));
  second.play().setEffectiveWeight(0.5);
  t.run(mixer, DT.slice(0, 3));
  a.stop();
  t.snap("stop");
  mixer.stopAllAction();
  t.snap("stopAllAction");
});

differential("AnimationObjectGroup: its bookkeeping called directly, objects that share a uuid, and a group beside a plain root", (t) => {
  const w = t.world();
  const N = t.N;
  const empty = new N.AnimationObjectGroup();
  t.note("an empty group", readGroup(t, empty));
  // an object taken out before any path was asked for has no binding to it: one is made when it comes back
  const late = t.label(new N.AnimationObjectGroup(w.spine, w.head, w.lamp), "late");
  late.remove(w.head, w.lamp);
  late.subscribe_(".visible", N.PropertyBinding.parseTrackName(".visible"));
  t.note("subscribed with two objects cached", readGroup(t, late));
  late.add(w.lamp);
  t.note("one of them added", readGroup(t, late));
  late.uncache(w.head);
  late.add(w.head);
  t.note("the other uncached and added", readGroup(t, late));
  const group = t.label(new N.AnimationObjectGroup(w.hips, w.prop), "group");
  const parsed = N.PropertyBinding.parseTrackName(".position");
  const first = group.subscribe_(".position", parsed);
  t.note("subscribing twice gives the same bindings", group.subscribe_(".position", parsed) === first);
  group.subscribe_(".scale", N.PropertyBinding.parseTrackName(".scale"));
  group.subscribe_(".visible", N.PropertyBinding.parseTrackName(".visible"));
  t.note("subscribed", readGroup(t, group));
  group.unsubscribe_(".position");
  group.unsubscribe_(".nothing");
  t.note("unsubscribed", readGroup(t, group));
  group.unsubscribe_(".visible");
  group.unsubscribe_(".scale");
  t.note("no paths left", readGroup(t, group));
  // two objects under one uuid: the group says so
  const twin = { name: "twin", uuid: "duck-sign" };
  const twins = new N.AnimationObjectGroup(w.sign);
  twins.add(twin);
  twins.add(w.sign);
  t.note("twins", readGroup(t, twins));
  // PropertyBinding.create makes a Composite for a group and a plain binding for anything else
  const composite = N.PropertyBinding.create(group, ".quaternion");
  const single = N.PropertyBinding.create(w.hips, ".quaternion");
  t.note("create", [composite instanceof N.PropertyBinding.Composite, composite instanceof N.PropertyBinding, single instanceof N.PropertyBinding, N.PropertyBinding.create(null, ".x").node, N.PropertyBinding.create(undefined, ".x") instanceof N.PropertyBinding]);
  const buffer = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  composite.getValue(buffer, 1);
  t.note("a composite reads its first object", buffer.slice());
  composite.setValue([0, 0, 1, 0], 0);
  composite.unbind();
  composite.bind();
  t.note("and writes them all", [w.hips.quaternion.toArray(), w.prop.quaternion.toArray(), readGroup(t, group)]);
  // one mixer, a group and a plain root together
  const mixer = t.mixer(w.other.root);
  const c = clip(t, "both", [vec(t, ".position", [0, 1], [0, 0, 0, 1, 2, 3]), vec(t, "spine.position", [0, 1], [0, 0, 0, 3, 2, 1])]);
  const a = t.action("on the group", mixer.clipAction(c, group)), b = t.action("on the root", mixer.clipAction(c));
  a.play();
  b.play();
  t.run(mixer, DT.slice(0, 5));
  // forgetting an action whose root is a group: three.js reads the root of a binding that has none
  t.attempt("uncacheAction(clip, group)", () => mixer.uncacheAction(c, group));
  t.snap("after uncacheAction");
  t.attempt("uncacheRoot(group)", () => mixer.uncacheRoot(group));
  t.snap("after uncacheRoot");
  t.attempt("uncacheClip(clip)", () => mixer.uncacheClip(c));
  t.snap("after uncacheClip");
  t.attempt("an update after it", () => mixer.update(0.1));
  t.snap("updated");
});

summary();
