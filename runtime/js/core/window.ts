// The window object's browser-shaped surface: navigator, storage, viewport, media
// queries, and the host's window-level events.
import { DOMExceptionImpl as DOMException, defineHandlers, Event, EventTarget } from "./events.ts";
import { fire } from "./fire.ts";
import { sessionItems } from "./session.ts";

const sys = __native.sys as NativeSys & { locale(): string };

export const viewport = { width: __boot.width, height: __boot.height, dpr: __boot.dpr };

// ---------------------------------------------------------------- storage
interface Kept { items: Map<string, string>; size: number; changed(): void }
/** Each storage's own, by the proxy a page has of it. */
const kept = new WeakMap<object, Kept>();
/** As much as browsers keep of one site: UTF-16 units, of the keys and the values. */
const QUOTA = 5 * 1024 * 1024;

export class Storage {
  /** @internal */ constructor(items: Map<string, string>, changed: () => void) {
    let size = 0;
    for (const [k, v] of items) size += k.length + v.length;
    const own = { items, size, changed };
    // What is kept can be read and written as properties too; the methods' names stay the methods'.
    const named = (k: PropertyKey): k is string => typeof k === "string" && !(k in Storage.prototype);
    const it = new Proxy(this, {
      get: (_, k) => named(k) ? items.get(k) : Reflect.get(Storage.prototype, k, it),
      set: (_, k, v) => { if (named(k)) it.setItem(k, v); return true; },
      has: (_, k) => k in Storage.prototype || items.has(k as string),
      deleteProperty: (_, k) => { if (named(k)) it.removeItem(k); return true; },
      defineProperty: (_, k, d) => { if (named(k)) it.setItem(k, d.value); return true; },
      ownKeys: () => [...items.keys()],
      getOwnPropertyDescriptor: (_, k) => named(k) && items.has(k)
        ? { value: items.get(k), writable: true, enumerable: true, configurable: true } : undefined,
    });
    kept.set(it, own);
    return it;
  }
  get [Symbol.toStringTag]() { return "Storage"; }
  get length() { return kept.get(this)!.items.size; }
  key(i: number) { return [...kept.get(this)!.items.keys()][i >>> 0] ?? null; }
  getItem(k: string) { return kept.get(this)!.items.get(String(k)) ?? null; }
  setItem(k: string, v: string) {
    k = String(k); v = String(v);
    const own = kept.get(this)!, old = own.items.get(k);
    if (old === v) return;
    const size = own.size + v.length + (old === undefined ? k.length : -old.length);
    if (size > QUOTA && size > own.size) throw new DOMException(`Failed to execute 'setItem' on 'Storage': Setting the value of '${k}' exceeded the quota.`, "QuotaExceededError");
    own.items.set(k, v); own.size = size;
    own.changed();
  }
  removeItem(k: string) {
    k = String(k);
    const own = kept.get(this)!, old = own.items.get(k);
    if (old === undefined) return;
    own.items.delete(k); own.size -= k.length + old.length;
    own.changed();
  }
  clear() {
    const own = kept.get(this)!;
    if (!own.items.size) return;
    own.items.clear(); own.size = 0;
    own.changed();
  }
}

/** Whether what `localStorage` keeps is there on the next visit. */
export let localStoragePersists = false;

/** The page's own from its host's file, where it has one (runtime/crates/saves); else for as long as it runs. */
function openLocalStorage() {
  const items = new Map<string, string>();
  const { storageGet: read, storageSet: write } = sys;
  const lost = (e: unknown) => sys.log("error", `localStorage is not kept: ${e}`);
  if (!read || !write) return new Storage(items, () => {});
  try {
    for (const [k, v] of Object.entries(JSON.parse(read() ?? "{}"))) items.set(k, String(v));
  } catch (e) {
    // Nothing is written over a file that is there and could not be read.
    lost(e);
    return new Storage(items, () => {});
  }
  localStoragePersists = true;
  // A task's changes are handed over together, at its end.
  let due = false;
  return new Storage(items, () => {
    if (due) return;
    due = true;
    void Promise.resolve().then(() => {
      due = false;
      try { write(JSON.stringify(Object.fromEntries(items))); } catch (e) { lost(e); }
    });
  });
}
export const localStorage = openLocalStorage();
/** For as long as the window is there, through each of its pages. */
export const sessionStorage = new Storage(sessionItems, () => {});

