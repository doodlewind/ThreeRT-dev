// localStorage in the native runtime, over a stand-in for the host's file (runtime/crates/saves has the file's tests).
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const bundle = (await build({
  stdin: { contents: 'import { installRuntime } from "../../../runtime/js/index.ts"; installRuntime();', resolveDir: import.meta.dirname, loader: "ts" },
  bundle: true, format: "iife", write: false, target: "es2022",
})).outputFiles[0].text;

function page(file?: { text: string | null; writes?: number; read?: () => string | null; write?: (s: string) => void }) {
  const log: string[] = [];
  const sys: any = { now: () => 0, wakeAt() {}, requestFrame() {}, log: (_: string, m: string) => log.push(m), locale: () => "en-US", randomBytes: (a: any) => a };
  if (file) {
    sys.storageGet = file.read ?? (() => file.text);
    sys.storageSet = file.write ?? ((s: string) => { file.text = s; file.writes = (file.writes ?? 0) + 1; });
  }
  const g: any = { __boot: { url: "http://localhost/", width: 1, height: 1, dpr: 1 }, __native: { sys } };
  runInNewContext(bundle, g);
  return { g, store: g.localStorage, log };
}
const task = () => new Promise((r) => setTimeout(r, 0));

test("what a page keeps is there on the next visit, written once for a task", async () => {
  const file = { text: null as string | null, writes: 0 };
  const { store } = page(file);
  store.setItem("a", 1); store.b = "two"; store.setItem("__proto__", "x"); store.setItem("gone", ""); delete store.gone;
  assert.equal(file.writes, 0);
  await task();
  assert.equal(file.writes, 1);
  store.setItem("a", "1");
  await task();
  assert.equal(file.writes, 1, "nothing changed");
  const next = page(file).store;
  assert.deepEqual([next.a, next.getItem("b"), next.getItem("__proto__"), next.getItem("gone"), next.length], ["1", "two", "x", null, 3]);
  next.clear();
  await task();
  assert.equal(page(file).store.length, 0);
});

test("its items are its properties, as in a browser", () => {
  const { g, store } = page({ text: '{"game:one":"1","game:two":"2","other":"3"}' });
  for (const key of Object.keys(store).filter((k) => k.startsWith("game:"))) store.removeItem(key);
  assert.deepEqual(Object.entries(store), [["other", "3"]]);
  assert.equal("other" in store, true);
  assert.equal("game:one" in store, false);
  assert.equal(store.nothing, undefined);
  assert.equal(JSON.stringify(store), '{"other":"3"}');
  store.setItem("length", "kept");
  assert.deepEqual([store.length, store.getItem("length"), store.key(0), store.key(9)], [2, "kept", "other", null]);
  assert.equal(store instanceof g.Storage, true);
  assert.equal(String(store), "[object Storage]");
});

test("more than a browser keeps is refused, and what was there stays", async () => {
  const file = { text: null as string | null };
  const { store } = page(file);
  const half = "x".repeat(2.5 * 1024 * 1024 - 1);
  store.a = half; store.b = half;
  assert.throws(() => store.setItem("a", half + "yy"), (e: any) => e.name === "QuotaExceededError");
  assert.throws(() => { store.c = "z"; }, (e: any) => e.name === "QuotaExceededError");
  assert.equal(store.a.length, half.length);
  store.removeItem("b");
  store.c = "z";
  await task();
  assert.equal(page(file).store.c, "z");
});

test("a file that cannot be read is said, and not written over", async () => {
  for (const file of [{ text: "{broken", writes: 0 }, { text: null, writes: 0, read: () => { throw new Error("denied"); } }]) {
    const { g, store, log } = page(file);
    assert.match(log.join(), /localStorage is not kept/);
    assert.deepEqual([...g.ThreeRT.capabilities.storage], ["local"]);
    store.a = "1";
    await task();
    assert.deepEqual([store.a, file.writes], ["1", 0]);
  }
});

test("a write that fails is said", async () => {
  const { store, log } = page({ text: null, write: () => { throw new Error("disk full"); } });
  store.a = "1";
  await task();
  assert.match(log.join(), /not kept: .*disk full/);
});

test("the capability says whether it lasts", () => {
  assert.deepEqual([...page({ text: null }).g.ThreeRT.capabilities.storage], ["local", "persistent"]);
  const { g, store } = page();
  assert.deepEqual([...g.ThreeRT.capabilities.storage], ["local"]);
  store.a = "1";
  assert.equal(store.a, "1");
  assert.equal(g.sessionStorage.length, 0);
});
