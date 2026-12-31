// `<audio>` (runtime/dom/media.ts) as games use it, over a native side that only keeps time: a file sounds for as many
// tenths of a second as it has bytes. The order of the events is what Chromium does with the same script. The sound itself
// is tested in runtime/crates/audio.
import assert from "node:assert/strict";
import { test } from "node:test";
import { page } from "./browser/page.ts";

const LENGTHS: Record<string, number> = { "one.mp3": 20, "two.ogg": 10, "step.wav": 3, "none.txt": 0 };

function game(body = "", reads: string[] = [], silent = false) {
  let time = 0, ids = 1;
  let tell: (id: number, event: string, value?: number) => void;
  const calls: string[] = [], word: (() => void)[] = [];
  const elements = new Map<number, { length: number; at: number; plays: boolean; loops: boolean; speed: number; turn: number }>();
  const begin = (id: number, at: number) => {
    const it = elements.get(id)!, turn = ++it.turn;
    it.at = at;
    word.push(() => { if (turn === it.turn) tell(id, "ready"); });
  };
  const nothing = () => {}, audio = {
    setHandler: nothing, set: nothing, release: nothing, close: nothing, paramRate: nothing, mediaClose: nothing,
    features: () => ["output", "graph", "media"], rate: () => 48000, latency: () => 0, time: () => time / 1000,
    create: () => [ids++, ids++, ids++], node: () => ids++, param: () => 0, paramValue: () => 1,
    connect: (from: number, _out: number, to: number) => { calls.push(`connect ${from} ${to}`); },
    reads: (format: string) => reads.includes(format),
    mediaHandler: (f: typeof tell) => { tell = f; },
    media: () => { elements.set(ids, { length: 0, at: 0, plays: false, loops: false, speed: 1, turn: 0 }); return ids++; },
    mediaNode: (id: number) => { calls.push(`node ${id}`); return ids++; },
    mediaOpen(id: number, file: ArrayBuffer | null) {
      const it = elements.get(id)!;
      Object.assign(it, { length: (file?.byteLength ?? 0) / 10, plays: false, turn: it.turn + 1 });
      if (!file) return;
      const { turn } = it;
      word.push(() => {
        if (turn !== it.turn) return;
        tell(id, it.length ? "opened" : "failed", it.length);
        if (it.length && turn === it.turn) begin(id, 0);
      });
    },
    mediaPlay: (id: number, plays: boolean) => { elements.get(id)!.plays = plays; },
    mediaLoop: (id: number, loops: boolean) => { elements.get(id)!.loops = loops; },
    mediaSpeed: (id: number, speed: number) => { elements.get(id)!.speed = speed; if (speed) begin(id, elements.get(id)!.at); },
    mediaVolume: (id: number, volume: number) => { calls.push(`volume ${id} ${volume}`); },
    mediaSeek: begin,
    mediaTime: (id: number) => elements.get(id)!.at,
  };
  const files = Object.fromEntries(Object.keys(LENGTHS).map((name) => [`/${name}`, [name, "application/octet-stream"]]));
  const model = page(`<!doctype html><html><head></head><body>${body}</body></html>`,
    { now: () => time, files, readAsset: (name: string) => new Uint8Array(LENGTHS[name]) }, silent ? {} : { audio });
  const { g, run } = model;
  run(`globalThis.said = []; globalThis.say = (...what) => said.push(what.join(" "));
    globalThis.EVENTS = "play playing pause ended error seeking seeked waiting emptied abort loadstart durationchange loadedmetadata loadeddata canplay canplaythrough volumechange ratechange".split(" ");
    globalThis.hear = (el, events = EVENTS) => { for (const type of events) el.addEventListener(type, () => say(type)); return el; };
    globalThis.asked = (played) => played.then(() => say("played"), (e) => say(e.name));`);
  /** Until nothing is left to do now. What a timer leads to is done before the next one, as in the host. */
  const settle = async () => {
    for (let quiet = 0; quiet < 3; quiet++) {
      await new Promise((go) => setImmediate(go));
      const one = word.shift();
      if (one) one();
      if (one || g.__rt.timers(time)) quiet = -1;
    }
  };
  return {
    ...model, calls, elements, settle,
    tell: (id: number, event: string) => tell(id, event),
    said: (): string[] => Array.from(run("said.splice(0)")),
    async after(seconds: number) {
      for (let left = Math.round(seconds * 20); left > 0; left--) {
        time += 50;
        for (const [id, it] of elements) {
          if (!it.plays || !it.speed || !it.length) continue;
          it.at = Math.round((it.at + 0.05 * it.speed) * 1000) / 1000;
          if (it.at < it.length) continue;
          it.at = it.loops ? it.at - it.length : it.length;
          if (!it.loops) it.plays = false;
          tell(id, it.loops ? "lapped" : "ended");
        }
        await settle();
      }
      await settle();
    },
  };
}
const STARTS = ["play", "waiting", "loadstart", "durationchange", "loadedmetadata", "loadeddata", "canplay", "playing", "played", "canplaythrough"];

