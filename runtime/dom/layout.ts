// What a script reads of how the page looks: where things are, what their styles come to, how far they are scrolled.
// A browser lays the page out when a script reads, and keeps the result until something changes. The page's view is such a
// browser. So what has changed goes there in one message with the question, and the script waits for the answer.
// (runtime/dom/measure.ts is the other side.)
import { BODY } from "./changes.ts";
import { fire } from "../js/core/fire.ts";
import type { Found, Played } from "./animations.ts";

/** `[what, element, ...]`. An element goes by its number there. The body is -1 and the document's own element -2. */
export type Question = [what: string, ...about: (string | number)[]];
export type Sizes = [node: number, box: string, turn: number][];
export type Sight = [observer: number, root: number, margin: string, thresholds: number[], nodes: number[]][];
/** Goes to the view beside its changes. */
export interface Asked extends Played {
  ask?: Question[];
  /** The page's fonts are there. */
  fonts?: boolean;
  scroll?: [node: number, how: "scrollTo" | "scrollBy" | "scrollIntoView", options: unknown];
  /** What the page watches: all of it, whenever that changes. */
  sizes?: Sizes; sight?: Sight;
}

/** The page's view, where a script can wait for it. */
export interface View {
  /** Whether it is there. If not it is opened now. */
  open(): boolean;
  /** Tells it something and waits for its answers. None: it says nothing. */
  ask(message: object): any[] | undefined;
  tell(message: object): void;
}

/** Its box (4), and of `offset`, `client` and `scroll` the left, top, width and height. Then the offset parent. */
export type Measures = number[];
const NOTHING: Measures = Array(17).fill(0);
/** Those of an element of which only the box is known: it has no edges, and nothing in it is cut off. */
export const simple = ({ x, y, width, height }: DOMRectReadOnly): Measures => [x, y, width, height, x, y, width, height, 0, 0, width, height, 0, 0, width, height, BODY];

export class DOMRectReadOnly {
  x: number; y: number; width: number; height: number;
  constructor(x = 0, y = 0, width = 0, height = 0) { this.x = +x; this.y = +y; this.width = +width; this.height = +height; }
  static fromRect(r: any = {}) { return new this(r.x, r.y, r.width, r.height); }
  get left() { return Math.min(this.x, this.x + this.width); }
  get right() { return Math.max(this.x, this.x + this.width); }
  get top() { return Math.min(this.y, this.y + this.height); }
  get bottom() { return Math.max(this.y, this.y + this.height); }
  toJSON() { const { x, y, width, height, top, right, bottom, left } = this; return { x, y, width, height, top, right, bottom, left }; }
}
export class DOMRect extends DOMRectReadOnly {}
export const rect = (x: number, y: number, width: number, height: number) => new DOMRect(x, y, width, height);

export interface Page {
  view: View;
  /** Whether the page has something for a view to show. */
  shows(): boolean;
  /** It is to have a view whatever it shows. */
  show(): void;
  /** What the view has not heard of yet. */
  changes(): object | undefined;
  id(el: Element): number;
  node(id: number): Element | undefined;
  /** The canvas that is the window itself. */
  stage(): Element | undefined;
  /** Whether all fonts of the page are there. */
  fonts(): boolean;
  /** For a view that does not answer. */
  guess: { box(el: Element): DOMRect; style(el: Element, name: string): string };
}

