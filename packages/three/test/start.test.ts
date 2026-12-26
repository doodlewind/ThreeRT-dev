import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { estimate, learn, start, weigh, type StartOptions, type Why } from "../src/start.ts";

const G = 2 ** 30;

test("a budget is on the careful side, on phones most of all", () => {
  // Safari on an iPhone 17 Pro Max ends a page at 2 GiB, and tells no memory.
  assert.equal(estimate({ handheld: true }), G);
  assert.equal(estimate({ handheld: true, memory: 16 }), G);
  assert.equal(estimate({ handheld: true, memory: 2 }), G / 2);
  assert.equal(estimate({ handheld: false }), 4 * G);
  assert.equal(estimate({ handheld: false, memory: 32 }), 16 * G);
});

test("a run whose tab is gone was ended, and what it took is too much", () => {
  const now = 1e12, was = { runs: { a: 4 * G, b: 2 * G } };
  assert.deepEqual(learn(was, new Set(["a", "b"]), now, G), was);
  const past = learn(was, new Set(["a"]), now, G);
  assert.deepEqual([past.runs, past.under], [{ a: 4 * G }, 2 * G]);
  // For a day, and not longer. Where nothing smaller is left, for some minutes.
  assert.equal(learn(past, new Set(["a"]), now + 1e7, G).under, 2 * G);
  assert.equal(learn(past, new Set(["a"]), now + 1e8, G).under, undefined);
  const last = learn({ runs: { b: G } }, new Set(), now, G);
  assert.equal(last.under, G);
  assert.equal(learn(last, new Set(), now + 1e6, G).under, undefined);
});

test("textures weigh what their formats say", () => {
  assert.equal(weigh({ size: [1024, 512], format: "rgba8unorm-srgb" }), 2 ** 21);
  assert.equal(weigh({ size: { width: 4, height: 4 }, format: "rgba16float", mipLevelCount: 3 }), 8 * 21);
  assert.equal(weigh({ size: [4096, 4096, 6], format: "bc7-rgba-unorm" }), 6 * 2 ** 24);
  assert.equal(weigh({ size: [8, 8], format: "bc4-r-unorm", mipLevelCount: 4 }), 8 * 7);
  assert.equal(weigh({ size: [8, 8], format: "astc-8x8-unorm" }), 16);
  assert.equal(weigh({ size: [4, 4, 4], format: "r32float", dimension: "3d", mipLevelCount: 2 }), 4 * 72);
  assert.equal(weigh({ size: [10, 10], format: "depth24plus", sampleCount: 4 }), 1600);
  assert.equal(weigh({ size: [10, 10], format: "etc2-rgb8unorm" }), 8 * 9);
});

