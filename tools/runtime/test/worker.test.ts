// A page and its workers (runtime/js/worker.ts), each in a context of its own. What the crate runtime/crates/worker does
// between them is done here in its place: it takes text and buffers from one to the other, in turns of their own.
// (A worker cannot wait for an answer here, where all are on one thread. The crate has a test for that.)
import assert from "node:assert/strict";
import { randomFillSync } from "node:crypto";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { build } from "esbuild";
import { workerRuntime } from "../../worker-runtime.ts";

const bundle = (await build({
  stdin: { contents: 'import { installRuntime } from "../../../runtime/js/index.ts"; installRuntime();', resolveDir: import.meta.dirname, loader: "ts" },
  bundle: true, format: "iife", write: false, target: "es2022", define: await workerRuntime(),
})).outputFiles[0].text;

type Hears = (text?: string, buffers?: ArrayBuffer[]) => void;

/** What the scripts of a page and of its workers `say` until nothing is left to do. `files` are packaged beside the page, or
 *  given to the page by the `shell` of an app, which `says` what it is asked for. */
async function run(script: string, files: Record<string, string> = {}, shell?: { features?: string[]; asked: string[] }) {
  let time = 0;
  const said: any[] = [], threads = new Set<any>(), turns: (() => void)[] = [];
  const start = (runtime: string, boot: any, owner?: any) => {
    const thread: any = { closed: false }, g: any = createContext({ __boot: boot, say: (...x: any[]) => said.push(x.length > 1 ? x : x[0]) });
    thread.bytes = (from: ArrayLike<number>) => runInContext("a => Uint8Array.from(a)", g)(from);
    const bytes = (text: string) => thread.bytes(Buffer.from(text));
    // A buffer that arrives is of the context where it does. What has ended hears nothing more.
    const to = (there: any, hears: () => Hears) => (text: string, buffers: ArrayBuffer[]) => {
      const copies = Array.from(buffers, (buffer) => new Uint8Array(buffer).slice());
      turns.push(() => {
        if (there.closed) return;
        hears()(text, copies.map(copy => there.bytes(copy).buffer));
      });
    };
    const workers: any[] = [];
    const sys = {
      now: () => time, wakeAt() {}, requestFrame() {}, log() {}, randomBytes: (into: Uint8Array) => randomFillSync(into),
      ...(!shell && { files: Object.fromEntries(Object.keys(files).map(path => [path, [path, "text/javascript"]])), readAsset: (path: string) => bytes(files[path]) }),
      evaluate(source: string, url: string) { try { runInContext(source, g, { filename: url }); } catch (e) { return [e]; } },
    };
    let answer: any;
    const net = {
      setHandler(f: any) { answer = f; }, dispatch: (...a: any[]) => answer(...a), features: shell ? shell.features : [], fetchAbort() {},
      fetch(id: number, method: string, url: string) {
        const text = files[new URL(url).pathname];
        shell!.asked.push(`${owner ? "worker" : "page"} ${method} ${url}`);
        turns.push(() => {
          if (url.includes("broken")) { answer(3, id, "The shell has no answer"); return; }
          answer(1, id, text === undefined ? 404 : 200, "", ["content-type", "text/plain"], url, false, false);
          answer(2, id, bytes(text ?? "").buffer);
        });
      },
    };
    g.__native = {
      sys, net: { ...net, utf8Encode: bytes, utf8Decode: (b: Uint8Array) => Buffer.from(b).toString() }, owner,
      workers: {
        cores: 4,
        start(own: string | null, boot: string, hears: Hears) {
          let post: any;
          const worker = start(own ?? runtime, JSON.parse(boot), {
            answer: () => null,
            post: (text: string, buffers: ArrayBuffer[]) => { if (!worker.stopped) post(text, buffers); },
            close() { worker.closed = true; turns.push(() => { if (!thread.closed && !worker.stopped) hears(); }); },
          });
          post = to(thread, () => (text, buffers) => { if (!worker.stopped) hears(text, buffers); });
          return workers.push(worker);
        },
        post: (id: number, text: string, buffers: ArrayBuffer[]) => to(workers[id - 1], () => workers[id - 1].g.__rt.receive)(text, buffers),
        answer() {},
        stop(id: number) { workers[id - 1].stopped = workers[id - 1].closed = true; },
      },
    };
    thread.g = g;
    threads.add(thread);
    runInContext(runtime, g);
    return thread;
  };
  const page = start(bundle, { url: "http://localhost/game/", width: 1, height: 1, dpr: 1 });
  // The player of an app takes this away before the game begins (android/runtime/player.ts).
  delete page.g.__boot;
  page.g.wait = () => new Promise(done => { let left = 6; const turn = () => left-- ? page.g.setTimeout(turn, 0) : done(undefined); turn(); });
  runInContext(`const made = source => new Worker(URL.createObjectURL(new Blob([source]))), next = w => new Promise(r => w.onmessage = e => r(e.data));
    (async () => { ${script} })().catch(e => say("broken " + e.stack))`, page.g);
  for (let turn = 0; turn < 60; turn++) {
    await new Promise(setImmediate);
    // (The promises of one message are done before the next one.)
    for (const deliver of turns.splice(0)) { deliver(); await new Promise(setImmediate); }
    time++;
    for (const { closed, g } of threads) if (!closed) g.__rt.timers(time);
  }
  return JSON.parse(JSON.stringify(said));
}

