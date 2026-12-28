import { test } from "node:test";
import assert from "node:assert/strict";
import { afterTurns, restingAnimation, type Turns } from "../runtime/demand.ts";
// @ts-expect-error three.js has no types for it
import Animation from "../../node_modules/three/src/renderers/common/Animation.js";

test("markup is looked at after the page ran, and a page at rest has no timer", () => {
  const timers: (() => void)[] = [];
  let looks = 0, changed = false;
  const host: any = {
    setTimeout: (f: () => void) => timers.push(f),
    __rt: { timers() { timers.shift()?.(); return timers.length > 0; }, frame() {} },
    __androidEvent() {},
  };
  afterTurns(host, () => { looks++; }, () => changed);
  assert.equal(timers.length, 1);
  host.__rt.timers(0);
  assert.deepEqual([looks, timers.length], [1, 0]); // looked, and rests
  host.__rt.frame(0); host.__rt.frame(1); host.__androidEvent({}, null);
  assert.equal(timers.length, 1); // once for all of them
  changed = true; // another timer of the same turn wrote after the look
  host.__rt.timers(2);
  assert.deepEqual([looks, timers.length], [2, 1]);
  changed = false;
  host.__rt.timers(3);
  assert.deepEqual([looks, timers.length], [3, 0]);
  timers.push(() => {}, () => {}); // the page's own
  assert.equal(host.__rt.timers(4), true); // the host is to call again
  assert.equal(timers.length, 2);
});

test("three.js counts the turns it draws in, and asks for frames only for a loop", () => {
  const asked: ((t: number) => void)[] = [], turns: Turns = { id: 0, frame: new Set() };
  let updates = 0;
  const renderer: any = { frameAutoUpdate: true, backend: { resolveTimestamps() {} }, _inspector: { isRunning: false, begin() {}, finish() {} } };
  const a: any = renderer._animation = new (Animation as any)(renderer, { nodeFrame: { frameId: 0, update() { updates++; this.frameId++; } } }, { autoReset: true, reset() {}, frame: 0 });
  a.setContext({ requestAnimationFrame: (f: any) => asked.push(f), cancelAnimationFrame() {} });
  a.start();
  assert.equal(asked.length, 1); // as three.js has it: again after every frame
  asked.length = 0; updates = 0;
  restingAnimation(renderer, turns);
  a.start(); a.start(); // two renders in one turn
  assert.deepEqual([updates, asked.length, a.info.frame], [1, 0, 2]);
  turns.id++;
  a.start();
  assert.equal(updates, 2);
  let calls = 0;
  a.setAnimationLoop(() => { calls++; if (calls === 2) a.setAnimationLoop(null); });
  for (let i = 0; i < 4 && asked.length; i++) { turns.id++; asked.shift()!(i); }
  assert.deepEqual([calls, asked.length], [2, 0]);
  a.setAnimationLoop(() => {});
  assert.equal(asked.length, 1);
  a.dispose();
  assert.equal(turns.frame.size, 0);
});
