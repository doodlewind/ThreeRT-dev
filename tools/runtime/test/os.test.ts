// ThreeRT.os over a fake `__native.os`: provider gating, JSON parsing, the atlas's cell → UV map,
// image ids adopted as ImageBitmaps, and the page-only fallbacks without a native module.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createOS } from "../../../runtime/js/os.ts";
import { createThreeRTRuntime } from "../../../runtime/js/core/capabilities.ts";
import { installWasm } from "../../../runtime/js/core/wasm.ts";

class FakeBitmap {
  _imageId: number; width: number; height: number;
  constructor(id: number, w: number, h: number) { this._imageId = id; this.width = w; this.height = h; }
  close() {}
}
(globalThis as any).ImageBitmap = FakeBitmap;

function fakeNative(providers: string[]) {
  const calls: string[] = [];
  const native = {
    info: () => JSON.stringify({ platform: "macos", version: "26.6", providers }),
    apps: (cb: (j: string) => void) => {
      calls.push("apps");
      cb(JSON.stringify([
        { id: "com.b", name: "Beta", path: "/Applications/Beta.app", bundleId: "com.b", version: "1", category: null, system: false },
        { id: "com.a", name: "Alpha", path: "/System/Applications/Alpha.app", bundleId: "com.a", version: "2", category: "public.app-category.utilities", system: true },
      ]));
    },
    running: () => "[]",
    dock: () => JSON.stringify([{ id: "com.a", name: "Alpha", path: "/x", bundleId: "com.a", version: null, category: null, system: true }]),
    icons: (sources: string, cell: number, cols: number, cb: (id: number, w: number, h: number, missing: string) => void) => {
      calls.push(`icons ${sources} ${cell} ${cols}`);
      const n = JSON.parse(sources).length;
      cb(7, cols * cell, Math.ceil(n / cols) * cell, JSON.stringify(sources.includes("nope") ? [n - 1] : []));
    },
    image: (_p: string, _m: number, cb: (id: number, w: number, h: number) => void) => cb(0, 0, 0),
    wallpaper: () => JSON.stringify({ path: null, fill: [0.1, 0.2, 0.3] }),
    appearance: () => JSON.stringify({ dark: true, accent: [1, 0, 0] }),
    screens: () => JSON.stringify([{ x: 0, y: 0, width: 1512, height: 982, scale: 2, maxFps: 120, edr: 16, name: "Built-in", safeTop: 32 }]),
    windows: () => "[]",
    idleSeconds: () => 42,
    power: () => JSON.stringify({ battery: 0.5 }),
    sounds: () => JSON.stringify(["Glass", "finder/empty trash"]),
    playSound: (name: string, v: number) => { calls.push(`play ${name} ${v}`); return true; },
    desktopItems: () => "[]",
    user: () => JSON.stringify({ name: "me", fullName: "Me" }),
    captureAccess: (prompt: boolean) => { calls.push(`access ${prompt}`); return false; },
    capture: (_s: string, _m: number, cb: (id: number, w: number, h: number) => void) => cb(0, 0, 0),
  };
  return { native: native as unknown as NativeOS, calls };
}