test("one element plays a list of songs through the graph it was connected to once", async () => {
  const { run, after, settle, said, calls } = game();
  run(`
    const context = new AudioContext(), gain = context.createGain();
    globalThis.music = hear(new Audio());
    context.createMediaElementSource(music).connect(gain).connect(context.destination);
    const songs = ["one.mp3", "two.ogg"];
    globalThis.next = () => { music.src = songs.shift(); asked(music.play()); };
    music.onended = () => { if (songs.length) next(); };
    next();
  `);
  await settle();
  assert.deepEqual(said(), STARTS);
  assert.equal(run("[music.duration, music.paused, music.currentSrc].join()"), "2,false,http://localhost/one.mp3");
  await after(1);
  assert.equal(run("music.currentTime"), 1);
  await after(1.1);
  assert.deepEqual(said(), ["pause", "ended", "abort", "emptied", ...STARTS]);
  assert.equal(run("[music.duration, music.ended, music.currentSrc].join()"), "1,false,http://localhost/two.ogg");
  await after(1.1);
  assert.deepEqual(said(), ["pause", "ended"]);
  assert.equal(run("[music.currentTime, music.ended, music.paused].join()"), "1,true,true");
  assert.equal(calls.filter((call) => call.startsWith("node")).length, 1);
  assert.equal(calls.filter((call) => call.startsWith("connect")).length, 2);
  assert.throws(() => run("new AudioContext().createMediaElementSource(music)"), { name: "InvalidStateError" });
});

test("a sound of its own plays again from its start, and its copies beside it", async () => {
  const { run, after, settle, said, calls, elements } = game();
  run("globalThis.step = hear(new Audio('step.wav'), ['play', 'pause', 'ended']); step.volume = 0.5; step.play()");
  await after(0.1);
  assert.deepEqual([said(), calls], [["play"], ["volume 1 0.5"]]);
  run("step.currentTime = 0; step.play()");
  assert.equal(run("step.currentTime"), 0);
  await after(0.35);
  assert.deepEqual(said(), ["pause", "ended"]);
  run("step.play()"); // from its start, as it stands at its end
  assert.deepEqual(run("[step.currentTime, step.ended].join()"), "0,false");
  run("globalThis.copy = step.cloneNode(); copy.play()");
  await after(0.1);
  assert.deepEqual([...elements.values()].map(({ plays }) => plays), [true, true]);
  assert.equal(run("[copy.volume, copy.getAttribute('src')].join()"), "1,step.wav");
  run("step.muted = true; copy.pause()");
  await settle();
  assert.deepEqual([calls.at(-1), said(), run("copy.paused")], ["volume 1 0", ["play"], true]);
});

test("a sound that repeats does not end until it is told to", async () => {
  const { run, after, said } = game();
  run("globalThis.a = new Audio('step.wav'); a.loop = true; a.play().catch(() => {}); hear(a, ['seeked', 'pause', 'ended'])");
  await after(0.7);
  assert.deepEqual([said(), run("a.ended")], [["seeked", "seeked"], false]);
  run("a.loop = false");
  await after(0.5);
  assert.deepEqual([said(), run("a.ended")], [["pause", "ended"], true]);
});

test("a page asks which files it can use", () => {
  const all = ["audio/mpeg", 'audio/ogg; codecs="vorbis"', 'audio/ogg; codecs="opus"', "audio/webm", 'audio/mp4; codecs="mp4a.40.2"', "audio/wav", "video/mp4", "application/vnd.apple.mpegurl", ""];
  const ask = (reads: string[], silent = false) => Array.from(game("", reads, silent).run(`${JSON.stringify(all)}.map((type) => new Audio().canPlayType(type))`) as string[]);
  assert.deepEqual(ask([]), ["probably", "probably", "", "", "probably", "maybe", "", "", ""]);
  assert.deepEqual(ask(["opus", "webm"]), ["probably", "probably", "probably", "maybe", "probably", "maybe", "", "", ""]);
  assert.deepEqual(ask([], true), all.map(() => ""));
});

