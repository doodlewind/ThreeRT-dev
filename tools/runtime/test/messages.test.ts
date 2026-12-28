// What a page sends itself and through channels, and which values pass (runtime/js/core/messages.ts and clone.ts). The
// expected answers are Chromium's to the same questions.
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const bundle = (await build({
  stdin: { contents: 'import { installRuntime } from "../../../runtime/js/index.ts"; import { pack, unpack } from "../../../runtime/js/core/clone.ts"; installRuntime(); Object.assign(globalThis, { pack, unpack });', resolveDir: import.meta.dirname, loader: "ts" },
  bundle: true, format: "iife", write: false, target: "es2022",
})).outputFiles[0].text;

/** A page, and what its script says until nothing is left to do. */
async function page(script: string) {
  let time = 0;
  const sys = { now: () => time, wakeAt() {}, requestFrame() {}, log() {}, readAsset() {} };
  const net = { setHandler() {}, features: [], utf8Encode: (s: string) => g.bytes(s), utf8Decode: (b: Uint8Array) => Buffer.from(b).toString() };
  const said: any[] = [], g: any = { __boot: { url: "http://localhost/game/", width: 1, height: 1, dpr: 1 }, __native: { sys, net }, say: (...x: any[]) => said.push(x.length > 1 ? x : x[0]) };
  runInNewContext("bytes = s => Uint8Array.from(unescape(encodeURIComponent(s)), c => c.charCodeAt(0))", g);
  runInNewContext(bundle, g);
  runInNewContext(`const fails = f => { try { f(); } catch (e) { return e.name + " " + (e.code ?? ""); } return "fine"; };\n(async () => { ${script} })().catch(e => say("broken " + e.stack))`, g);
  for (let turn = 0; turn < 20; turn++) {
    await new Promise(setImmediate);
    for (time++; g.__rt.timers(time);) await new Promise(setImmediate);
  }
  return JSON.parse(JSON.stringify(said));
}

test("a page hears what it posts to itself, each message in a turn of its own", async () => {
  assert.deepEqual(await page(`
    onmessage = e => { say(e.data); Promise.resolve().then(() => say("after " + e.data)); };
    setTimeout(() => say("timer"), 0);
    postMessage(1, "*"); postMessage(2);
    say("posted");`), ["posted", "timer", 1, "after 1", 2, "after 2"]);
  assert.deepEqual(await page(`
    addEventListener("message", ({ data, origin, source, ports, lastEventId, bubbles }) =>
      say([data, origin, source === window, parent === window, ports.length, Object.isFrozen(ports), lastEventId, bubbles]));
    parent.postMessage({ hello: 1 }, "*");`), [[{ hello: 1 }, "http://localhost", true, true, 0, true, "", false]]);
});

test("undefined arrives as it is, and an event made without data has null", async () => {
  assert.deepEqual(await page(`
    const { port1, port2 } = new MessageChannel(), [a, b] = [new BroadcastChannel("x"), new BroadcastChannel("x")];
    window.onmessage = port2.onmessage = b.onmessage = e => say(e.data === undefined);
    postMessage(undefined); port1.postMessage(undefined); a.postMessage(undefined);
    say(new MessageEvent("message", { data: undefined }).data);`), [null, true, true, true]);
});

test("a message goes only to the origin it is meant for", async () => {
  assert.deepEqual(await page(`
    onmessage = e => say(e.data);
    postMessage("own", location.origin); postMessage("path", location.href); postMessage("slash", "/");
    postMessage("other", "https://example.com"); postMessage("options", { targetOrigin: "*" });
    postMessage("other options", { targetOrigin: "https://example.com" }); postMessage("nothing", undefined);
    say(fails(() => postMessage(1, "nonsense")), fails(() => postMessage(1, "")), fails(() => postMessage()));`),
  [["SyntaxError 12", "SyntaxError 12", "TypeError "], "own", "path", "slash", "options", "nothing"]);
});

