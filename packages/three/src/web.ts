// A page in a browser: whether it can start there, how much memory it may plan with, and what is shown instead.
//
//   start({
//     id: "the-great-library",
//     memory: 3 * 2 ** 30,                       // what it takes at its smallest: scripts and GPU together
//     features: ["texture-compression-bc"],
//     run: ({ budget }) => import("./main.ts"),  // plans with `budget` bytes
//     instead: why => film(),                    // where it cannot run, and where it cannot go on
//   });
//
// A browser ends a page that takes too much, and says so to nobody: Safari on an iPhone loads it again, and it ends
// again. No interface tells the limit. So the budget is an estimate from what the browser does say, on the careful
// side, and the page's own past corrects it: a page that was ended while someone looked at it gets half of what it
// had, until that is less than it needs and `instead` is called without loading the scene.
//
// It also puts `ThreeRT` where the page finds it on every other host: `ThreeRT.has("memory.budget")`,
// `ThreeRT.memory.budget()`, and null for what a browser does not tell (docs/HOSTS.md, hosts/browser).

/** Why a page does not run: no WebGPU, a missing feature, too little memory, the browser ended it before, the GPU was lost, `run` threw. */
export type Why = "webgpu" | "features" | "memory" | "ended" | "lost" | "failed";

export interface StartOptions {
  /** Names the page among those of its origin. */
  id: string;
  /** Bytes it takes in all at its smallest. Measure it: a browser's task manager has the numbers. */
  memory: number;
  /** WebGPU features it cannot do without. */
  features?: readonly string[];
  run(page: { budget: number }): unknown;
  /** Shows something else. Called once at most, in place of `run` or after it. */
  instead(why: Why, error?: unknown): unknown;
}

const G = 2 ** 30, DAY = 864e5;

export interface Device {
  /** A phone or a tablet. */
  mobile: boolean;
  /** `navigator.deviceMemory`: gigabytes, rounded. Safari and Firefox do not have it. */
  memory?: number;
}
/**
 * The bytes a page may plan with, scripts and GPU together.
 *
 * Phones: Safari 27 on an iPhone 17 Pro Max with 12 GB ends a page at 2 GiB, whether scripts or the GPU hold them
 * (measured 2026-12-26). Phones with less memory have lower limits, and the system needs room too: half of it.
 * Computers have no such line, and the page shares the memory with everything else: half of it as well.
 */
export function estimate({ mobile, memory = mobile ? 4 : 8 }: Device): number {
  return mobile ? Math.min(1, memory / 4) * G : memory / 2 * G;
}

// ---------------------------------------------------------------- What became of the page before

/** What is kept for a page: its runs that somebody is looking at, with the budget of each, and what was learned from ended ones. */
export interface Past { runs: Record<string, number>; cap?: number; until?: number }
/**
 * A run that is still noted, and whose tab is gone, was ended by the browser: a page that is left or hidden takes its
 * note away. `alive` has the runs of other tabs. The cap holds for a day: the page may be smaller by then.
 */
export function learn(past: Past, alive: ReadonlySet<string>, now: number): { past: Past; ended: boolean } {
  let cap = past.until && past.until > now ? past.cap : undefined, until = cap === undefined ? undefined : past.until, ended = cap !== undefined;
  const runs: Record<string, number> = {};
  for (const [run, budget] of Object.entries(past.runs)) {
    if (alive.has(run)) { runs[run] = budget; continue; }
    ended = true;
    cap = Math.min(cap ?? Infinity, budget / 2);
    until = now + DAY;
  }
  return { past: { runs, cap, until }, ended };
}

/** localStorage, or nothing where the page may not have it: then every start is the first. */
const store = {
  read(key: string): Past {
    try {
      const p = JSON.parse(localStorage.getItem(key)!);
      if (p && typeof p.runs === "object") return p;
    } catch {}
    return { runs: {} };
  },
  change(key: string, f: (p: Past) => void) {
    try {
      const p = this.read(key);
      f(p);
      if (Object.keys(p.runs).length || p.cap !== undefined) localStorage.setItem(key, JSON.stringify(p));
      else localStorage.removeItem(key);
    } catch {}
  },
};

