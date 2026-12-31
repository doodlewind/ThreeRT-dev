// What the page model tells its view of animations, and when. (What a script sees of them is compared with a browser:
// tools/check-dom-animation.ts.)
import assert from "node:assert/strict";
import { test } from "node:test";
import { page, phone } from "./browser/page.ts";

const html = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`;
/** A page in a time that only goes on when it is told to. */
function timed(body: string, more: object = {}) {
  let time = 0;
  const model = page(html(body), { now: () => time, ...more }), { g, run } = model;
  run("globalThis.said = []; globalThis.say = (...what) => said.push(what.join(' ')); globalThis.$ = (id) => document.getElementById(id);");
  return {
    ...model,
    /** Lets time go by, and runs what is due then. What that asks for comes in the next turn, as in the host. */
    async after(ms: number) { time += ms; while (g.__rt.timers(time)); await Promise.resolve(); await Promise.resolve(); },
    said: (): string[] => Array.from(run("said.splice(0)")),
    plays: async () => { const { patches = [], plays = [], images, ...more } = await model.sent() ?? {}; return JSON.parse(JSON.stringify({ patches: patches.length, plays, ...more })); },
  };
}

test("the view gets the keyframes once, and hears of the end together with what the page does then", async () => {
  const { run, after, said, sent, plays } = timed("<p id=a>a</p>");
  await sent();
  run("const a = $('a').animate({ opacity: [1, 0] }, { duration: 100, delay: 20, easing: 'EASE' }); a.onfinish = () => { say('over'); $('a').textContent = 'b'; }");
  assert.deepEqual(await plays(), { type: "overlay", patches: 0, plays: [{ key: 1, node: 1, at: 0, rate: 1, paused: true, composite: "replace",
    frames: [{ easing: "linear", composite: "auto", opacity: "1", offset: 0 }, { easing: "linear", composite: "auto", opacity: "0", offset: 1 }],
    timing: { delay: 20, endDelay: 0, fill: "auto", iterationStart: 0, iterations: "1", duration: "100", direction: "normal", easing: "ease" } }] });
  await after(0);
  // It stood at its first frame, and now it has begun. The keyframes are there already.
  assert.deepEqual((await plays()).plays, [{ key: 1, node: 1, at: 0, rate: 1, paused: false }]);
  await after(60);
  assert.equal(await sent(), undefined);
  await after(60);
  // It has ended there, but the page has not been told.
  assert.deepEqual([said(), (await plays()).plays.some((one: any) => !one.node)], [[], false]);
  await after(0);
  assert.deepEqual([said(), await plays()], [["over"], { type: "overlay", patches: 1, plays: [{ key: 1 }] }]);
  await after(1000);
  assert.equal(await sent(), undefined);
});

test("an animation that is held, moved, turned or stopped is so in the view", async () => {
  const { run, after, plays, sent } = timed("<p id=a>a</p>");
  await sent();
  run("globalThis.a = $('a').animate([], 1000)");
  await after(0);
  await plays();
  const told = async (script: string) => { run(script); await after(0); return (await plays()).plays.map(({ at, rate, paused, node, timing }: any) => timing ? [at, timing.duration] : node ? [at, rate, paused] : "over"); };
  assert.deepEqual(await told("a.pause(); a.currentTime = 300"), [[300, 1, true]]);
  assert.deepEqual(await told("a.playbackRate = -2; a.play()"), [[300, -2, false]]);
  assert.deepEqual(await told("a.effect.updateTiming({ duration: 2000 })"), [[300, "2000"]]);
  assert.deepEqual(await told("a.effect.target = null"), ["over"]);
  assert.deepEqual(await told("a.effect.target = $('a')"), [[300, "2000"]]);
  assert.deepEqual(await told("a.cancel()"), ["over"]);
});

test("a script that reads at the end sees the page without the animation", async () => {
  const asked: any[] = [], { run, after, sent } = timed("<p id=a>a</p>", { hudOpen: () => true, hudSend(text: string, turn?: number) { const message = JSON.parse(text); asked.push(message); if (turn) return JSON.stringify(message.ask.map(() => "1")); } });
  run("getComputedStyle($('a')).opacity");
  asked.length = 0;
  run("$('a').animate({ opacity: [0, 0] }, 50).finished.then(() => getComputedStyle($('a')).opacity)");
  await sent();
  await after(0);
  await after(60);
  assert.deepEqual(asked.map(({ plays, ask }) => [plays, ask[0][0]]), [[[{ key: 1 }], "style"]]);
});

test("one whose element is not in the page ends too, and is seen once the element is there", async () => {
  const { run, after, said, plays, sent } = timed("<p id=a>a</p>");
  await sent();
  run("globalThis.n = document.createElement('i'); n.animate({ opacity: 0 }, { duration: 50, fill: 'both' }).onfinish = () => say('over')");
  await after(0);
  assert.equal(await sent(), undefined);
  await after(60);
  await after(0);
  assert.deepEqual(said(), ["over"]);
  run("document.body.append(n)");
  assert.deepEqual((await plays()).plays.map(({ node, at }: any) => [node, at]), [[2, 50]]);
  run("n.remove()");
  assert.deepEqual((await plays()).plays, [{ key: 1 }]);
});

test("a new view is told of all that plays", async () => {
  const { run, after, plays, sent, sys } = timed("<p id=a>a</p>");
  await sent();
  run("$('a').addEventListener('animationend', () => {}); $('a').animate({ opacity: 0 }, 500)");
  await after(0);
  await plays();
  await after(100);
  const { plays: [{ key, at, frames }], listen, heard } = sys.hudFlush(1e4, true);
  assert.deepEqual([key, at, frames.length, listen.join(), heard], [1, 100, 1, "animationend", 0]);
});

test("only the events that the page listens to are asked for, and each is answered", async () => {
  const { run, sys, said, plays, sent } = timed("<p id=a>a<b id=b>b</b></p>");
  assert.equal((await sent()).listen, undefined);
  run("$('a').addEventListener('animationend', (e) => say(e.type, e.animationName, e.elapsedTime, e.target.id, e.bubbles)); $('b').onanimationend = function () { say(this.id); $('b').remove(); }");
  assert.deepEqual(await plays(), { type: "overlay", patches: 0, plays: [], listen: ["animationend"], heard: 0 });
  run("window.addEventListener('transitionend', (e) => say(e.type, e.propertyName, e.currentTarget === window))");
  assert.deepEqual((await plays()).listen, ["animationend", "transitionend"]);
  sys.hudEvent({ type: "animation", event: "animationend", node: 2, name: "out", elapsed: .5, pseudo: "", turn: 7 });
  assert.deepEqual(said(), ["b", "animationend out 0.5 b true"]);
  // What it did comes there with the answer.
  const { patches, heard } = await sent();
  assert.deepEqual([JSON.stringify(patches), heard], ['[{"id":1,"text":"a"}]', 7]);
  sys.hudEvent({ type: "animation", event: "transitionend", node: 1, name: "opacity", elapsed: 1, pseudo: "", turn: 8 });
  assert.deepEqual([said(), (await plays()).heard], [["transitionend opacity true"], 8]);
});

test("one that fills is given up when another has ended over it", async () => {
  const { run, after, said, plays, sent } = timed("<p id=a>a</p>");
  await sent();
  run("for (const [i, frames] of [{ opacity: 0 }, { opacity: 1, width: '1px' }].entries()) { const a = $('a').animate(frames, { duration: 50 + i, fill: 'forwards' }); a.onremove = () => say('gone', i, a.replaceState); }");
  await after(0);
  await plays();
  await after(60);
  await plays();
  await after(0);
  await after(0);
  assert.deepEqual([said(), (await plays()).plays.filter(({ node }: any) => !node)], [["gone 0 removed"], [{ key: 1 }]]);
  assert.equal(run("$('a').getAnimations().length"), 1);
});

test("one that plays another effect is nothing to the element it has left, and a time without an end arrives", async () => {
  const { run, after, said, plays, sent } = timed("<p id=a>a</p><p id=b>b</p>");
  await sent();
  run("globalThis.to = (id, duration) => new KeyframeEffect($(id), { opacity: 0 }, { duration, fill: 'forwards' }); globalThis.a = new Animation(to('a', 50)); a.onremove = () => say('gone'); a.play()");
  await after(0);
  await after(60);
  await after(0);
  await plays();
  run("a.effect = to('b', 10); $('a').animate({ opacity: 1 }, { duration: 50, fill: 'forwards' })");
  assert.deepEqual((await plays()).plays.map(({ key, timing }: any) => [key, timing.duration]), [[1, "10"], [2, "50"]]);
  await after(0);
  await after(60);
  await after(0);
  await after(0);
  assert.deepEqual([said(), run("[a.replaceState, a.playState].join()")], [[], "active,finished"]);
  run("a.effect.updateTiming({ duration: Infinity })");
  assert.deepEqual([(await plays()).plays[0].timing.duration, run("[a.playState, a.effect.getComputedTiming().progress].join()")], ["Infinity", "running,0"]);
  // An effect is that of one animation.
  assert.equal(run("{ const other = new Animation(a.effect); [a.effect, other.effect.target.id].join(); }"), ",b");
});

test("a phone plays them as well, and is not asked for events that it does not send", () => {
  const { run, flush } = phone(html("<p id=a>a</p>"));
  flush(100);
  run("document.getElementById('a').addEventListener('animationend', () => {}); document.getElementById('a').animate({ opacity: 0 }, 500)");
  const [message] = flush(1000) as any[];
  assert.deepEqual([message.plays.length, message.plays[0].timing.duration, message.listen, message.heard], [1, "500", undefined, undefined]);
});