test("a worker has what it needs of a page, and no window", async () => {
  assert.deepEqual(await run(`
    const w = new Worker("solver.js?a=1", { name: "solver" });
    w.onmessage = e => say(...e.data, e.isTrusted, e.origin, e.target === w);`, {
    "/game/solver.js": `postMessage([typeof window, typeof document, self === globalThis, self instanceof DedicatedWorkerGlobalScope, name, location.search,
      navigator.hardwareConcurrency, [setTimeout, fetch, structuredClone, URL, TextDecoder, MessageChannel, Worker].every(f => typeof f === "function")])`,
  }), [["undefined", "undefined", true, true, "solver", "?a=1", 4, true, true, "", true]]);
});

test("messages arrive in order, also those from before the script was there", async () => {
  assert.deepEqual(await run(`
    const w = made('let n = 0; onmessage = ({ data }) => { postMessage([++n, data]); Promise.resolve().then(() => postMessage("after " + n)); }; postMessage("ready");');
    w.addEventListener("message", e => say(e.data));
    w.postMessage("a"); w.postMessage({ b: new Map([[1, new Date(0)]]), c: [undefined, NaN, 1n].map(String) });`),
  ["ready", [1, "a"], "after 1", [2, { b: {}, c: ["undefined", "NaN", "1"] }], "after 2"]);
});

test("a buffer that is handed over is gone here, and one that is not is copied", async () => {
  assert.deepEqual(await run(`
    const w = made('onmessage = ({ data: { a, b } }) => { a[0] += 1; b[1] = 9; postMessage(a, [a.buffer]); say(a.length); postMessage(b); };');
    const a = new Float32Array([1, 2]), b = new Uint8Array([1, 2, 3]);
    w.onmessage = e => say(e.data.constructor === (e.data.length === 2 ? Float32Array : Uint8Array), [...e.data]);
    w.postMessage({ a, b }, { transfer: [a.buffer] });
    say(a.length, [...b]);`), [[0, [1, 2, 3]], 0, [true, [2, 2]], [true, [1, 9, 3]]]);
});

test("the pixels of a picture arrive as such", async () => {
  assert.deepEqual(await run(`
    const w = made('onmessage = ({ data }) => { data.data[1]++; postMessage([data, data instanceof ImageData, String(data)]); }');
    w.postMessage(new ImageData(new Uint8ClampedArray([1, 2, 3, 4, 5, 6, 7, 8]), 2));
    const [image, ...rest] = await next(w);
    say(...rest, image instanceof ImageData, image.width, image.height, [...image.data]);`), [[true, "[object ImageData]", true, 2, 1, [1, 3, 3, 4, 5, 6, 7, 8]]]);
});

