import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { estimate, learn, start, type StartOptions, type Why } from "../src/web.ts";

const G = 2 ** 30;

test("a budget is on the careful side, on phones most of all", () => {
  // Safari on an iPhone 17 Pro Max ends a page at 2 GiB, and tells no memory.
  assert.equal(estimate({ mobile: true }), G);
  assert.equal(estimate({ mobile: true, memory: 16 }), G);
  assert.equal(estimate({ mobile: true, memory: 2 }), G / 2);
  assert.equal(estimate({ mobile: false }), 4 * G);
  assert.equal(estimate({ mobile: false, memory: 32 }), 16 * G);
});

test("a run whose tab is gone was ended, and the next one gets half", () => {
  const now = 1e12, was = { runs: { a: 4 * G, b: 2 * G } };
  assert.deepEqual(learn(was, new Set(["a", "b"]), now), { past: { ...was, cap: undefined, until: undefined }, ended: false });
  const { past, ended } = learn(was, new Set(["a"]), now);
  assert.ok(ended);
  assert.deepEqual([past.runs, past.cap], [{ a: 4 * G }, G]);
  // For a day, and not longer.
  assert.equal(learn(past, new Set(["a"]), now + 1e7).past.cap, G);
  assert.equal(learn(past, new Set(["a"]), now + 1e8).past.cap, undefined);
});

/** A browser with one page after the other in it: `tab` starts one, and says how to leave it or to end it. */
function browser(device: { mobile?: boolean; memory?: number; features?: string[]; gpu?: boolean }) {
  const kept = new Map<string, string>(), held = new Set<string>(), g = globalThis as any;
  const set = (name: string, value: unknown) => Object.defineProperty(g, name, { value, configurable: true, writable: true });
  return {
    async tab(o: Partial<StartOptions> & { memory: number }) {
      const mine: string[] = [], on: Record<string, () => void> = {}, said: { budget?: number; why?: Why } = {};
      let lose = (_: { reason: string; message: string }) => {};
      class Adapter {
        features = new Set(device.features ?? []);
        async requestDevice() { return { lost: new Promise(r => { lose = r; }), addEventListener() {} }; }
      }
      const adapter = new Adapter();
      delete g.ThreeRT;
      set("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
      set("matchMedia", (q: string) => ({ matches: q.includes("coarse") === !!device.mobile }));
      set("document", { visibilityState: "visible", addEventListener: (n: string, f: () => void) => { on[n] = f; } });
      set("addEventListener", (n: string, f: () => void) => { on[n] = f; });
      set("navigator", {
        gpu: device.gpu === false ? undefined : { requestAdapter: async () => adapter }, deviceMemory: device.memory, maxTouchPoints: device.mobile ? 5 : 0, platform: "",
        locks: { query: async () => ({ held: [...held].map(name => ({ name })) }), request: (name: string, f: () => void) => { held.add(name); mine.push(name); f(); return new Promise(() => {}); } },
      });
      await start({ id: "page", run: ({ budget }) => { said.budget = budget; return adapter.requestDevice(); }, instead: why => { said.why = why; }, ...o });
      const end = () => mine.forEach(n => held.delete(n));
      return { ...said, said, kept, end, leave() { on.pagehide?.(); end(); }, async lose(reason: string) { lose({ reason, message: "" }); await new Promise(r => setTimeout(r)); },
        hide(away: boolean) { g.document.visibilityState = away ? "hidden" : "visible"; on.visibilitychange!(); } };
    },
  };
}

test("a page that needs more than the device has for it does not start", async () => {
  const phone = browser({ mobile: true });
  assert.equal((await phone.tab({ memory: 3 * G })).why, "memory");
  assert.equal((await phone.tab({ memory: G / 2 })).budget, G);
  assert.equal((await browser({ gpu: false }).tab({ memory: 1 })).why, "webgpu");
  assert.equal((await browser({}).tab({ memory: 1, features: ["texture-compression-bc"] })).why, "features");
  assert.equal((await browser({ features: ["texture-compression-bc"] }).tab({ memory: 1, features: ["texture-compression-bc"] })).budget, 4 * G);
});

test("a page that the browser ends comes back smaller, and then not at all", async () => {
  const phone = browser({ mobile: true }), memory = 0.4 * G;
  const first = await phone.tab({ memory });
  assert.equal(first.budget, G);
  first.end();
  const second = await phone.tab({ memory });
  assert.equal(second.budget, G / 2);
  second.end();
  const third = await phone.tab({ memory });
  assert.deepEqual([third.budget, third.why], [undefined, "ended"]);
});

test("a page that is left, hidden or open twice was not ended", async () => {
  const computer = browser({}), page = { memory: G };
  (await computer.tab(page)).leave();
  const one = await computer.tab(page), two = await computer.tab(page);
  assert.deepEqual([one.budget, two.budget], [4 * G, 4 * G]);
  two.leave();
  // The system may end a tab that nobody looks at. That says nothing of the page.
  const third = await computer.tab(page);
  third.hide(true);
  third.end();
  assert.equal((await computer.tab(page)).budget, 4 * G);
});

test("a lost GPU calls for the other thing, once, and is remembered", async () => {
  const computer = browser({}), page = await computer.tab({ memory: 3 * G });
  await page.lose("destroyed");
  assert.equal(page.said.why, undefined);
  const again = await computer.tab({ memory: 3 * G });
  await again.lose("unknown");
  assert.equal(again.said.why, "lost");
  again.leave();
  page.leave();
  assert.equal((await computer.tab({ memory: 3 * G })).why, "ended");
});

test("a page finds the browser where it finds every other host", async () => {
  await browser({}).tab({ memory: G });
  const { ThreeRT } = globalThis as any, host = JSON.parse(readFileSync(new URL("../../../hosts/browser/threert.host.json", import.meta.url), "utf8"));
  assert.deepEqual([ThreeRT.memory.budget(), ThreeRT.memory.availableGpu(), ThreeRT.has("memory.budget")], [4 * G, null, true]);
  assert.equal(ThreeRT.host.id, host.id);
  for (const id of host.capabilities) assert.ok(ThreeRT.has(id), id);
  for (const id of ThreeRT.host.capabilities) assert.ok([...host.capabilities, ...host.varies].includes(id), id);
});