test("a port keeps what comes until it is asked for", async () => {
  assert.deepEqual(await page(`
    const { port1, port2 } = new MessageChannel();
    port2.addEventListener("message", e => say(e.data, e.origin, e.source));
    port1.postMessage("early");
    setTimeout(() => { say("not yet"); port2.start(); }, 2);`), ["not yet", ["early", "", null]]);
  assert.deepEqual(await page(`
    const { port1, port2 } = new MessageChannel();
    port1.postMessage(1); port1.postMessage(2);
    port2.onmessage = e => { say(e.data, e.target === port2); port2.postMessage("back " + e.data); };
    port1.onmessage = e => say(e.data);`), [[1, true], [2, true], "back 1", "back 2"]);
  // What was sent before one side closed still arrives.
  assert.deepEqual(await page(`
    const { port1, port2 } = new MessageChannel();
    port2.onmessage = e => { say(e.data); port2.close(); };
    port1.postMessage(1); port1.postMessage(2); port1.close(); port1.postMessage(3);`), [1]);
});

test("a port that is handed over goes on where it is received, with what waited for it", async () => {
  assert.deepEqual(await page(`
    const { port1, port2 } = new MessageChannel();
    port2.onmessage = e => say("old " + e.data);
    onmessage = ({ data, ports: [port] }) => {
      say(data.port === port, port !== port2, port instanceof MessagePort);
      port.onmessage = e => { say(e.data); port.postMessage("answer"); };
    };
    port1.onmessage = e => say(e.data);
    port1.postMessage("before");
    postMessage({ port: port2 }, "*", [port2]);
    port1.postMessage("after");
    port2.postMessage("lost");
    say(fails(() => postMessage(1, "*", [port2])));`), ["DataCloneError 25", [true, true, true], "before", "after", "answer", "answer"]);
  assert.deepEqual(await page(`
    const { port1, port2 } = new MessageChannel();
    say(fails(() => port1.postMessage(1, [port1])), fails(() => port1.postMessage(port2)), fails(() => port1.postMessage(1, [port2])), fails(() => new MessagePort()));`),
  [["DataCloneError 25", "DataCloneError 25", "fine", "TypeError "]]);
});

test("a buffer can be handed over instead of copied", async () => {
  assert.deepEqual(await page(`
    const bytes = new Uint8Array([1, 2, 3, 4]), { buffer } = bytes;
    onmessage = ({ data }) => say([...data.part], data.part.buffer === data.buffer, data.part.byteOffset);
    postMessage({ buffer, part: bytes.subarray(1, 3) }, "*", [buffer]);
    say(buffer.byteLength, bytes.length);
    say(fails(() => postMessage(buffer)), fails(() => postMessage(1, "*", [buffer])), fails(() => postMessage(1, "*", [{}])), fails(() => postMessage(1, "*", 5)));
    const kept = new ArrayBuffer(8);
    say(fails(() => postMessage(() => {}, "*", [kept])), fails(() => postMessage(1, "*", [kept, kept])), kept.byteLength);
    say(structuredClone(kept, { transfer: [kept] }).byteLength, kept.byteLength);`),
  [[0, 0], ["DataCloneError 25", "DataCloneError 25", "DataCloneError 25", "TypeError "], ["DataCloneError 25", "DataCloneError 25", 8], [8, 0], [[2, 3], true, 1]]);
});

test("what is handed over is named in a list, and to a window as the third argument or in its options", async () => {
  assert.deepEqual(await page(`
    const [a, b, c, d] = [1, 2, 3, 4].map(size => new ArrayBuffer(size)), { port1 } = new MessageChannel();
    postMessage(1, [a]); postMessage(1, { transfer: [b] }); port1.postMessage(1, new Set([c])); port1.postMessage(1, { transfer: [d] });
    say([a, b, c, d].map(bytes => bytes.byteLength));`), [[1, 0, 0, 0]]);
  // What is neither a list nor options is refused, also when nothing is in it.
  assert.deepEqual(await page(`
    const { port1 } = new MessageChannel();
    for (const v of ["", "abc", 0, null, {}, undefined]) say([
      () => postMessage(1, "*", v), () => postMessage(1, { transfer: v }), () => port1.postMessage(1, { transfer: v }), () => structuredClone(1, { transfer: v }),
      () => port1.postMessage(1, v), () => structuredClone(1, v)].map(f => fails(f).trim()).join());`),
  [...Array(3).fill(Array(6).fill("TypeError").join()), ...Array(2).fill("TypeError,TypeError,TypeError,TypeError,fine,fine"), Array(6).fill("fine").join()]);
});