test("a script that cannot be had is an error event, and not one of the constructor", async () => {
  assert.deepEqual(await run(`
    for (const address of ["missing.js", "https://example.com/w.js"]) {
      const w = new Worker(address);
      w.onerror = e => say([address, e.type, e.message === undefined]);
      w.postMessage("nobody reads it");
    }
    const fails = f => { try { f(); return "fine"; } catch (e) { return e.name; } }, again = { toString: () => String(new Worker(again)) };
    say([() => new Worker(), () => new Worker("http://["), () => new Worker("a.js", { type: "sort" }), () => new Worker(again)].map(fails));`),
  [["TypeError", "SyntaxError", "TypeError", "RangeError"], ["https://example.com/w.js", "error", true], ["missing.js", "error", true]]);
});

test("an error goes to the worker first, and then to the page with its place", async () => {
  const files = {
    "/game/top.js": "\n  throw new TypeError('at once');", "/game/late.js": "setTimeout(() => {\n\nthrow new Error('later'); }, 0);", "/game/broken.js": "let = ;",
    "/game/settled.js": `onerror = (message, url, line, column, error) => { postMessage([message, error]); return true; }; throw "text";`,
    "/game/again.js": "self.addEventListener('error', () => { throw new Error('second'); }); onmessage = () => { throw new Error('first'); };",
  };
  assert.deepEqual(await run(`
    onerror = (message, url, line, column, error) => say("page", message, url, line);
    for (const name of ["top", "late", "broken", "settled", "again"]) {
      const w = new Worker(name + ".js");
      w.onmessage = e => say(name, e.data);
      w.onerror = e => { if (name !== "late") { e.preventDefault(); say(name, e.message, name === "broken" || e.filename + ":" + e.lineno, e.error); } };
      w.postMessage(0);
      await wait();
    }`, files), [
    ["top", "TypeError: at once", "http://localhost/game/top.js:2", null],
    ["page", "later", "http://localhost/game/late.js", 3],
    ["broken", "SyntaxError: Unexpected token ';'", true, null],
    ["settled", ["text", "text"]],
    ["again", "second", "http://localhost/game/again.js:1", null], ["again", "first", "http://localhost/game/again.js:1", null],
  ]);
});

test("nothing arrives from a worker that was stopped, nor at one that has closed", async () => {
  assert.deepEqual(await run(`
    const w = made('setInterval(() => postMessage("tick"), 0)');
    await next(w);
    w.onmessage = () => say("too late");
    w.terminate(); w.terminate(); w.postMessage(1);
    const own = made('onmessage = e => { postMessage(e.data); close(); postMessage("the last"); setTimeout(() => postMessage("never"), 0); }');
    own.onmessage = e => say(e.data);
    own.postMessage(1); own.postMessage(2);
    await wait();
    own.postMessage(3); own.terminate();`), [1, "the last"]);
});

test("a port joins two threads, also two workers", async () => {
  const echo = "onmessage = ({ ports: [port], data }) => { port.onmessage = e => port.postMessage(data + e.data); port.postMessage(data); }";
  assert.deepEqual(await run(`
    const { port1, port2 } = new MessageChannel(), w = made(${JSON.stringify(echo)});
    port2.postMessage("waits ");
    w.postMessage("from the worker: ", [port2]);
    port1.onmessage = e => say(e.data);
    port1.postMessage(1);`), ["waits ", "from the worker: ", "from the worker: 1"]);
  // The page has brought them together and is not asked again.
  assert.deepEqual(await run(`
    const { port1, port2 } = new MessageChannel(), a = made(${JSON.stringify(echo)}), b = made('onmessage = ({ ports: [port] }) => { port.onmessage = e => postMessage(e.data); port.postMessage("b"); }');
    a.postMessage("a hears ", [port1]); b.postMessage(0, [port2]);
    b.onmessage = e => say(e.data);`), ["a hears ", "a hears b"]);
});