describe("ThreeRT.os", () => {
  it("lists apps sorted by name, cached, with a system filter", async () => {
    const { native, calls } = fakeNative(["apps"]);
    const os = createOS(native);
    assert.deepEqual((await os.apps()).map((a) => a.name), ["Alpha", "Beta"]);
    assert.deepEqual((await os.apps({ includeSystem: false })).map((a) => a.name), ["Beta"]);
    assert.equal(calls.filter((c) => c === "apps").length, 1);
  });

  it("gates every call on the providers the host reports", async () => {
    const { native, calls } = fakeNative(["apps"]);
    const os = createOS(native);
    assert.equal(os.has("icons"), false);
    await assert.rejects(os.iconAtlas(["app:com.a"]), /not available on macos/);
    assert.equal(os.playSound("Glass"), false);
    assert.equal(os.idleSeconds(), 0);
    assert.deepEqual(os.dock(), []);
    assert.equal(os.captureAccess({ prompt: true }), false);
    assert.equal(await os.capture(), null);
    assert.ok(!calls.some((c) => c.startsWith("play") || c.startsWith("access")));
  });

  it("builds an atlas: app records become app: sources, cells map to UVs, misses are reported", async () => {
    const { native, calls } = fakeNative(["apps", "icons"]);
    const os = createOS(native);
    const apps = await os.apps();
    const atlas = await os.iconAtlas([...apps, "type:pdf", "symbol:nope"], { size: 100, cols: 2 });
    assert.match(calls.at(-1)!, /^icons \["app:com.a","app:com.b","type:pdf","symbol:nope"\] 100 2$/);
    assert.equal(atlas.cols, 2);
    assert.equal(atlas.rows, 2);
    assert.equal((atlas.image as unknown as FakeBitmap)._imageId, 7);
    assert.deepEqual(atlas.uv(3), [0.5, 0.5, 1, 1]);
    assert.deepEqual([...atlas.missing], [3]);
  });

  it("icon() rejects a source that could not be drawn", async () => {
    const os = createOS(fakeNative(["icons"]).native);
    await assert.rejects(os.icon("symbol:nope"), /no icon/);
    assert.equal((await os.icon("app:com.a")).width, 128);
  });

  it("parses state calls and clamps the sound volume", () => {
    const { native, calls } = fakeNative(["appearance", "screens", "idleSeconds", "power", "sounds", "playSound", "wallpaper"]);
    const os = createOS(native);
    const a = os.appearance();
    assert.equal(a.dark, true);
    assert.deepEqual(a.accent, [1, 0, 0]);
    assert.equal(a.reduceMotion, false); // default filled in
    assert.equal(os.screens()[0].edr, 16);
    assert.equal(os.idleSeconds(), 42);
    assert.deepEqual(os.power(), { battery: 0.5, charging: false, lowPower: false, thermal: 0 });
    assert.deepEqual(os.sounds(), ["Glass", "finder/empty trash"]);
    assert.equal(os.playSound("Glass", { volume: 3 }), true);
    assert.equal(calls.at(-1), "play Glass 1");
  });

  it("wallpaper without a picture still reports its fill colour", async () => {
    const os = createOS(fakeNative(["wallpaper", "image"]).native);
    assert.deepEqual(await os.wallpaper(), { path: null, fill: [0.1, 0.2, 0.3], image: null });
  });

  it("works with no native module at all (web / Electron): no providers, page-only answers", async () => {
    const os = createOS(undefined);
    assert.equal(os.platform, "web");
    assert.deepEqual(await os.apps(), []);
    assert.equal(os.has("icons"), false);
    assert.equal(os.appearance().dark, false);
    assert.equal(await os.wallpaper(), null);
  });

  it("shows up in the capability snapshot once mounted", () => {
    const rt = createThreeRTRuntime("macos") as any;
    assert.deepEqual(rt.capabilities.os, []);
    Object.defineProperty(rt, "os", { value: createOS(fakeNative(["apps", "icons"]).native) });
    assert.deepEqual(rt.capabilities.os, ["apps", "icons"]);
  });
});

describe("WebAssembly promise APIs", () => {
  it("settle without a run loop (synchronous compile under the promise)", async () => {
    const g = globalThis as any, engine = g.WebAssembly;
    try {
      installWasm();
      const W = g.WebAssembly;
      assert.notEqual(W, engine);
      assert.equal(engine.Module, W.Module);
      const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
      const { module, instance } = await W.instantiate(bytes, {});
      assert.ok(module instanceof W.Module);
      assert.ok(instance instanceof W.Instance);
      assert.ok((await W.instantiate(module, {})) instanceof W.Instance);
      await assert.rejects(W.compile(new Uint8Array([1, 2, 3])));
    } finally { g.WebAssembly = engine; }
  });

  it("give a host that asks for them the modules that are loaded, whatever they came as", async () => {
    const g = globalThis as any, engine = g.WebAssembly, native = g.__native, kept: string[] = [], said: string[] = [];
    const module = (name: number) => Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 0, 2, 1, name);
    g.__native = { sys: {
      recordWasm(b: Uint8Array) { assert.ok(b instanceof Uint8Array); if (b[11] === 0x65) throw "disk full"; kept.push(String.fromCharCode(b[11])); return b[11] === 0x61 ? "a.wasm" : null; },
      log: (level: string, text: string) => said.push(`${level}: ${text}`),
    } };
    try {
      installWasm();
      const W = g.WebAssembly, inside = new Uint8Array(40);
      inside.set(module(0x62), 5);
      const a = new W.Module(module(0x61));
      assert.ok(a instanceof W.Module && a instanceof engine.Module);
      assert.ok((await W.instantiate(a)) instanceof W.Instance);
      await W.instantiate(new Uint8Array(inside.buffer, 5, 12));
      await W.compileStreaming({ arrayBuffer: async () => module(0x63).buffer });
      assert.equal(W.validate(module(0x64)), true);
      // What the engine refuses is not kept, and what the host cannot keep is played.
      assert.equal(W.validate(new Uint8Array(3)), false);
      assert.throws(() => new W.Module(new Uint8Array(3)), engine.CompileError);
      assert.ok(new W.Module(module(0x65)));
      assert.deepEqual(kept, ["a", "b", "c", "d"]);
      assert.deepEqual(said, ["info: WebAssembly module kept: a.wasm", "error: WebAssembly module not kept: disk full"]);
    } finally { g.WebAssembly = engine; g.__native = native; }
  });
});