// ---------------------------------------------------------------- navigator / screen
/** The name browsers have for a language. A system may name the script as well: its zh-Hans-CN is their zh-CN, while
 *  sr-Latn-RS is not what sr-RS is read as. */
function languageTag(name: string) {
  const { language, script, region } = new Intl.Locale(name);
  if (!script) return region ? `${language}-${region}` : language;
  const usual = (tag: string) => new Intl.Locale(tag).maximize();
  for (const place of [region, usual(`${language}-${script}`).region]) {
    if (place && usual(`${language}-${place}`).script === script) return `${language}-${place}`;
  }
  return region ? `${language}-${script}-${region}` : `${language}-${script}`;
}

function userLanguages() {
  const tags = (__boot.languages ?? []).flatMap((name) => {
    // (Not every name is one: a Linux session without a language says "C".)
    try { return languageTag(name); } catch { return []; }
  });
  return Object.freeze([...new Set(tags.length ? tags : ["en-US"])]);
}
const languages = userLanguages();
export const navigator = {
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) ThreeRT/0.1 Safari/605.1.15",
  appName: "Netscape", appVersion: "5.0", vendor: "ThreeRT", product: "Gecko",
  platform: "MacIntel",
  language: languages[0], languages,
  hardwareConcurrency: __native.workers?.cores ?? 8, deviceMemory: 8, maxTouchPoints: 0,
  onLine: true, cookieEnabled: false, webdriver: false,
  clipboard: {
    // A page that is told its text is not there can show it, to be copied by hand.
    async writeText(text: string) {
      if (!__native.net?.clipboardWrite?.(`${text}`)) throw new DOMException("Failed to execute 'writeText' on 'Clipboard': The system did not take the text.", "NotAllowedError");
    },
    async readText() {
      const text: string | null = __native.net?.clipboardRead?.() ?? null;
      if (text === null) throw new DOMException("Failed to execute 'readText' on 'Clipboard': The system did not give the text.", "NotAllowedError");
      return text;
    },
  },
  sendBeacon: () => false,
  vibrate: () => false,
  mediaDevices: undefined,
  gpu: undefined,
};
export const screen = {
  get width() { return viewport.width; }, get height() { return viewport.height; },
  get availWidth() { return viewport.width; }, get availHeight() { return viewport.height; },
  colorDepth: 24, pixelDepth: 24, orientation: { type: "landscape-primary", angle: 0, addEventListener() {}, removeEventListener() {} },
};

// ---------------------------------------------------------------- media queries
/** `min-` and `max-` features are limits, the others are exact. */
const within = (limit: string | undefined, is: number, asked: number) =>
  limit === "min-" ? is >= asked : limit === "max-" ? is <= asked : is === asked;