test("a channel by name reaches every thread but the one that speaks", async () => {
  assert.deepEqual(await run(`
    const source = 'const c = new BroadcastChannel("all"); c.onmessage = e => { if (e.data === "who?") c.postMessage(name); }; postMessage(0)';
    const url = URL.createObjectURL(new Blob([source])), c = new BroadcastChannel("all"), heard = [];
    await Promise.all(["a", "b"].map(name => next(new Worker(url, { name }))));
    c.onmessage = e => heard.push(e.data);
    c.postMessage("who?");
    await wait();
    say(heard.sort());`), [["a", "b"]]);
});

test("a worker loads scripts, a module may wait at its top level, and either may start another worker", async () => {
  assert.deepEqual(await run(`
    say(await next(new Worker("classic.js")));
    say(await next(new Worker("module.js", { type: "module" })));`, {
    "/game/classic.js": `
      importScripts("lib/a.js", "/game/lib/b.js");
      let failed; try { importScripts("none.js"); } catch (e) { failed = e.name; }
      const w = new Worker("lib/inner.js"); w.onmessage = e => postMessage([shared, twice(4), failed, e.data]);`,
    "/game/lib/a.js": "const shared = 'a constant'; let count = 2;", "/game/lib/b.js": "function twice(n) { return n * count; }",
    "/game/lib/inner.js": "postMessage(location.pathname)",
    "/game/module.js": "const wait = await new Promise(r => setTimeout(() => r('waited'), 0)); postMessage([wait, new URL('x.bin', import.meta.url).href, typeof shared]);",
  }), [["a constant", 8, "NetworkError", "/game/lib/inner.js"], ["waited", "http://localhost/game/x.bin", "undefined"]]);
});

test("in an app a worker has the page's files from the page, and the network from its host", async () => {
  const script = `const w = new Worker("solver.js"); w.onmessage = e => say(...e.data); w.postMessage(0);`;
  const files = {
    "/game/solver.js": `onmessage = async () => {
      const got = async (...a) => { try { const r = await fetch(...a); return [r.status, await r.text()]; } catch (e) { return e.message; } };
      const w = new Worker("inner.js"); w.onmessage = e => postMessage([e.data]);
      postMessage([await got("table.txt"), await got("none.txt"), await got("broken.txt"), await got("https://example.com/far.txt", { method: "POST", body: "x" }), typeof WebSocket]);
    }`,
    "/game/inner.js": "fetch('table.txt').then(r => r.text()).then(postMessage)",
    "/game/table.txt": "a table", "/far.txt": "from far",
  };
  for (const features of [["fetch"], undefined]) {
    const asked: string[] = [], said = await run(script, files, { features, asked });
    assert.deepEqual(said.sort(), [[[200, "a table"], [404, ""], "Failed to fetch", [200, "from far"], features ? "function" : "undefined"], "a table"].sort());
    assert.deepEqual(asked.filter(one => !one.startsWith("page GET http://localhost/game/")), [`${features ? "worker" : "page"} POST https://example.com/far.txt`]);
  }
});

test("a blob has an address where it was made, until that is given up", async () => {
  assert.deepEqual(await run(`
    const url = URL.createObjectURL(new Blob(["hello"], { type: "text/plain" })), got = async url => { try { const r = await fetch(url); return [await r.text(), r.headers.get("content-type")]; } catch (e) { return e.name; } };
    say(url.startsWith("blob:http://localhost/"), new URL(url).origin, await got(url + "#part"));
    URL.revokeObjectURL(url);
    say(await got(url));`), [[true, "http://localhost", ["hello", "text/plain"]], "TypeError"]);
});
