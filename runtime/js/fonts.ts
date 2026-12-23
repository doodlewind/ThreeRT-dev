// A page's own fonts: `FontFace`, `document.fonts` and the `@font-face` rules of its style sheets (CSS Font Loading
// Level 3, as Chrome has it). The native side chooses among the faces and draws with them, on 2D canvases; here their
// files are loaded, each when text first needs it. The HUD's own text is the system view's, which loads the same rules.
import { DOMExceptionImpl, Event, EventTarget, defineHandlers } from "./core/events.ts";
import { codeRanges, fontRules, fontSources, unquote, weights, widths } from "./core/font-rules.ts";

const g = globalThis as any;
const native = () => g.__native?.c2d;

// ---------------------------------------------------------------------------------------- FontFace

const DESCRIPTORS = {
  style: "normal", weight: "normal", stretch: "normal", unicodeRange: "U+0-10FFFF", featureSettings: "normal",
  variationSettings: "normal", display: "auto", ascentOverride: "normal", descentOverride: "normal", lineGapOverride: "normal", sizeAdjust: "100%",
};
type Name = keyof typeof DESCRIPTORS;
const NAMES = Object.keys(DESCRIPTORS) as Name[];
const cssName = (n: Name) => n === "display" || n === "stretch" || n === "style" || n === "weight" || n === "featureSettings" || n === "variationSettings"
  ? "font-" + n.replace("Settings", "-settings") : n.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
const valid = (n: Name, v: string) => n === "weight" ? !!weights(v) : n === "stretch" ? !!widths(v) : n === "unicodeRange" ? !!codeRanges(v)
  : n === "style" ? /^(?:auto|normal|italic|oblique(?:\s+[-+.\d]+(?:deg|grad|rad|turn)?){0,2})$/i.test(v.trim()) : true;

// (Never let go of while the page is there: several rules often name one file, each for a weight.)
const files = new Map<string, Promise<{ id: number; bytes?: Uint8Array }>>();
const held = typeof FinalizationRegistry === "function" ? new FinalizationRegistry<number>((id) => { try { native().release(id); } catch { /* */ } }) : null;

function file(url: string) {
  let one = files.get(url);
  if (!one) {
    one = (async () => {
      const r = await g.fetch(url);
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data: ArrayBuffer = await r.arrayBuffer();
      const id = await new Promise<number>((done) => native().decodeFont(data, done));
      if (!id) throw new Error("not a font");
      // (An address of the page's own means nothing to the HUD's view.)
      return { id, bytes: url.startsWith("blob:") || url.includes("/__threert_blob/") ? new Uint8Array(data) : undefined };
    })();
    files.set(url, one);
    one.catch(() => files.delete(url));
  }
  return one;
}

const networkError = () => new DOMExceptionImpl("A network error occurred.", "NetworkError");

export class FontFace {
  status: "unloaded" | "loading" | "loaded" | "error" = "unloaded";
  readonly loaded: Promise<FontFace>;
  /** @internal */ _family = "";
  /** @internal */ _d: Record<Name, string> = { ...DESCRIPTORS };
  /** @internal what a rule or a string says of where the file is */ _src: string | null = null;
  /** @internal the file, where only this page can read it */ _bytes: Uint8Array | null = null;
  /** @internal what `_src` is relative to */ _base = "";
  /** @internal native: the file, and the face among those text chooses from (0: none) */ _file = 0;
  /** @internal */ _id = 0;
  private settle!: [(f: FontFace) => void, (e: unknown) => void];

  constructor(family: string, source: string | ArrayBuffer | ArrayBufferView, descriptors: Partial<Record<Name, string>> = {}) {
    if (arguments.length < 2) throw new TypeError(`Failed to construct 'FontFace': 2 arguments required, but only ${arguments.length} present.`);
    this.loaded = new Promise((yes, no) => { this.settle = [yes, no]; });
    // (A page may never look at how it went.)
    this.loaded.catch(() => {});
    this._family = unquote(String(family));
    let wrong = "";
    for (const n of NAMES) {
      const v = descriptors?.[n];
      if (v === undefined) continue;
      if (valid(n, String(v))) this._d[n] = String(v);
      else wrong = `Failed to set '${n}' on 'FontFace': '${v}' is not a valid value.`;
    }
    if (typeof source === "string" || !(source instanceof ArrayBuffer || ArrayBuffer.isView(source))) {
      this._src = String(source);
      this._base = g.document?.baseURI ?? g.location?.href ?? "";
      if (!wrong && !fontSources(this._src).length) wrong = `The source provided ('${this._src}') could not be parsed as a value list.`;
    } else if (!wrong) {
      // (Read at once: text drawn right after `document.fonts.add` has it.)
      const bytes = ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : new Uint8Array(source);
      this._file = native()?.decodeFont(bytes) ?? 0;
      if (this._file) held?.register(this, this._file);
      if (this._file && pageFonts._overlay) this._bytes = bytes.slice();
      this._end(this._file ? null : new DOMExceptionImpl("Invalid font data in ArrayBuffer.", "SyntaxError"));
    }
    if (wrong) this._end(new DOMExceptionImpl(wrong, "SyntaxError"));
  }