test("what cannot be played says so", async () => {
  const { run, settle, said } = game();
  run("globalThis.a = hear(new Audio('missing.mp3'), ['error']); asked(a.play())");
  await settle();
  assert.deepEqual([said(), run("[a.error.code, a.networkState, a.readyState].join()")], [["error", "NotSupportedError"], "4,3,0"]);
  run("asked(a.play())");
  await settle();
  assert.deepEqual(said(), ["NotSupportedError"]);
  run("a.src = 'none.txt'; asked(a.play())");
  await settle();
  assert.deepEqual(said(), ["error", "NotSupportedError"]);
  run("a.src = 'one.mp3'; asked(a.play())"); // it plays another
  await settle();
  assert.deepEqual([said(), run("a.error")], [["played"], null]);
  run("const own = fetch; fetch = async () => new Response(new Uint8Array(20), { headers: { 'icy-name': 'a station' } }); a.src = 'http://radio.example/'; asked(a.play()); setTimeout(() => { fetch = own; })");
  await settle();
  assert.deepEqual(said(), ["error", "NotSupportedError"]);
  run("globalThis.film = document.createElement('video'); film.onerror = () => say(film.error.code); film.src = 'one.mp3'");
  await settle();
  assert.deepEqual(said(), ["4"]);
});

test("without sound a game goes on", async () => {
  const { run, settle, said } = game("", [], true);
  run("globalThis.a = hear(new Audio('one.mp3'), ['error', 'canplaythrough']); asked(a.play()); a.volume = 0.5; a.pause()");
  await settle();
  assert.deepEqual([said(), run("typeof AudioContext"), run("a.volume")], [["AbortError", "error"], "undefined", 0.5]);
});

test("a promise to play is broken by a pause and by another file", async () => {
  const { run, settle, said } = game();
  run("globalThis.a = new Audio('one.mp3'); asked(a.play()); a.pause()");
  await settle();
  assert.deepEqual([said(), run("a.paused")], [["AbortError"], true]);
  run("a.src = 'two.ogg'; asked(a.play()); a.src = 'step.wav'");
  await settle();
  assert.deepEqual([said(), run("[a.paused, a.duration].join()")], [["AbortError"], "true,0.3"]);
});

test("another place in the file", async () => {
  const { run, after, settle, said, tell } = game();
  run("globalThis.a = new Audio('one.mp3'); a.currentTime = 1.5; hear(a, ['seeking', 'seeked', 'ended'])");
  assert.equal(run("a.currentTime"), 1.5);
  await settle();
  assert.deepEqual([said(), run("a.currentTime")], [["seeking", "seeked"], 1.5]);
  run("a.play(); a.currentTime = 99");
  await settle();
  assert.deepEqual([run("a.currentTime"), said()], [2, ["seeking", "seeked"]]);
  await after(0.05);
  assert.deepEqual(said(), ["ended"]);
  // It is put back while word of its end is on the way: that end is past.
  run("a.play()");
  await after(0.5);
  tell(1, "ended");
  run("a.currentTime = 0");
  await settle();
  assert.deepEqual([said(), run("[a.paused, a.currentTime].join()")], [["seeking", "seeked", "seeking", "seeked"], "false,0"]);
  assert.throws(() => run("a.currentTime = NaN"), { name: "TypeError" });
});

test("elements of the markup load as those of a script do", async () => {
  const { run, after, settle, said } = game("<audio id=a src=one.mp3 autoplay></audio><audio id=b preload=none src=two.ogg></audio>");
  await settle();
  assert.equal(run("globalThis.a = document.getElementById('a'), globalThis.b = document.getElementById('b'), [a, b].map((el) => [el.paused, el.readyState, el.networkState]).join()"), "false,4,1,true,0,1");
  run("b.play()");
  await settle();
  assert.equal(run("b.duration"), 1);
  run(`document.body.insertAdjacentHTML("beforeend", "<audio id=c><source src=x.weba type=audio/webm><source src=missing.mp3><source src=step.wav></audio>")`);
  await settle();
  assert.equal(run("globalThis.c = document.getElementById('c'), [c.currentSrc, c.duration].join()"), "http://localhost/step.wav,0.3");
  // Taken out of the page, it stops. One that was never in it does not.
  run("globalThis.own = new Audio('one.mp3'); own.play(); hear(a, ['pause']).remove()");
  await after(0.5);
  assert.deepEqual([said(), run("own.paused")], [["pause"], false]);
  // Another document's elements are only markup.
  run("globalThis.other = new DOMParser().parseFromString('<audio src=one.mp3></audio>', 'text/html').querySelector('audio')");
  await settle();
  assert.deepEqual(run("[other.getAttribute('src'), other.networkState].join()"), "one.mp3,0");
});
