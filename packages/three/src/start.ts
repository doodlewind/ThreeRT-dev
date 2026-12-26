// The start of a page that takes much memory: it says in which versions it can run, and gets the finest one that is
// safe on this device.
//
//   start({
//     id: "the-great-library",
//     levels: [                                  // from the finest to the smallest
//       { memory: 6 * 2 ** 30, spines: 1024, shadows: 4096 },
//       { memory: 3 * 2 ** 30, spines: 512, shadows: 4096 },
//       { memory: 1 * 2 ** 30, spines: 256, shadows: 2048 },
//     ],
//     run: level => import("./main.ts"),         // makes the scene as `level` says
//     instead: why => film(),                    // where not even the smallest runs
//   });
//
// ThreeRT's hosts know what is left (`ThreeRT.memory`). A browser does not tell. It ends a page that takes too much
// without a word: Safari on an iPhone loads it again, and it ends again. So here the runtime
//  - estimates from what the browser does say, on the careful side;
//  - counts the textures and buffers while the page makes them, and starts it one level lower before they are too many;
//  - knows a run that the browser ended all the same, and goes one level lower the next time.
// The page only has to be right about the order of its levels, not about any device.
//
// With `input`, the page's ways to be played (threert.json, android/INPUT.md), the runtime chooses one as ThreeRT's apps
// do and says so in `ThreeRT.device.inputScheme`. controls.ts goes by it.
import { admit, detect, mode, type PageInput, type Scheme } from "./input.ts";

/** Why nothing runs: no WebGPU, a missing feature, no way to play it, too little memory, the browser ended the smallest level, the GPU was lost, `run` threw. */
export type Why = "webgpu" | "features" | "input" | "memory" | "ended" | "lost" | "failed";

export interface Level {
  /** Bytes it takes in all, scripts and GPU together. Measure it: a browser's task manager has the numbers. */
  memory: number;
}
export interface StartOptions<L extends Level> {
  /** Names the page among those of its origin. */
  id: string;
  /** From the finest to the smallest. */
  levels: readonly [L, ...L[]];
  /** WebGPU features it cannot do without. */
  features?: readonly string[];
  /** The ways it can be played, as in its threert.json. Without it, all that the device has. */
  input?: PageInput;
  /** Bytes it may take, where somebody said so, in an address for example. It holds until a browser ended the page over it. */
  budget?: number | undefined;
  run(level: L, page: { budget: number }): unknown;
  /** Shows something else. Called once at most, in place of `run` or after it. */
  instead(why: Why, error?: unknown): unknown;
}

const G = 2 ** 30, DAY = 864e5;

export interface Device {
  /** It is held in the hand: a phone, a tablet. Systems are strict with a page there. */
  handheld: boolean;
  /** `navigator.deviceMemory`: gigabytes, rounded. Safari and Firefox do not have it. */
  memory?: number | undefined;
}
/**
 * The bytes a page may plan with in a browser, scripts and GPU together.
 *
 * Phones: Safari 27 on an iPhone 17 Pro Max with 12 GB ends a page at 2 GiB, whether scripts or the GPU hold them
 * (measured 2026-12-26). Phones with less memory have lower limits, and the system needs room too: half of it.
 * Computers have no such line, and the page shares the memory with everything else: half of it as well.
 */
export function estimate({ handheld, memory = handheld ? 4 : 8 }: Device): number {
  return handheld ? Math.min(1, memory / 4) * G : memory / 2 * G;
}

// ---------------------------------------------------------------- What became of the page before

/** What is kept for a page: its runs that somebody is looking at, with what the level of each takes, and what a level has to stay under. */
export interface Past { runs: Record<string, number>; under?: number | undefined; until?: number | undefined }
/**
 * A run that is still noted, and whose tab is gone, was ended by the browser: a page that is left or hidden takes its
 * note away. `alive` has the runs of other tabs. What is learned holds for a day, since the page may be smaller by
 * then; for ten minutes if not even the smallest level is left.
 */
export function learn(past: Past, alive: ReadonlySet<string>, now: number, smallest: number): Past {
  const { until } = past, runs: Past["runs"] = {};
  let next: Past = until && until > now ? { runs, under: past.under, until } : { runs };
  for (const [run, memory] of Object.entries(past.runs)) {
    if (alive.has(run)) runs[run] = memory;
    else next = lower(next, memory, now, smallest);
  }
  return next;
}
const lower = (p: Past, memory: number, now: number, smallest: number): Past => {
  const under = Math.min(p.under ?? Infinity, memory);
  return { runs: p.runs, under, until: now + (under > smallest ? DAY : DAY / 144) };
};
/** The finest level that fits. */
export const fit = <L extends Level>(levels: readonly L[], budget: number, under = Infinity) =>
  levels.find(l => l.memory <= budget && l.memory < under);