  get family() { return this._family; }
  set family(v: string) { this._family = unquote(String(v)); pageFonts._changed(this); }

  load(): Promise<FontFace> {
    if (this.status === "unloaded") {
      this.status = "loading";
      pageFonts._began(this);
      this._fetch().then(() => this._end(null), () => this._end(networkError()));
    }
    return this.loaded;
  }
  private async _fetch() {
    for (const s of fontSources(this._src!)) {
      if ("local" in s) {
        const id = native()?.localFont(s.local);
        if (id) { held?.register(this, id); this._file = id; return; }
        continue;
      }
      try {
        const { id, bytes } = await file(new g.URL(s.url, this._base || undefined).href);
        this._file = id;
        this._bytes = bytes ?? null;
        return;
      } catch { /* the next one */ }
    }
    throw new Error("no source");
  }
  /** @internal */ _end(error: Error | null) {
    this.status = error ? "error" : "loaded";
    if (this._id) native().setFontFile(this._id, this._file);
    if (error) this.settle[1](error); else this.settle[0](this);
    pageFonts._ended(this);
  }

  /** @internal Among the faces text chooses from, behind those that are there. */
  _attach() {
    const c2d = native();
    if (!c2d?.addFont) return;
    const [lightest, heaviest] = weights(this._d.weight)!, [narrowest, widest] = widths(this._d.stretch)!;
    this._id = c2d.addFont(this._family, lightest, heaviest, narrowest, widest, /^(?:italic|oblique)/i.test(this._d.style.trim()), codeRanges(this._d.unicodeRange));
    if (this.status === "loaded" || this.status === "error") c2d.setFontFile(this._id, this._file);
  }
  /** @internal */ _detach() {
    if (this._id) native().removeFont(this._id);
    this._id = 0;
  }
  /** @internal The rule that says the same to the HUD's view. */
  _rule() {
    const quoted = (s: string) => '"' + s.replace(/["\\\n<]/g, (c) => "\\" + c.charCodeAt(0).toString(16) + " ") + '"';
    let src = this._src?.replace(/</g, "\\3c ");
    if (this._bytes) {
      let bin = "";
      for (let i = 0; i < this._bytes.length; i += 8192) bin += String.fromCharCode(...this._bytes.subarray(i, i + 8192));
      src = `url(data:font/sfnt;base64,${g.btoa(bin)})`;
    }
    if (!src || this.status === "error") return "";
    const said = NAMES.filter((n) => this._d[n] !== DESCRIPTORS[n]).map((n) => `${cssName(n)}:${this._d[n].replace(/[<;}]/g, "")};`);
    return `@font-face{font-family:${quoted(this._family)};${said.join("")}src:${src}}`;
  }
}
for (const n of NAMES) {
  Object.defineProperty(FontFace.prototype, n, {
    configurable: true, enumerable: true,
    get(this: FontFace) { return this._d[n]; },
    set(this: FontFace, v: string) {
      if (!valid(n, String(v))) throw new DOMExceptionImpl(`Failed to set '${n}' on 'FontFace': '${v}' is not a valid value.`, "SyntaxError");
      this._d[n] = String(v);
      pageFonts._changed(this);
    },
  });
}
export interface FontFace extends Record<Name, string> {}

// ------------------------------------------------------------------------------------- FontFaceSet

export class FontFaceSetLoadEvent extends Event {
  readonly fontfaces: readonly FontFace[];
  constructor(type: string, init: { fontfaces?: FontFace[] } = {}) { super(type); this.fontfaces = Object.freeze([...(init.fontfaces ?? [])]); }
}

/** A `<style>`, or a `<link>` to a sheet, and the faces of its rules. */
interface Sheet { text: string | null; faces: FontFace[]; rest: string; stale?: boolean }

export class FontFaceSet extends EventTarget {
  /** @internal Looks at the page's style sheets again (runtime/dom/document.ts). */ _refresh: (() => void) | null = null;
  /** @internal The page has a HUD, which is told when the script's own faces change. */ _overlay: (() => void) | null = null;
  /** @internal Counts the changes to what text is drawn with. */ _version = 0;
  private own = new Set<FontFace>();
  private sheets = new Map<object, Sheet>();
  private byId = new Map<number, FontFace>();
  private loading = new Set<FontFace>();
  private outcome: { loaded: FontFace[]; failed: FontFace[] } | null = null;
  private reading = 0;
  private body: (() => string) | null = null;
  /** Whether there are files left to load, as of a version. */
  private missing = false;
  private looked = 0;
  private promise: Promise<FontFaceSet> = Promise.resolve(this);
  private resolve: (() => void) | null = null;

  private *rules() { for (const s of this.sheets.values()) yield* s.faces; }
  private *all() { this._refresh?.(); yield* [...this.rules(), ...this.own]; }

  get status(): "loading" | "loaded" { return this.loading.size ? "loading" : "loaded"; }
  get ready() { this._refresh?.(); this.start(); return this.promise; }
  get size() { return [...this.all()].length; }
  has(f: FontFace) { return [...this.all()].includes(f); }
  forEach(cb: (value: FontFace, key: FontFace, set: FontFaceSet) => void, self?: unknown) { for (const f of this.all()) cb.call(self, f, f, this); }
  values() { return this.all(); }
  keys() { return this.all(); }
  *entries(): Generator<[FontFace, FontFace]> { for (const f of this.all()) yield [f, f]; }
  [Symbol.iterator]() { return this.all(); }

  add(f: FontFace) {
    if (!(f instanceof FontFace)) throw new TypeError("Failed to execute 'add' on 'FontFaceSet': parameter 1 is not of type 'FontFace'.");
    if (this.own.has(f) || [...this.rules()].includes(f)) return this;
    this.own.add(f);
    this.attach(f);
    if (f.status === "loading") this._began(f);
    this._overlay?.();
    return this;
  }
  delete(f: FontFace) {
    if (!this.own.delete(f)) return false;
    this.detach(f);
    this._overlay?.();
    return true;
  }
  clear() { for (const f of [...this.own]) this.delete(f); }

  /** The faces for `text` in the families of `font`. */
  private matching(font: string, text: string, doing: string): FontFace[] {
    this._refresh?.();
    const ids: number[] | null = native()?.fontsFor?.(String(font), String(text)) ?? null;
    if (!ids && native()?.fontsFor) throw new DOMExceptionImpl(`Failed to execute '${doing}' on 'FontFaceSet': Could not resolve '${font}' as a font.`, "SyntaxError");
    return (ids ?? []).map((id) => this.byId.get(id)!).filter(Boolean);
  }
  check(font: string, text = " ") { return this.matching(font, text, "check").every((f) => f.status === "loaded"); }
  async load(font: string, text = " ") { return Promise.all(this.matching(font, text, "load").map((f) => f.load())); }

  /** @internal After text was drawn or measured: the files it had to do without are loaded. */
  _drawn() {
    if (this.looked !== this._version) {
      this.looked = this._version;
      this.missing = [...this.byId.values()].some((f) => f.status === "unloaded");
    }
    if (this.missing) for (const id of native().wantedFonts()) this.byId.get(id)?.load();
  }

  private attach(f: FontFace) {
    f._attach();
    if (f._id) this.byId.set(f._id, f);
    this._version++;
  }
  private detach(f: FontFace) {
    this.byId.delete(f._id);
    f._detach();
    this._version++;
    if (this.loading.delete(f)) this.settled();
  }
  /** @internal */ _changed(f: FontFace) {
    if (!f._id) return;
    // (All of them, for their order counts.)
    this.arrange();
    if (this.own.has(f)) this._overlay?.();
  }
  private arrange() {
    const all = [...this.rules(), ...this.own];
    for (const f of all) { this.byId.delete(f._id); f._detach(); }
    for (const f of all) this.attach(f);
  }

  /** @internal */ _began(f: FontFace) {
    if (!f._id || this.loading.has(f)) return;
    this.loading.add(f);
    this.wait();
    if (this.outcome) return;
    this.outcome = { loaded: [], failed: [] };
    Promise.resolve().then(() => this.dispatchEvent(new FontFaceSetLoadEvent("loading")));
  }
  /** @internal */ _ended(f: FontFace) {
    if (f._id) this._version++;
    if (!this.loading.delete(f)) return;
    (f.status === "loaded" ? this.outcome!.loaded : this.outcome!.failed).push(f);
    // (A file only this page can read is a rule for the HUD's view now.)
    if (f._bytes && this.own.has(f)) this._overlay?.();
    this.settled();
  }
  private wait() { if (!this.resolve) this.promise = new Promise((yes) => { this.resolve = () => yes(this); }); }
  /** Says so once nothing is loading. (After what was waiting for a face itself, which may ask for the next.) */
  private settled() {
    g.setTimeout(() => {
      if (this.loading.size || this.reading) return;
      const { outcome, resolve } = this;
      this.outcome = this.resolve = null;
      if (outcome) this.dispatchEvent(new FontFaceSetLoadEvent("loadingdone", { fontfaces: outcome.loaded }));
      if (outcome?.failed.length) this.dispatchEvent(new FontFaceSetLoadEvent("loadingerror", { fontfaces: outcome.failed }));
      resolve?.();
    }, 0);
  }

  /** @internal The page's style sheets as they are now (`<style>` and `<link rel=stylesheet>`), in order, and how its
   * body reads. */
  _sheets(elements: Iterable<any>, body: () => string) {
    this.body = body;
    const before = this.sheets;
    let changed = false;
    this.sheets = new Map();
    for (const el of elements) {
      const text: string | null = el.localName === "style" ? el.textContent ?? "" : el.getAttribute("href");
      const known = before.get(el);
      if (known?.text === text) { this.sheets.set(el, known); continue; }
      if (known) known.stale = true;
      const sheet: Sheet = { text, faces: [], rest: "" };
      this.sheets.set(el, sheet);
      changed ||= !!known?.faces.length;
      if (!text) continue;
      if (el.localName === "style") changed = this.read(sheet, text, g.document.baseURI) || changed;
      else this.fetch(sheet, text, g.document.baseURI);
    }
    const order = (m: Map<object, Sheet>) => [...m.values()].filter((s) => s.faces.length);
    const now = order(this.sheets), then = order(before);
    if (!changed && now.length === then.length && now.every((s, i) => s === then[i])) return;
    for (const s of then) if (!now.includes(s)) { s.stale = true; for (const f of s.faces) this.detach(f); }
    this.arrange();
    this.start();
  }
  /** Adds the rules of `css` to a sheet's: whether there were any. */
  private read(sheet: Sheet, css: string, base: string, seen: string[] = []) {
    const { faces, imports, rest } = fontRules(css);
    sheet.rest += rest;
    for (const url of imports) this.fetch(sheet, url, base, seen);
    for (const d of faces) {
      const said: Partial<Record<Name, string>> = {};
      for (const n of NAMES) if (d[cssName(n)] !== undefined && valid(n, d[cssName(n)])) said[n] = d[cssName(n)];
      if (!fontSources(d.src).length) continue;
      const f = new FontFace(d["font-family"], d.src, said);
      f._base = base;
      sheet.faces.push(f);
    }
    return faces.length > 0;
  }
  private fetch(sheet: Sheet, href: string, base: string, seen: string[] = []) {
    let url: string;
    try { url = new g.URL(href, base || undefined).href; } catch { return; }
    if (seen.includes(url) || typeof g.fetch !== "function") return;
    this.reading++;
    this.wait();
    (async () => {
      const r = await g.fetch(url);
      const css: string = r.ok ? await r.text() : "";
      if (sheet.stale) return;
      this.read(sheet, css, url, [...seen, url]);
      this.arrange();
      this.start();
    })().catch(() => {}).then(() => { this.reading--; this.settled(); });
  }
  /** Loads the faces the page's own text is in, as a browser does when it lays it out: `ready` waits for them. */
  private start() {
    const waiting = [...this.rules()].filter((f) => f.status === "unloaded");
    if (!waiting.length || !this.body) return;
    const html = this.body();
    const rest = [...this.sheets.values()].map((s) => s.rest).join("\n");
    const styles = (rest + "\n" + html).toLowerCase();
    const text = html.replace(/<[^>]*>/g, "");
    for (const f of waiting) {
      if (!styles.includes(f._family.toLowerCase())) continue;
      const ranges = codeRanges(f._d.unicodeRange)!;
      const has = (c: string) => { const n = c.codePointAt(0)!; return ranges.some((v, i) => i % 2 === 0 && n >= v && n <= ranges[i + 1]); };
      if (text.trim() && (!ranges.length || Array.from(text).some((c) => c.trim() && has(c)))) f.load();
    }
  }
  /** @internal The script's own faces as rules for the HUD's view. */
  _rules() { return [...this.own].map((f) => f._rule()).join(""); }
}
defineHandlers(FontFaceSet.prototype, ["loading", "loadingdone", "loadingerror"]);

export const pageFonts = new FontFaceSet();

export function installFonts() {
  Object.assign(g, { FontFace, FontFaceSet, FontFaceSetLoadEvent });
}
