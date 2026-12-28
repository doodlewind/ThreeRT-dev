// What a page is told of the user's languages, of its own memory and of the clipboard, and what its `crypto` does, over a
// stand-in for the host (runtime/crates/system and runtime/crates/net have the host's own tests).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const bundle = (await build({
  stdin: { contents: 'import { installRuntime } from "../../../runtime/js/index.ts"; installRuntime();', resolveDir: import.meta.dirname, loader: "ts" },
  bundle: true, format: "iife", write: false, target: "es2022",
})).outputFiles[0].text;

function page(languages?: string[], memory?: { features: string[]; footprint(): number | null; available(): number | null; collect?(): void }) {
  const sys = {
    now: () => 0, wakeAt() {}, requestFrame() {}, log() {},
    digest(algorithm: string, bytes: Uint8Array, done: (digest: ArrayBuffer) => void) {
      const { buffer } = new Uint8Array(createHash(algorithm.replace("-", "")).update(bytes).digest());
      setTimeout(done, 0, buffer);
    },
    memory,
  };
  const g: any = { __boot: { url: "http://localhost/", width: 1, height: 1, dpr: 1, languages }, __native: { sys } };
  runInNewContext(bundle, g);
  return g;
}

test("the languages are the system's, by the names browsers have for them", () => {
  const of = (...names: string[]) => {
    const { navigator } = page(names);
    assert.equal(navigator.language, navigator.languages[0]);
    assert.ok(Object.isFrozen(navigator.languages) && navigator.languages === navigator.languages);
    return navigator.languages.join();
  };
  assert.equal(of("zh-CN", "en-US"), "zh-CN,en-US");
  // Apple's systems and Android name the script of a language that is written in more than one.
  assert.equal(of("zh-Hans-CN", "zh-Hans", "zh-Hans-US", "en-CN"), "zh-CN,en-CN");
  assert.equal(of("zh-Hant-TW", "zh-Hant-HK", "zh-Hant"), "zh-TW,zh-HK");
  assert.equal(of("sr-Latn-RS", "sr-Cyrl-RS", "es-419", "ja"), "sr-Latn-RS,sr-RS,es-419,ja");
  assert.equal(of("en-US-u-mu-celsius", "de-DE"), "en-US,de-DE");
  assert.equal(of("C", "fr-FR"), "fr-FR");
  assert.equal(of("C"), "en-US");
  assert.equal(page().navigator.language, "en-US");
});

test("a page knows the memory it takes and the memory that is left, where the host counts them", () => {
  let bytes: number | null = 5e9;
  const { ThreeRT } = page(undefined, { features: ["footprint", "gpu", "available"], footprint: () => bytes, available: () => 16e9 - (bytes ?? 0) });
  assert.equal([...ThreeRT.capabilities.memory].join(), "footprint,gpu,available");
  assert.equal(ThreeRT.memory.footprint(), 5e9);
  bytes = 3e9;
  assert.equal(ThreeRT.memory.footprint(), 3e9, "asked each time");
  assert.equal(ThreeRT.memory.available(), 13e9);
  // The renderer's device tells of the GPU, after the system has told of main memory.
  assert.equal(ThreeRT.memory.availableGpu(), null);
  ThreeRT.addMemorySource({ features: ["available-gpu"], availableGpu: () => 8e9 });
  assert.equal([...ThreeRT.capabilities.memory].join(), "footprint,gpu,available,available-gpu");
  assert.deepEqual([ThreeRT.memory.availableGpu(), ThreeRT.memory.available(), ThreeRT.memory.footprint()], [8e9, 13e9, 3e9]);
  bytes = null;
  assert.equal(ThreeRT.memory.footprint(), null);
  let collected = 0;
  const swept = page(undefined, { features: ["footprint"], footprint: () => 1, available: () => null, collect: () => { collected++; } }).ThreeRT;
  swept.memory.collect();
  assert.equal(collected, 1);
  const without = page().ThreeRT;
  without.memory.collect();
  assert.equal(without.capabilities.memory.length, 0);
  assert.equal(without.memory.footprint(), null);
  assert.equal(without.memory.available(), null);
});

test("crypto.subtle has digests, and says so of what it has not", async () => {
  const { crypto, TextEncoder, DOMException } = page();
  const hex = (b: ArrayBuffer) => Buffer.from(b).toString("hex");
  const text = new TextEncoder().encode("abc");
  const want = (name: string) => createHash(name).update("abc").digest("hex");
  for (const [name, node] of [["SHA-1", "sha1"], ["sha-256", "sha256"], [{ name: "SHA-384" }, "sha384"], ["SHA-512", "sha512"]] as const) {
    assert.equal(hex(await crypto.subtle.digest(name, text)), want(node));
  }
  const inside = new TextEncoder().encode("-abc-");
  assert.equal(hex(await crypto.subtle.digest("SHA-256", inside.subarray(1, 4))), want("sha256"), "a view's own bytes only");
  assert.equal(hex(await crypto.subtle.digest("SHA-256", new DataView(inside.buffer, 1, 3))), want("sha256"));
  assert.equal(hex(await crypto.subtle.digest("SHA-256", text.buffer)), want("sha256"));

  const refused = async (call: Promise<unknown>) => call.then(() => "done", (e: any) => (e instanceof DOMException ? "" : "not a DOMException ") + e.name);
  assert.equal(await refused(crypto.subtle.digest("MD5", text)), "NotSupportedError");
  assert.equal(await refused(crypto.subtle.digest({}, text)), "NotSupportedError");
  assert.equal(await refused(crypto.subtle.importKey("raw", text, "HMAC", false, ["sign"])), "NotSupportedError");
  await assert.rejects(crypto.subtle.digest("SHA-256", "abc"), /ArrayBuffer/);
});

test("a page is told whether its text is on the clipboard", async () => {
  const refused = { name: "NotAllowedError" };
  const { navigator, __native, DOMException } = page();
  // A host without a clipboard.
  await assert.rejects(navigator.clipboard.writeText("a"), (e: any) => e instanceof DOMException && e.name === refused.name);
  await assert.rejects(navigator.clipboard.readText(), refused);

  let held: string | null = "";
  let open = true;
  __native.net = { clipboardWrite: (s: string) => open && ((held = s), true), clipboardRead: () => open ? held : null };
  assert.equal(await navigator.clipboard.readText(), "", "an empty one is no failure");
  assert.equal(await navigator.clipboard.writeText("room 7"), undefined);
  assert.equal(await navigator.clipboard.readText(), "room 7");
  await navigator.clipboard.writeText(42);
  assert.equal(held, "42");
  open = false;
  await assert.rejects(navigator.clipboard.writeText("b"), refused);
  await assert.rejects(navigator.clipboard.readText(), refused);
  assert.equal(held, "42");
});