/** localStorage, or nothing where the page may not have it: then every start is the first. */
const store = {
  read(key: string): Past {
    try {
      const p = JSON.parse(localStorage.getItem(key)!);
      if (p && typeof p.runs === "object") return p;
    } catch {}
    return { runs: {} };
  },
  change(key: string, f: (p: Past) => Past) {
    try {
      const p = f(this.read(key));
      if (Object.keys(p.runs).length || p.under !== undefined) localStorage.setItem(key, JSON.stringify(p));
      else localStorage.removeItem(key);
    } catch {}
  },
};

/** Notes that this run is being looked at, for as long as it is. The lock says to other tabs that this one lives. */
async function watch(key: string, run: string, memory: number): Promise<() => void> {
  await new Promise<void>(held => { navigator.locks.request(`${key}:${run}`, () => { held(); return new Promise(() => {}); }).catch(held); });
  let over = false;
  const note = (seen: boolean) => store.change(key, p => {
    if (seen && !over) p.runs[run] = memory;
    else delete p.runs[run];
    return p;
  }), look = () => note(document.visibilityState === "visible");
  document.addEventListener("visibilitychange", look);
  addEventListener("pagehide", () => note(false));
  addEventListener("pageshow", look);
  look();
  return () => { over = true; note(false); };
}

// ---------------------------------------------------------------- What the GPU holds

/** Bytes of a block of a texture format, and the block's side: 1, or 4 and more where it is compressed. */
function block(format: string): [bytes: number, w: number, h: number] {
  const astc = /^astc-(\d+)x(\d+)/.exec(format);
  if (astc) return [16, +astc[1]!, +astc[2]!];
  if (/^(bc|etc2|eac)/.test(format)) return [/^(bc1|bc4|etc2-rgb8|eac-r11)/.test(format) ? 8 : 16, 4, 4];
  const plain = /^(rgba|bgra|rg|r)(8|16|32)(unorm|snorm|uint|sint|float)/.exec(format);
  if (plain) return [plain[1]!.length * +plain[2]! / 8, 1, 1];
  return [format === "stencil8" ? 1 : format === "depth16unorm" ? 2 : format === "depth32float-stencil8" ? 8 : 4, 1, 1];
}
type Size = Iterable<number> | { width: number; height?: number; depthOrArrayLayers?: number };
export interface TextureLike { size: Size; format: string; mipLevelCount?: number; sampleCount?: number; dimension?: string }
/** The bytes of a texture, without what a driver adds. */
export function weigh(d: TextureLike): number {
  const s = d.size, [w, h = 1, n = 1] = Symbol.iterator in s ? [...s] as [number, number?, number?] : [s.width, s.height, s.depthOrArrayLayers];
  const [bytes, bw, bh] = block(d.format);
  let sum = 0;
  for (let l = 0; l < (d.mipLevelCount ?? 1); l++) {
    const at = (x: number) => Math.max(1, x >> l);
    sum += Math.ceil(at(w) / bw) * Math.ceil(at(h) / bh) * (d.dimension === "3d" ? at(n) : n) * bytes;
  }
  return sum * (d.sampleCount ?? 1);
}

interface Held { destroy(): void }
interface Gpu {
  lost: Promise<{ reason: string; message: string }>;
  createTexture(d: TextureLike): Held;
  createBuffer(d: { size: number }): Held;
  destroy(): void;
  addEventListener(type: "uncapturederror", f: (e: { error: unknown }) => void): void;
}
/** Counts what a device's textures and buffers take, and tells `more` before there is more of it. */
function meter(device: Gpu, more: (bytes: number) => void): () => number {
  let held = 0;
  // Those that nobody destroys go when the scripts forget them.
  const gone = new FinalizationRegistry<{ bytes: number }>(t => { held -= t.bytes; t.bytes = 0; });
  const count = <D>(name: "createTexture" | "createBuffer", weight: (d: D) => number) => {
    const make = device[name] as (d: D) => Held;
    (device as unknown as Record<string, unknown>)[name] = (d: D) => {
      const t = { bytes: weight(d) };
      more(held + t.bytes);
      const it = make.call(device, d), destroy = it.destroy;
      held += t.bytes;
      gone.register(it, t);
      it.destroy = () => { held -= t.bytes; t.bytes = 0; destroy.call(it); };
      return it;
    };
  };
  count<TextureLike>("createTexture", weigh);
  count<{ size: number }>("createBuffer", d => d.size);
  return () => held;
}

// ---------------------------------------------------------------- The start

interface Adapter { features: ReadonlySet<string>; info?: { isFallbackAdapter?: boolean } }
interface Host {
  host?: { platform?: string };
  memory?: { available?(): number | null; availableGpu?(): number | null };
}