export function installLayout(doc: Document, g: any, page: Page) {
  const { view } = page, root = doc.documentElement;
  // What is known until something changes. Nothing outlasts the script that runs: styles can move by themselves.
  const answers = new Map<string, any>();
  // A script often reads the same things again, in every frame or at every press. What followed a first question the
  // last time is asked together with it.
  const habits = new Map<string, Map<string, Question>>();
  let asked: Map<string, Question> | undefined;
  const forget = () => answers.clear();
  const note = (key: string, one: Question) => { if (asked && asked.size < 256) asked.set(key, one); };

  const idOf = page.id, find = (id: number): Element | null => page.node(id) ?? null;
  /** The number of an element is only known once the view has it, so the question is made after that. */
  function read(question: () => Question | undefined) {
    if (!page.shows() || !view.open()) return;
    const changes = page.changes();
    if (changes) forget();
    const one = question();
    if (!one) {
      if (changes) view.tell(changes);
      return;
    }
    const key = JSON.stringify(one);
    if (!changes && answers.has(key)) {
      note(key, one);
      return answers.get(key);
    }
    let all = [one];
    if (!asked) {
      all.push(...habits.get(key)?.values() ?? []);
      asked = new Map();
      habits.delete(key);
      habits.set(key, asked);
      if (habits.size > 64) habits.delete(habits.keys().next().value!);
      Promise.resolve().then(() => { asked = undefined; forget(); });
    } else note(key, one);
    const got = view.ask({ ...changes, ask: all, fonts: page.fonts() });
    if (!got) return;
    all.forEach((other, i) => answers.set(other === one ? key : JSON.stringify(other), got[i]));
    return got[0];
  }
  const about = (el: Element, what: string, ...more: (string | number)[]) => read(() => {
    const id = idOf(el);
    return id ? [what, id, ...more] : undefined;
  });

  const windowed = (el: Element) => el === page.stage() || !page.shows() && (el === doc.body || el === root || el.localName === "canvas");
  const whole = () => simple(rect(0, 0, innerWidth, innerHeight));
  const last = new WeakMap<Element, Measures>();
  function measures(el: Element): Measures {
    if (windowed(el)) return whole();
    if (!el.isConnected) return NOTHING;
    const got = about(el, "box") as Measures | undefined;
    if (got) last.set(el, got);
    return got ?? last.get(el) ?? simple(page.guess.box(el));
  }
  const box = (el: Element) => { const [x, y, width, height] = measures(el); return rect(x, y, width, height); };
  const boxes = (list: number[][] | undefined) => (list ?? []).map(([x, y, width, height]) => rect(x, y, width, height));

  // --- what a style comes to
  let names: string[] | undefined;
  const refused = () => { throw new DOMException("These styles are computed, and therefore read-only.", "NoModificationAllowedError"); };
  /** `getComputedStyle`. It answers for the time it is read. */
  function computed(el: Element, pseudo?: string | null) {
    if (!(el instanceof g.Element)) throw new TypeError("Failed to execute 'getComputedStyle' on 'Window': parameter 1 is not of type 'Element'.");
    const style = (name: string, how: "style" | "property") => {
      if (!el.isConnected) return "";
      page.show();
      const got = about(el, how, name, `${pseudo ?? ""}`);
      return got === undefined ? page.guess.style(el, name) : got ?? undefined;
    };
    const list = () => el.isConnected ? names ??= (page.show(), about(el, "names")) : undefined;
    const own: Record<PropertyKey, any> = {
      getPropertyValue: (name: string) => style(`${name}`, "property") ?? "",
      getPropertyPriority: () => "", item: (i: number) => list()?.[i] ?? "", setProperty: refused, removeProperty: refused,
      cssText: "", parentRule: null, [Symbol.toStringTag]: "CSSStyleDeclaration",
      [Symbol.iterator]: () => (list() ?? [])[Symbol.iterator](),
    };
    const get = (key: PropertyKey) => typeof key === "symbol" || Object.hasOwn(own, key) ? own[key]
      : key === "length" ? list()?.length ?? 0 : /^\d+$/.test(key as string) ? list()?.[Number(key)] : style(key as string, "style");
    return new Proxy(own, {
      get: (_, key) => get(key), set: refused, deleteProperty: refused, defineProperty: refused,
      has: (_, key) => get(key) !== undefined,
      ownKeys: () => [], getOwnPropertyDescriptor: () => undefined,
    });
  }

  // --- scrolling
  function scroll(el: Element, how: "scrollTo" | "scrollBy" | "scrollIntoView", options: unknown) {
    if (!el.isConnected || windowed(el) || !page.shows() || !view.open()) return;
    // (At once: what the page changes after this does not count for it.)
    const changes = page.changes(), id = idOf(el);
    forget();
    if (id) view.tell({ ...changes, scroll: [id, how, options] });
    else if (changes) view.tell(changes);
  }
  const to = (said: any[]) => said.length > 1 ? { left: +said[0] || 0, top: +said[1] || 0 } : said[0] && typeof said[0] === "object" ?
    { left: said[0].left, top: said[0].top, behavior: said[0].behavior } : {};

  // --- what is watched
  // The view watches in the place of the page's observers, and says what they would be told.
  interface Watch { observer: any; tell: Function; targets: Map<Element, any> }
  type Size = { box: string; turn: number; last?: string };
  const sizes = new Set<Watch>(), sights = new Map<number, Watch & { options: any; thresholds: number[] }>();
  const watched = new Map<number, Element>();
  let turn = 0, told = "", due = false;
  /** What the view has to watch, if it does not know. */
  function watching(): Asked | undefined {
    due = false;
    if (!sizes.size && !sights.size && !told) return;
    const size = new Map<string, Sizes[number]>(), sight: Sight = [];
    // (One that has left the page goes by its last number: the page is told of that too.)
    const number = (el: Element) => {
      const id = windowed(el) ? 0 : el.isConnected ? idOf(el) : Array.from(watched).find(([, one]) => one === el)?.[0] ?? 0;
      if (id) watched.set(id, el);
      return id;
    };
    for (const { targets } of sizes) for (const [el, { box, turn }] of targets) {
      const id = number(el);
      if (!id) continue;
      const before = size.get(id + box);
      size.set(id + box, [id, box, Math.max(turn, before?.[2] ?? 0)]);
    }
    for (const [key, { options, thresholds, targets }] of sights)
      sight.push([key, options.root instanceof g.Element ? number(options.root) : 0, options.rootMargin ?? "0px", thresholds, Array.from(targets.keys(), number).filter(Boolean)]);
    const list = { sizes: Array.from(size.values()), sight }, text = JSON.stringify(list);
    for (const id of watched.keys()) if (!list.sizes.some(([one]) => one === id) && !sight.some(([, root, , , all]) => root === id || all.includes(id))) watched.delete(id);
    if (text === told) return;
    told = text;
    return list;
  }
  const entry = (target: Element, [x, y, width, height]: number[], border: number[], device: number[]) => {
    const size = ([inlineSize, blockSize]: number[]) => [{ inlineSize, blockSize }];
    return { target, contentRect: rect(x, y, width, height), borderBoxSize: size(border), contentBoxSize: size([width, height]), devicePixelContentBoxSize: size(device) };
  };
  function sized(entries: Map<Element, [content: number[], border: number[], device: number[]]>) {
    for (const { observer, tell, targets } of sizes) {
      const news = [];
      for (const [el, state] of targets) {
        const size = entries.get(el);
        if (!size) continue;
        const now = `${state.box === "border-box" ? size[1] : state.box === "device-pixel-content-box" ? size[2] : size[0].slice(2)}`;
        if (now === state.last) continue;
        state.last = now;
        news.push(entry(el, ...size));
      }
      if (news.length) tell.call(observer, news, observer);
    }
  }
  /** Of these the view says nothing: what stands for the window has its size, and what is not in the page has none. */
  function unseen() {
    const w = innerWidth, h = innerHeight, d = devicePixelRatio, entries = new Map();
    for (const { targets } of sizes) for (const [el, { last }] of targets) {
      if (el.isConnected ? windowed(el) : last === undefined)
        entries.set(el, el.isConnected ? [[0, 0, w, h], [w, h], [Math.round(w * d), Math.round(h * d)]] : [[0, 0, 0, 0], [0, 0], [0, 0]]);
    }
    if (entries.size) sized(entries);
  }
  addEventListener("resize", unseen);
  g.ResizeObserver = class ResizeObserver {
    #own: Watch;
    constructor(tell: Function) {
      if (typeof tell !== "function") throw new TypeError("Failed to construct 'ResizeObserver': parameter 1 is not of type 'Function'.");
      this.#own = { observer: this, tell, targets: new Map() };
    }
    observe(el: Element, { box = "content-box" } = {}) {
      if (this.#own.targets.get(el)?.box === box) return;
      this.#own.targets.set(el, { box, turn: ++turn } satisfies Size);
      sizes.add(this.#own);
      due = true;
      if (windowed(el) || !el.isConnected) requestAnimationFrame(unseen);
    }
    unobserve(el: Element) { if (this.#own.targets.delete(el)) due = true; }
    disconnect() { this.#own.targets.clear(); if (sizes.delete(this.#own)) due = true; }
  };
  let observers = 0;
  g.IntersectionObserver = class IntersectionObserver {
    #key = ++observers;
    #own: Watch & { options: any; thresholds: number[] };
    constructor(tell: Function, options: any = {}) {
      const thresholds = [options.threshold ?? 0].flat().map(Number).sort((a, b) => a - b);
      if (thresholds.some((one) => !(one >= 0 && one <= 1))) throw new RangeError("Failed to construct 'IntersectionObserver': Threshold values must be numbers between 0 and 1");
      this.#own = { observer: this, tell, targets: new Map(), options, thresholds: thresholds.length ? thresholds : [0] };
    }
    get root() { return this.#own.options.root ?? null; }
    get rootMargin() { return this.#own.options.rootMargin ?? "0px 0px 0px 0px"; }
    get thresholds() { return this.#own.thresholds; }
    observe(el: Element) { this.#own.targets.set(el, this.#own.targets.get(el) ?? {}); sights.set(this.#key, this.#own); due = true; }
    unobserve(el: Element) { if (this.#own.targets.delete(el)) due = true; }
    disconnect() { this.#own.targets.clear(); if (sights.delete(this.#key)) due = true; }
    takeRecords() { return []; }
  };
  function seen(key: number, entries: [node: number, time: number, ratio: number, inside: boolean, ...boxes: (number[] | null)[]][]) {
    const own = sights.get(key), news = [];
    for (const [id, time, intersectionRatio, isIntersecting, bounds, shared, root] of entries) {
      const target = watched.get(id), state = target && own?.targets.get(target);
      if (!state) continue;
      const step = isIntersecting ? 1 + own!.thresholds.filter((one) => one <= intersectionRatio).length : 0;
      if (state.step === step) continue;
      state.step = step;
      const [boundingClientRect, intersectionRect] = boxes([bounds!, shared!]);
      news.push({ target, time, isIntersecting, intersectionRatio, boundingClientRect, intersectionRect, rootBounds: root && boxes([root])[0] });
    }
    if (news.length) own!.tell.call(own!.observer, news, own!.observer);
  }

  // Once for each frame, however often something was scrolled.
  const scrolled = new Map<string, { type: string; node: number }>();
  function tellScrolled() {
    for (const { type, node } of scrolled.values()) {
      const to = node ? find(node) : doc;
      if (to) fire(to, new Event(type, { bubbles: to === doc }));
    }
    scrolled.clear();
  }

  /** What is at a place of a page that shows nothing but its canvas. */
  const bare = (x: number, y: number) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight ? [page.stage(), doc.body, root].filter((el): el is HTMLElement => !!el) : [];

  return {
    measures, box, computed, forget, watching, scroll, to,
    boxes: (el: Element) => el.isConnected ? windowed(el) ? [box(el)] : boxes(about(el, "boxes")) : [],
    /** The contents of an element, or a part of its own text: first the box around them all. */
    text: (el: Element, ...part: number[]) => el.isConnected ? boxes(about(el, "text", ...part)) : [],
    /** The size that an image has in the page. */
    image: (el: Element): [number, number] | undefined => el.isConnected ? about(el, "image") : undefined,
    at: (x: number, y: number): Element | null => page.shows() ? find(read(() => ["at", x, y]) ?? 0) : bare(x, y)[0] ?? null,
    allAt: (x: number, y: number): Element[] => page.shows() ? (read(() => ["allAt", x, y]) ?? []).map(find).filter(Boolean) : bare(x, y),
    parent: (el: Element) => el === doc.body || el === root ? null : find(measures(el)[16]),
    /** The animations that its styles give an element, or what is in it too. */
    animations: (el: Element, deep: boolean): Found[] | undefined => about(el, "animations", deep ? 1 : 0),
    due: () => due,
    /** A new view knows nothing. */
    reset() { told = ""; due = true; forget(); },
    /** What the view says by itself. */
    heard(e: any) {
      if (e.type === "sizes") sized(new Map(e.sizes.flatMap(([id, ...size]: any) => watched.has(id) ? [[watched.get(id), size]] : [])));
      else if (e.type === "sight") seen(e.observer, e.entries);
      else if (e.type === "scroll") {
        if (!scrolled.size) requestAnimationFrame(tellScrolled);
        scrolled.set(e.event + e.node, { type: e.event, node: e.node });
      } else return false;
      return true;
    },
  };
}
