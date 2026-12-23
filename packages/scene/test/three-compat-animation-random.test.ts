// three.js r188 parity of the animation port, differentially (three-compat-animation-harness.test.ts): random
// timelines. A seeded generator draws a few hundred calls (updates of every length and sign among every call an
// action and a mixer take) on four actions over two roots; the same calls go to three.js and to this package, and
// everything is compared after each one. It is the order of things that these catch.
import { bool, clip, col, differential, num, prng, quat, str, summary, turns, vec, type Tracer } from "./three-compat-animation-harness.test.ts";

const SEEDS = 36;
const STEPS = 300;

function clips(t: Tracer): any[] {
  const N = t.N;
  const walk = clip(t, "walk", [
    vec(t, "hips.position", [0, 0.5, 1, 2], [0, 1, 0, 0.5, 1.25, 0, 1, 1, 0.3, 2, 1, 0], N.InterpolateSmooth),
    quat(t, "hips.quaternion", [0, 1, 2], turns([0, 1, 0], [0, 1.2, 2.9])),
    quat(t, "spine.quaternion", [0, 0.7, 2], turns([1, 0.2, 0], [0.1, -0.8, 0.4])),
    vec(t, "head.scale", [0, 0.8, 2], [1, 1, 1, 0.7, 1.4, 1, 2, 0.5, 1]),
    num(t, "body.material.opacity", [0, 1, 2], [1, 0.25, 0.75], N.InterpolateSmooth),
    col(t, "body.material.color", [0, 0.9, 2], [1, 0, 0, 0.2, 0.9, 0.1, 0, 0, 1]),
    num(t, "lamp.intensity", [0, 0.4, 2], [1, 8, 2]),
    bool(t, "prop.visible", [0, 0.9, 1.3], [true, false, true]),
  ]);
  const run = clip(t, "run", [
    vec(t, "hips.position", [0, 0.3, 0.6, 1.2], [0, 1.5, 0, 1, 1.75, 0.5, 2, 1.5, -0.5, 4, 1.5, 0]),
    quat(t, "hips.quaternion", [0, 0.6, 1.2], turns([0.3, 1, 0], [0, -1.9, 0.6])),
    quat(t, "spine.quaternion", [0, 1.2], turns([0, 0, 1], [3.0, -3.0])),
    num(t, "body.material.opacity", [0, 1.2], [0.5, 0.1], N.InterpolateDiscrete),
    num(t, "head.rotation[x]", [0, 0.5, 1.2], [0, 1, -1], N.InterpolateSmooth),
    bool(t, "prop.visible", [0, 0.6], [false, true]),
    num(t, "lamp.intensity", [0.2], [5]),
  ]);
  const lean = N.AnimationUtils.makeClipAdditive(clip(t, "lean", [
    quat(t, "spine.quaternion", [0, 0.4, 0.8], turns([0, 0, 1], [0.3, 0.9, 0.3])),
    quat(t, "hips.quaternion", [0, 0.8], turns([1, 1, 0], [0.2, 1.1])),
    vec(t, "hips.position", [0, 0.8], [0.5, 1, 0, 0.5, 1.5, 1]),
    num(t, "body.material.opacity", [0, 0.8], [0.5, 0.75]),
    vec(t, "head.scale", [0, 0.8], [1, 1, 1, 1.5, 0.5, 2]),
  ]));
  return [walk, run, lean];
}