/** The device's pixels per page pixel, against a `<resolution>`. */
function resolution(limit: string | undefined, asked: string) {
  const m = /^(\d*\.?\d+)(dppx|x|dpi|dpcm)$/.exec(asked);
  if (!m) return false;
  const n = Number(m[1]);
  // (A length in centimetres is no whole number of pixels: browsers compare two decimals.)
  const round = (v: number) => Math.round(v * 100) / 100;
  if (m[2] === "dpcm") return within(limit, round(viewport.dpr), round(n * 2.54 / 96));
  return within(limit, Math.fround(viewport.dpr), Math.fround(m[2] === "dpi" ? n / 96 : n));
}
function evalMedia(q: string): boolean {
  return q.split(",").some((part) => {
    const p = part.trim().toLowerCase();
    if (!p) return false;
    return p.split(/\s+and\s+/).every((cond) => {
      const c = cond.trim();
      if (c === "screen" || c === "all") return true;
      if (c === "print") return false;
      const m = /^\(\s*([a-z-]+)\s*(?::\s*([^)]+))?\)$/.exec(c);
      if (!m) return false;
      const [, f, raw] = m;
      const v = (raw ?? "").trim();
      const px = parseFloat(v);
      switch (f) {
        case "max-width": return viewport.width <= px;
        case "min-width": return viewport.width >= px;
        case "max-height": return viewport.height <= px;
        case "min-height": return viewport.height >= px;
        case "min-aspect-ratio": case "max-aspect-ratio": case "aspect-ratio": {
          const ratio = /^(\d+(?:\.\d+)?)(?:\s*\/\s*(\d+(?:\.\d+)?))?$/.exec(v);
          if (!ratio || Number(ratio[2]) === 0) return false;
          const left = viewport.width * Number(ratio[2] ?? 1);
          const right = viewport.height * Number(ratio[1]);
          return f === "min-aspect-ratio" ? left >= right : f === "max-aspect-ratio" ? left <= right : left === right;
        }
        case "prefers-reduced-motion": return v === "no-preference";
        case "prefers-color-scheme": return v === "light";
        case "hover": case "any-hover": return v === (navigator.maxTouchPoints ? "none" : "hover");
        case "pointer": case "any-pointer": return v === (navigator.maxTouchPoints ? "coarse" : "fine");
        case "orientation": return v === (viewport.width >= viewport.height ? "landscape" : "portrait");
        case "resolution": case "min-resolution": case "max-resolution":
          return resolution(/^m(?:in|ax)-/.exec(f)?.[0], v);
        case "-webkit-device-pixel-ratio": case "-webkit-min-device-pixel-ratio": case "-webkit-max-device-pixel-ratio":
          return within(/m(?:in|ax)-/.exec(f)?.[0], Math.fround(viewport.dpr), Math.fround(px));
        default: return false;
      }
    });
  });
}
export class MediaQueryListEvent extends Event {
  readonly media: string;
  readonly matches: boolean;
  constructor(type: string, init: EventInit & { media?: string; matches?: boolean } = {}) {
    super(type, init);
    this.media = init.media ?? "";
    this.matches = init.matches ?? false;
  }
}
/** The lists somebody listens to. They live as long as that, also where the page keeps only the listener. */
const watched = new Set<MediaQueryList>();
export class MediaQueryList extends EventTarget {
  private told = false;
  /** @internal */ constructor(readonly media: string) { super(); }
  get matches() { return evalMedia(this.media); }
  override addEventListener(...args: Parameters<EventTarget["addEventListener"]>) {
    super.addEventListener(...args);
    if (watched.has(this) || !this._hasListener("change")) return;
    this.told = this.matches;
    watched.add(this);
  }
  override removeEventListener(...args: Parameters<EventTarget["removeEventListener"]>) {
    super.removeEventListener(...args);
    if (!this._hasListener("change")) watched.delete(this);
  }
  /** @internal */ report() {
    const { matches, media } = this;
    if (matches === this.told) return;
    this.told = matches;
    fire(this, new MediaQueryListEvent("change", { matches, media }));
  }
  addListener(f: any) { this.addEventListener("change", f); }
  removeListener(f: any) { this.removeEventListener("change", f); }
}
defineHandlers(MediaQueryList.prototype, ["change"]);
export function matchMedia(q: string) { return new MediaQueryList(String(q)); }
export { evalMedia };

// ---------------------------------------------------------------- dialogs (the game never uses them)
export function alert(m?: unknown) { console.warn("alert:", m); }
export function confirm(m?: unknown) { console.warn("confirm:", m); return false; }
export function prompt(m?: unknown) { console.warn("prompt:", m); return null; }
export function open(url?: string) { console.warn("window.open blocked:", url); return null; }

// ---------------------------------------------------------------- host window events
export function windowEvent(win: EventTarget & any, doc: any, name: string, data: number[]) {
  switch (name) {
    case "resize":
      viewport.width = data[0]; viewport.height = data[1]; viewport.dpr = data[2];
      fire(win, new Event("resize"));
      for (const list of [...watched]) list.report();
      break;
    case "focus": case "blur":
      fire(win, new Event(name));
      break;
    case "visibility": {
      const hidden = data[0] === 0;
      if (doc && doc._hidden !== hidden) { doc._hidden = hidden; fire(doc, new Event("visibilitychange", { bubbles: true })); }
      break;
    }
  }
}