/** Notes that this run is being looked at, for as long as it is. The lock says to other tabs that this one lives. */
async function watch(key: string, run: string, budget: number): Promise<() => void> {
  await new Promise<void>(held => { navigator.locks.request(`${key}:${run}`, () => { held(); return new Promise(() => {}); }).catch(held); });
  let over = false;
  const note = () => store.change(key, p => {
    if (!over && document.visibilityState === "visible") p.runs[run] = budget;
    else delete p.runs[run];
  }), leave = () => store.change(key, p => { delete p.runs[run]; });
  document.addEventListener("visibilitychange", note);
  addEventListener("pagehide", leave);
  addEventListener("pageshow", note);
  note();
  return () => { over = true; note(); };
}

// ---------------------------------------------------------------- The start

interface Adapter { features: ReadonlySet<string>; info?: { isFallbackAdapter?: boolean } }
interface Gpu { lost: Promise<{ reason: string; message: string }>; addEventListener(type: "uncapturederror", f: (e: { error: unknown }) => void): void }

const matches = (query: string) => typeof matchMedia === "function" && matchMedia(query).matches;
/** An iPad calls itself a Mac, and a Mac has no touch screen. */
const mobile = () => matches("(pointer: coarse)") || navigator.maxTouchPoints > 1 && /^(Mac|iP)/.test(navigator.platform);

export async function start(o: StartOptions): Promise<void> {
  let done = () => {}, called = false;
  const instead = async (why: Why, error?: unknown) => {
    if (called) return;
    called = true;
    done();
    await o.instead(why, error);
  };

  const gpu = (navigator as { gpu?: { requestAdapter(o?: object): Promise<Adapter | null> } }).gpu;
  const adapter = await gpu?.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
  if (!adapter || adapter.info?.isFallbackAdapter) return instead("webgpu");
  if (o.features?.some(f => !adapter.features.has(f))) return instead("features");

  const key = `threert:${o.id}`, locks = (await navigator.locks.query()).held ?? [];
  const alive = new Set(locks.map(l => l.name ?? "").filter(n => n.startsWith(key + ":")).map(n => n.slice(key.length + 1)));
  const { past, ended } = learn(store.read(key), alive, Date.now());
  store.change(key, p => { Object.assign(p, past); if (past.cap === undefined) { delete p.cap; delete p.until; } });
  const budget = Math.min(past.cap ?? Infinity, estimate({ mobile: mobile(), memory: (navigator as { deviceMemory?: number }).deviceMemory }));
  install(budget);
  if (budget < o.memory) return instead(ended ? "ended" : "memory");

  const run = Math.random().toString(36).slice(2);
  done = await watch(key, run, budget);
  // The page makes its device itself, or three.js does.
  const made = Object.getPrototypeOf(adapter) as { requestDevice(this: unknown, d?: object): Promise<Gpu> }, request = made.requestDevice;
  made.requestDevice = async function (d) {
    const device = await request.call(this, d);
    const less = (why: Why, error: unknown) => {
      store.change(key, p => { p.cap = Math.min(p.cap ?? Infinity, budget / 2); p.until = Date.now() + DAY; });
      void instead(why, error);
    };
    void device.lost.then(l => { if (l.reason !== "destroyed") less("lost", new Error(l.message)); });
    device.addEventListener("uncapturederror", e => { if (e.error instanceof GPUOutOfMemoryError) less("memory", e.error); });
    return device;
  };
  try {
    await o.run({ budget });
  } catch (error) {
    console.error(error);
    await instead("failed", error);
  }
}

/** The page's `ThreeRT`, as far as a browser has it. A host's own is left alone. */
function install(budget: number) {
  const g = globalThis as { ThreeRT?: unknown };
  if (g.ThreeRT) return;
  const capabilities = ["display.viewport.live", "ui.html", "memory.budget",
    ...matches("(any-pointer: coarse)") ? ["input.touch"] : [], ...matches("(any-hover: hover)") ? ["input.pointer", "input.text"] : []];
  const nobody = () => null;
  g.ThreeRT = {
    host: { id: "browser", platform: "web", form: "window", capabilities },
    has: (id: string) => capabilities.includes(id),
    capabilities: { memory: ["budget"] },
    memory: { budget: () => budget, footprint: nobody, available: nobody, availableGpu: nobody },
  };
}
