// The page tests/tsn.rs runs (compiled by tools/tsn/test.ts). `native` is made by the test.
globalThis.log = [];
const kept = [], watchedKept = [], told = [];
const registry = new FinalizationRegistry(held => { told.push(held.told); });

globalThis.page = {
  add: (a, b) => a + b,
  kinds: () => [undefined, null, true, 1.5, "text", {}, Symbol("s"), 10n, [1, 2, 3], () => 1],
  numbers: () => [0, -0, 1, -1, 2 ** 31, -(2 ** 31), 2 ** 32 + 5, 1e300, NaN, Infinity, 0.1],
  strings: () => ["", "plain", "é", "日本語", "😀", "lone \ud800", "a".repeat(40) + "ü"],
  views: () => {
    const bytes = new Uint8Array(32).map((_, i) => i);
    return [new Float32Array([1, 2, 3]).subarray(1), new DataView(bytes.buffer, 4, 8), bytes.buffer, new Uint16Array(bytes.buffer, 2, 3), new BigInt64Array(1), new Uint8Array(0)];
  },
  // An error made here, and one made by native code, both as this side sees them.
  fail: message => { throw new RangeError(message); },
  failPlain: () => { throw "just text"; },
  caught: () => { try { native.fail("from native"); } catch (e) { return [e instanceof Error, e.message, typeof e.stack]; } },
  // native -> page -> native -> page, with an error through all of them
  through: n => n === 0 ? page.fail("the bottom") : native.call(page.through, n - 1),
  order: () => {
    log.push("call");
    Promise.resolve().then(() => { log.push("microtask"); return null; }).then(() => log.push("another"));
    native.call(() => log.push("nested"), 0);
    log.push("end");
  },
  reject: () => { Promise.reject(new Error("nobody listens")); },
  // A WebAssembly module that the build was given (divide.wasm: f(a, b) puts b at a in its memory and returns a / b), and one
  // that it was not.
  wasm: (bytes, other) => {
    const said = run => { try { return run(); } catch (e) { return String(e); } };
    // (As the page's runtime does it: an object of its own.)
    globalThis.WebAssembly = Object.defineProperties({}, Object.getOwnPropertyDescriptors(WebAssembly));
    const { f, m } = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports, before = new Uint32Array(m.buffer);
    const out = [f(12, 4), before[3], said(() => f(8, 0)), said(() => f(65536, 1))];
    m.grow(1);
    out.push(before.length, f(65536, 1), new Uint32Array(m.buffer)[3], WebAssembly.validate(bytes), WebAssembly.validate(other));
    out.push(said(() => new WebAssembly.Module(other)));
    return out;
  },
  // Native objects among many of the page's own, so that every collection finds both.
  churn: n => {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const o = native.make(i);
      kept[i % 50] = { o, text: "item " + i, list: [i, i + 0.5, String(i)] };
      const back = kept[(i * 7) % 50];
      if (back) sum += back.o.id + back.list[0] - Number(back.text.slice(5)) + back.o.bytes[0];
    }
    return sum;
  },
  buffers: n => { let sum = 0; for (let i = 0; i < n; i++) sum += new Uint8Array(native.buffer(1000 + i))[999]; return sum; },
  functions: n => { let sum = 0; for (let i = 0; i < n; i++) sum += native.counter(i)(); return sum; },
  // Every third one is kept, and every third one is taken off the list.
  watch: n => {
    for (let i = 0; i < n; i++) {
      const o = { i };
      registry.register(o, { told: i }, o);
      if (i % 3 === 0) watchedKept.push(o);
      if (i % 3 === 1 && !registry.unregister(o)) return -1;
    }
    return registry.unregister({}) ? -1 : n;
  },
  told: () => { const sum = told.reduce((a, b) => a + b, 0); return [told.length, sum, watchedKept.every((o, i) => o.i === 3 * i)]; },
  // What a bare engine does not have is read from the global object when it runs.
  host: () => [typeof fetch, typeof setTimeout, typeof process, typeof Buffer, typeof Intl],
  now: () => performance.now(),
  sortKeys: o => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)))),
  bound: () => native.add.bind(null, 5)(6) + native.add.apply(null, [1, 2]) + native.add.call(null, 3, 4),
};