test("every open channel of a name hears the others, with a value of its own", async () => {
  assert.deepEqual(await page(`
    const [a, b, c, other] = ["x", "x", "x", "y"].map(name => new BroadcastChannel(name));
    for (const [name, channel] of Object.entries({ a, b, c, other })) channel.onmessage = e => say(name, e.data[0]++, e.origin);
    a.postMessage(new Uint8Array([7]));
    c.close();
    say(fails(() => c.postMessage(1)), fails(() => a.postMessage(() => {})));`), [["InvalidStateError 11", "DataCloneError 25"], ["b", 7, "http://localhost"]]);
});

const values = `
  const o = { a: [1, , 3], date: new Date(5), re: /x/gi, set: new Set([1n, NaN]), none: undefined, zero: -0, big: 2n ** 70n };
  o.self = o; o.map = new Map([[o.a, o]]); o["__proto__x"] = 1;
  Object.defineProperty(o, "__proto__", { value: 8, enumerable: true });
  o.boxed = [Object(false), Object("s")]; o.view = new DataView(new ArrayBuffer(8), 2, 4); o.floats = new Float32Array([1.5, -2]);
  o.error = Object.assign(new RangeError("far"), { extra: 1 });
  const check = c => say(c !== o && c.self === c && c.map.get(c.a) === c, 1 in c.a, c.a.length, c.date.getTime(), String(c.re),
    [...c.set].join(), "none" in c, Object.is(c.zero, -0), c.big === o.big, Object.getOwnPropertyDescriptor(c, "__proto__").value, Object.getPrototypeOf(c) === Object.prototype,
    typeof c.boxed[0], c.boxed[1] + "", c.view.byteOffset, c.view.byteLength, [...c.floats], c.error instanceof RangeError, c.error.message, c.error.stack === o.error.stack, "extra" in c.error);`;
const same = [[true, false, 3, 5, "/x/gi", "1,NaN", true, true, true, 8, true, "object", "s", 2, 4, [1.5, -2], true, "far", true, false]];

test("a clone has all a value is made of", async () => {
  assert.deepEqual(await page(`${values} check(structuredClone(o));`), same);
  assert.deepEqual(await page(`${values} check(unpack(pack(o)));`), same, "as text, for the next page");
  assert.deepEqual(await page(`
    class Point { constructor() { this.x = 1; } get y() { return 2; } }
    const p = structuredClone(new Point());
    say(p instanceof Point, p.x, "y" in p, structuredClone({ get read() { return 5; } }).read);
    say([() => {}, Symbol("s"), { f() {} }, window, new Event("x"), new EventTarget(), Promise.resolve(), new WeakMap(), new URL("http://a.b")].map(v => fails(() => structuredClone(v))).join());
    say(fails(() => structuredClone()), fails(() => structuredClone({ get x() { throw new RangeError(); } })));`),
  [[false, 1, false, 5], Array(9).fill("DataCloneError 25").join(), ["TypeError ", "RangeError "]]);
});

test("objects of the platform stay what they are", async () => {
  assert.deepEqual(await page(`
    const { blob, file, gone } = structuredClone({ blob: new Blob(["hi"], { type: "text/plain" }), file: new File(["there"], "a.txt", { lastModified: 7 }), gone: new DOMException("m", "AbortError") });
    say(blob instanceof Blob, blob instanceof File, blob.type, await blob.text(), file instanceof File, file.name, file.lastModified, await file.text(), gone instanceof DOMException, gone.message, gone.name, gone.code);`),
  [[true, false, "text/plain", "hi", true, "a.txt", 7, "there", true, "m", "AbortError", 20]]);
});