interface Test { memory: number; name: string }
const levels: [Test, ...Test[]] = [{ memory: 8 * G, name: "fine" }, { memory: 3 * G, name: "coarse" }, { memory: 0.9 * G, name: "small" }];
/** A browser with one page after the other in it: `tab` starts one, and says how to leave it or to end it. */
function browser(device: { phone?: boolean; tablet?: boolean; memory?: number; features?: string[]; gpu?: boolean; host?: object }) {
  const kept = new Map<string, string>(), held = new Set<string>(), g = globalThis as any;
  const set = (name: string, value: unknown) => Object.defineProperty(g, name, { value, configurable: true, writable: true });
  return {
    async tab(o: Partial<StartOptions<Test>> = {}) {
      const mine: string[] = [], on: Record<string, () => void> = {}, said: { level?: string; budget?: number; why?: Why; again: number; destroyed: number } = { again: 0, destroyed: 0 };
      let lose = (_: { reason: string; message: string }) => {}, gpu: any;
      class Adapter {
        features = new Set(device.features ?? []);
        async requestDevice() {
          return gpu = { lost: new Promise(r => { lose = r; }), addEventListener() {}, destroy() { said.destroyed++; }, createTexture: () => ({ destroy() {} }), createBuffer: () => ({ destroy() {} }) };
        }
      }
      const adapter = new Adapter();
      set("ThreeRT", device.host);
      set("location", { reload() { said.again++; } });
      set("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
      set("matchMedia", (q: string) => ({ matches: q.startsWith("(any") && device.tablet || q.includes("coarse") === !!device.phone }));
      set("document", { visibilityState: "visible", addEventListener: (n: string, f: () => void) => { on[n] = f; } });
      set("addEventListener", (n: string, f: () => void) => { on[n] = f; });
      set("navigator", {
        gpu: device.gpu === false ? undefined : { requestAdapter: async () => adapter }, deviceMemory: device.memory,
        locks: { query: async () => ({ held: [...held].map(name => ({ name })) }), request: (name: string, f: () => void) => { held.add(name); mine.push(name); f(); return new Promise(() => {}); } },
      });
      await start({ id: "page", levels, run: (level, { budget }) => { said.level = level.name; said.budget = budget; return adapter.requestDevice(); }, instead: why => { said.why = why; }, ...o });
      const end = () => mine.forEach(n => held.delete(n));
      return { said, gpu, end, leave() { on.pagehide?.(); end(); }, async lose(reason: string) { lose({ reason, message: "" }); await new Promise(r => setTimeout(r)); },
        hide() { g.document.visibilityState = "hidden"; on.visibilitychange!(); } };
    },
  };
}

test("a page gets the finest level that fits the device", async () => {
  const level = async (device: Parameters<typeof browser>[0], o = {}) => { const { said } = await browser(device).tab(o); return said.level ?? said.why; };
  assert.equal(await level({ memory: 32 }), "fine");
  assert.equal(await level({}), "coarse");
  assert.equal(await level({ phone: true }), "small");
  assert.equal(await level({ phone: true, memory: 2 }), "memory");
  // With a trackpad its main pointer is a fine one. It is still a tablet.
  assert.equal(await level({ tablet: true }), "small");
  assert.equal(await level({ tablet: true, memory: 16 }), "fine");
  assert.equal(await level({ gpu: false }), "webgpu");
  assert.equal(await level({}, { features: ["texture-compression-bc"] }), "features");
  assert.equal(await level({ features: ["texture-compression-bc"] }, { features: ["texture-compression-bc"] }), "coarse");
  assert.equal(await level({ phone: true }, { budget: 4 * G }), "coarse");
});

test("a host of ThreeRT's is asked what is left", async () => {
  const host = (available: number | null, availableGpu: number | null) => ({ host: { platform: "windows" }, memory: { available: () => available, availableGpu: () => availableGpu } });
  const level = async (h: object) => { const { said } = await browser({ host: h }).tab(); return said.level ?? said.why; };
  assert.equal(await level(host(20 * G, 9 * G)), "fine");
  assert.equal(await level(host(20 * G, 5 * G)), "coarse");
  assert.equal(await level(host(2 * G, null)), "small");
  assert.equal(await level(host(G / 2, null)), "memory");
  assert.equal(await level(host(null, null)), "coarse");
});

test("a page that the browser ends comes back one level lower, until nothing is left", async () => {
  const computer = browser({ memory: 32 }), seen: (string | undefined)[] = [];
  for (let k = 0; k < 4; k++) {
    const { said, end } = await computer.tab();
    seen.push(said.level ?? said.why);
    end();
  }
  assert.deepEqual(seen, ["fine", "coarse", "small", "ended"]);
});

test("what somebody asked for is tried once", async () => {
  const phone = browser({ phone: true }), first = await phone.tab({ budget: Infinity });
  first.end();
  assert.deepEqual([first.said.level, (await phone.tab({ budget: Infinity })).said.level], ["fine", "small"]);
});

test("a page that makes too much starts one level lower before the browser ends it", async () => {
  const phone = browser({ memory: 8 }), page = await phone.tab();
  const make = (gib: number) => page.gpu.createBuffer({ size: gib * G });
  const one = make(2);
  one.destroy();
  one.destroy();
  make(2);
  assert.deepEqual([(globalThis as any).ThreeRT.memory.held(), page.said.again], [2 * G, 0]);
  page.gpu.createTexture({ size: [16384, 16384, 3], format: "rgba8unorm" });
  assert.deepEqual([page.said.again, page.said.destroyed, page.said.why], [1, 1, undefined]);
  page.leave();
  assert.equal((await phone.tab()).said.level, "small");
});

test("a page that is left, hidden or open twice was not ended", async () => {
  const computer = browser({});
  (await computer.tab()).leave();
  const one = await computer.tab(), two = await computer.tab();
  assert.deepEqual([one.said.level, two.said.level], ["coarse", "coarse"]);
  two.leave();
  // The system may end a tab that nobody looks at. That says nothing of the page.
  const third = await computer.tab();
  third.hide();
  third.end();
  assert.equal((await computer.tab()).said.level, "coarse");
});

test("a lost GPU is a reason to go lower, and at the smallest level to show something else", async () => {
  const computer = browser({}), page = await computer.tab();
  await page.lose("destroyed");
  assert.equal(page.said.again, 0);
  await page.lose("unknown");
  page.leave();
  const again = await computer.tab();
  await again.lose("unknown");
  assert.equal(again.said.again, 1);
  again.leave();
  const last = await computer.tab();
  assert.equal(last.said.level, "small");
  await last.lose("unknown");
  assert.deepEqual([last.said.again, last.said.why], [0, "lost"]);
});

test("a page is played in the way that the device and the page both have", async () => {
  const input = { touch: { needs: ["input.touch"], controls: "page" }, keyboard: { needs: ["input.text", "input.pointer"] } };
  const scheme = async (device: Parameters<typeof browser>[0], i: StartOptions<Test>["input"]) => { const { said } = await browser(device).tab({ input: i }); return said.why ?? (globalThis as any).ThreeRT.device.inputScheme; };
  assert.deepEqual([await scheme({ phone: true }, input), await scheme({}, input), await scheme({ phone: true }, undefined)], ["touch", "keyboard", "touch"]);
  assert.equal(await scheme({ phone: true }, { keyboard: input.keyboard }), "input");
});

test("a page finds the browser where it finds every other host", async () => {
  await browser({}).tab();
  const { ThreeRT } = globalThis as any, host = JSON.parse(readFileSync(new URL("../../../hosts/browser/threert.host.json", import.meta.url), "utf8"));
  assert.deepEqual([ThreeRT.memory.budget(), ThreeRT.memory.held(), ThreeRT.memory.availableGpu()], [4 * G, 0, null]);
  assert.equal(ThreeRT.host.id, host.id);
  for (const id of host.capabilities) assert.ok(ThreeRT.has(id), id);
  for (const id of ThreeRT.host.capabilities) assert.ok([...host.capabilities, ...host.varies].includes(id), id);
});