/** By what one touches it with. A tablet with a trackpad is one too: its browser does not tell of memory, and it has a touchscreen. */
const device = (has: readonly string[]): Device => {
  const { deviceMemory: memory } = navigator as { deviceMemory?: number };
  return { handheld: mode() === "touch" || memory === undefined && has.includes("input.touch"), memory };
};

export async function start<L extends Level>(o: StartOptions<L>): Promise<void> {
  let done = () => {}, called = false;
  const instead = async (why: Why, error?: unknown) => {
    if (called) return;
    called = true;
    done();
    await o.instead(why, error);
  };
  const run = async (level: L, budget: number) => {
    try {
      await o.run(level, { budget });
    } catch (error) {
      // What fails because the page is about to start again is no news.
      if (called) return;
      console.error(error);
      await instead("failed", error);
    }
  };

  const gpu = (navigator as { gpu?: { requestAdapter(o?: object): Promise<Adapter | null> } }).gpu;
  const adapter = await gpu?.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
  if (!adapter || adapter.info?.isFallbackAdapter) return instead("webgpu");
  if (o.features?.some(f => !adapter.features.has(f))) return instead("features");

  // A host of ThreeRT's says what is left, so there is nothing to guess and nothing to learn.
  const native = (globalThis as { ThreeRT?: Host }).ThreeRT;
  if (native?.host && native.host.platform !== "web") {
    const left = [native.memory?.available?.(), native.memory?.availableGpu?.()].filter(n => typeof n === "number"),
      budget = o.budget ?? (left.length ? Math.min(...left) : estimate({ handheld: false })), level = fit(o.levels, budget);
    return level ? run(level, budget) : instead("memory");
  }

  const key = `threert:${o.id}`, smallest = o.levels[o.levels.length - 1]!.memory, locks = (await navigator.locks.query()).held ?? [];
  const alive = new Set(locks.map(l => l.name ?? "").filter(n => n.startsWith(key + ":")).map(n => n.slice(key.length + 1)));
  store.change(key, p => learn(p, alive, Date.now(), smallest));
  const { under } = store.read(key), has = detect(), safe = estimate(device(has)), scheme = admit(o.input, has, mode());
  const budget = under === undefined ? o.budget ?? safe : Math.min(o.budget ?? safe, safe);
  let held = () => 0;
  install(budget, () => held(), has, scheme ?? mode());
  if (!scheme) return instead("input");
  const level = fit(o.levels, budget, under);
  if (!level) return instead(fit(o.levels, budget) ? "ended" : "memory");

  done = await watch(key, Math.random().toString(36).slice(2), level.memory);
  /** Starts the page again, one level lower. There is no way to make a running scene smaller that every scene knows. */
  const down = (why: Why, device: Gpu, error?: unknown) => {
    if (called) return;
    store.change(key, p => lower(p, level.memory, Date.now(), smallest));
    if (level.memory === smallest) return void instead(why, error);
    called = true;
    done();
    device.destroy(); // Frees all it holds, and makes the rest of this run cost nothing.
    location.reload();
  };
  // The page makes its device itself, or three.js does.
  const made = Object.getPrototypeOf(adapter) as { requestDevice(this: unknown, d?: object): Promise<Gpu> }, request = made.requestDevice;
  made.requestDevice = async function (d) {
    const device = await request.call(this, d);
    let told = false;
    held = meter(device, bytes => {
      if (bytes > budget) down("memory", device);
      else if (bytes > level.memory && !told) {
        told = true;
        console.warn(`${o.id}: a level for ${(level.memory / G).toFixed(2)} GiB makes textures and buffers of ${(bytes / G).toFixed(2)} GiB.`);
      }
    });
    void device.lost.then(l => { if (l.reason !== "destroyed") down("lost", device, new Error(l.message)); });
    device.addEventListener("uncapturederror", e => { if (e.error instanceof GPUOutOfMemoryError) down("memory", device, e.error); });
    return device;
  };
  await run(level, budget);
}

/** The page's `ThreeRT`, as far as a browser has it. A host's own is left alone. */
function install(budget: number, held: () => number, input: readonly string[], inputScheme: Scheme) {
  const g = globalThis as { ThreeRT?: unknown };
  if (g.ThreeRT) return;
  const capabilities = ["display.viewport.live", "ui.html", "memory.budget", "memory.held", ...input], nobody = () => null;
  g.ThreeRT = {
    host: { id: "browser", platform: "web", form: "window", capabilities },
    has: (id: string) => capabilities.includes(id),
    capabilities: { memory: ["budget", "held"] },
    device: { capabilities: input, inputScheme },
    memory: { budget: () => budget, held, footprint: nobody, available: nobody, availableGpu: nobody, collect() {} },
  };
}
