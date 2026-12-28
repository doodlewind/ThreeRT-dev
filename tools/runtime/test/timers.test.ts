// Animation frames: pendingFrames() counts what a frame would run, so hosts can skip empty frames.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { join } from "node:path";
import { build } from "esbuild";

let requested = 0;
(globalThis as any).__native = { sys: { now: () => 0, wakeAt() {}, requestFrame() { requested++; } } };
// bundled first: its imports use TypeScript that node's type stripping doesn't take
const out = await build({ entryPoints: [join(import.meta.dirname, "../../../runtime/js/core/timers.ts")], bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent" });
const timers = await import("data:text/javascript," + encodeURIComponent(out.outputFiles[0].text));

describe("animation frames", () => {
  it("counts pending callbacks, including after a cancel", () => {
    assert.equal(timers.pendingFrames(), 0);
    const a = timers.requestAnimationFrame(() => {});
    const b = timers.requestAnimationFrame(() => {});
    assert.equal(timers.pendingFrames(), 2);
    assert.equal(requested, 2);
    timers.cancelAnimationFrame(a);
    timers.cancelAnimationFrame(b);
    // the host was asked for a frame, but nothing would draw in it
    assert.equal(timers.pendingFrames(), 0);
  });
  it("is empty after a frame runs, unless a callback asks again", () => {
    let runs = 0;
    timers.requestAnimationFrame(() => { runs++; timers.requestAnimationFrame(() => { runs++; }); });
    timers.runFrame(16);
    assert.equal(runs, 1);
    assert.equal(timers.pendingFrames(), 1);
    timers.runFrame(32);
    assert.equal(runs, 2);
    assert.equal(timers.pendingFrames(), 0);
  });
});

describe("timers", () => {
  it("run one at a time, so that what one leaves for later comes before the next", async () => {
    const said: string[] = [], wakes: number[] = [];
    const say = (what: string) => () => { said.push(what); Promise.resolve().then(() => said.push(`after ${what}`)); };
    (globalThis as any).__native.sys.wakeAt = (at: number) => wakes.push(at);
    timers.setTimeout(say("second"), 2);
    timers.setTimeout(() => { say("first")(); timers.clearTimeout(gone); timers.setTimeout(say("new"), 0); }, 1);
    const gone: number = timers.setTimeout(say("gone"), 2);
    timers.setTimeout(say("late"), 9);
    for (let more = true; more; await null) more = timers.runTimers(2);
    // One that was added meanwhile waits until the host wakes again.
    assert.deepEqual(said, ["first", "after first", "second", "after second"]);
    assert.equal(wakes.at(-1), 0);
    assert.equal(timers.runTimers(2), false);
    assert.deepEqual([said.at(-1), wakes.at(-1)], ["new", 9]);
    assert.equal(timers.runTimers(9), false);
    assert.deepEqual([said.at(-1), wakes.at(-1)], ["late", Infinity]);
  });
  it("do not run once what the one before left for later has cleared them", async () => {
    const said: string[] = [];
    timers.setTimeout(() => { said.push("first"); Promise.resolve().then(() => { timers.clearTimeout(next); timers.clearInterval(last); }); }, 1);
    const next: number = timers.setTimeout(() => said.push("next"), 1), last: number = timers.setInterval(() => said.push("last"), 1);
    for (let more = true; more; await null) more = timers.runTimers(1);
    assert.deepEqual(said, ["first"]);
  });
});