function timeline(t: Tracer, seed: number, keepForgotten: boolean): void {
  const N = t.N;
  const random = prng(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
  const w = t.world();
  const mixer = t.mixer(w.root);
  const [walk, run, lean] = clips(t);
  // which clip on which root: four actions, three on the main root (one of them additive) and one on the other
  const made: Array<[any, any]> = [[walk, w.root], [run, w.root], [walk, w.other.root], [lean, w.root]];
  const actions = made.map(([c, root], i) => t.action("action " + i, mixer.clipAction(c, root)));
  const again = () => {
    // after an uncache, the actions are asked for again (unless the timeline is one that keeps the forgotten ones)
    if (keepForgotten) return;
    made.forEach(([c, root], i) => {
      const a = mixer.clipAction(c, root);
      if (a !== actions[i]) actions[i] = t.action(`action ${i}, made again at ${count}`, a);
    });
  };
  let count = 0;
  const DTS = [0, 0, 0.016, 0.016, 0.033, 0.1, 0.1, 0.25, 0.4, 0.4, 0.6, 1.3, 3.7, -0.1, -0.5];
  const SCALES = [-2, -1, -0.5, 0, 0.25, 0.5, 1, 1, 1, 2, 3.3];
  const WEIGHTS = [0, 0.1, 0.25, 0.5, 0.5, 1, 1, 1, 1.5];
  const DURATIONS = [0, 0.1, 0.3, 0.5, 0.8, 1.2];
  const LOOPS = [N.LoopOnce, N.LoopRepeat, N.LoopRepeat, N.LoopPingPong];
  const REPETITIONS = [0, 1, 2, 3, Infinity, Infinity];
  const calls: Array<[number, string, (a: any, b: any) => unknown]> = [
    [10, "play", (a) => a.play()],
    [4, "stop", (a) => a.stop()],
    [3, "reset", (a) => a.reset()],
    [3, "paused", (a) => (a.paused = !a.paused)],
    [3, "enabled", (a) => (a.enabled = !a.enabled)],
    [4, "timeScale", (a) => (a.timeScale = pick(SCALES))],
    [3, "weight", (a) => (a.weight = pick(WEIGHTS))],
    [4, "setEffectiveWeight", (a) => a.setEffectiveWeight(pick(WEIGHTS))],
    [3, "setEffectiveTimeScale", (a) => a.setEffectiveTimeScale(pick(SCALES))],
    [2, "setDuration", (a) => a.setDuration(pick([0.5, 1, 3]))],
    [3, "startAt", (a) => a.startAt(mixer.time + pick([-0.5, 0, 0.3, 1]))],
    [4, "fadeIn", (a) => a.fadeIn(pick(DURATIONS))],
    [4, "fadeOut", (a) => a.fadeOut(pick(DURATIONS))],
    [4, "crossFadeTo", (a, b) => a.crossFadeTo(b, pick(DURATIONS), random() < 0.5)],
    [4, "crossFadeFrom", (a, b) => a.crossFadeFrom(b, pick(DURATIONS), random() < 0.5)],
    [3, "warp", (a) => a.warp(pick(SCALES), pick(SCALES), pick(DURATIONS))],
    [2, "halt", (a) => a.halt(pick(DURATIONS))],
    [2, "stopFading", (a) => a.stopFading()],
    [2, "stopWarping", (a) => a.stopWarping()],
    [2, "syncWith", (a, b) => a.syncWith(b)],
    [4, "setLoop", (a) => a.setLoop(pick(LOOPS), pick(REPETITIONS))],
    [2, "clampWhenFinished", (a) => (a.clampWhenFinished = !a.clampWhenFinished)],
    [1, "zeroSlopeAtStart", (a) => (a.zeroSlopeAtStart = !a.zeroSlopeAtStart)],
    [1, "zeroSlopeAtEnd", (a) => (a.zeroSlopeAtEnd = !a.zeroSlopeAtEnd)],
    [2, "time", (a) => (a.time = pick([0, 0.3, 1, 2, 5, -1]))],
    [2, "mixer.timeScale", () => (mixer.timeScale = pick([-1, 0, 0.5, 1, 1, 1, 2]))],
    [1, "mixer.setTime", () => mixer.setTime(pick([0, 0.4, 1.7, 6]))],
    [1, "mixer.stopAllAction", () => mixer.stopAllAction()],
    [3, "a property changed by other code", () => {
      const k = Math.floor(random() * 8) / 4;
      pick<(k: number) => void>([(k) => w.hips.position.set(k, k, -k), (k) => w.spine.quaternion.set(0, Math.sin(k), 0, Math.cos(k)), (k) => (w.body.material.opacity = k), (k) => (w.prop.visible = k > 1), (k) => (w.other.hips.position.y = k), (k) => (w.lamp.intensity = k), (k) => w.head.scale.setScalar(k + 0.5)])(k);
    }],
    [1, "uncacheAction", (a) => {
      mixer.uncacheAction(a.getClip(), a.getRoot());
      again();
    }],
    [1, "uncacheClip", (a) => {
      mixer.uncacheClip(a.getClip());
      again();
    }],
    [1, "uncacheRoot", (a) => {
      mixer.uncacheRoot(a.getRoot());
      again();
    }],
  ];
  const total = calls.reduce((sum, c) => sum + c[0], 0);
  t.snap("made");
  for (; count < STEPS; count++) {
    if (random() < 0.55) {
      t.step(mixer, pick(DTS));
      continue;
    }
    let at = random() * total, k = 0;
    while (at >= calls[k][0]) at -= calls[k++][0];
    const i = Math.floor(random() * actions.length), j = Math.floor(random() * actions.length);
    t.attempt(`${calls[k][1]} (action ${i}, action ${j})`, () => void calls[k][2](actions[i], actions[j]));
    t.snap(calls[k][1]);
  }
}

for (let seed = 1; seed <= SEEDS; seed++) {
  differential(`a random timeline of ${STEPS} calls, seed ${seed}`, (t) => timeline(t, seed, false));
}

// The same, with the actions a mixer has forgotten (uncacheAction / uncacheClip / uncacheRoot) kept and used again:
// three.js binds them again, or throws, or loses track of a binding; whatever it does, so does the port.
for (let seed = 101; seed <= 108; seed++) {
  differential(`a random timeline of ${STEPS} calls that goes on using forgotten actions, seed ${seed}`, (t) => timeline(t, seed, true));
}

summary();
