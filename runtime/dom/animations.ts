// UI animations of a page: `element.animate()`, `getAnimations()`, and the events of CSS animations and transitions.
// The page keeps the time of an animation, as in the standard (https://www.w3.org/TR/web-animations-1/, whose names and
// steps are used here): what plays, where it stands, when it ends. The view draws it, and has a browser that plays the same
// keyframes. (runtime/dom/plays.ts is the other side.)
import { fire } from "../js/core/fire.ts";

type Time = number | null;
type Frame = { offset: number | null; computedOffset: number; easing: string; composite: string; [property: string]: any };
export interface Timing { delay: number; endDelay: number; fill: string; iterationStart: number; iterations: number; duration: number | "auto"; direction: string; easing: string }
/** What the view is told of an animation. Without a node it is over. */
export interface Play {
  key: number; node?: number;
  frames?: object[]; timing?: object; pseudo?: string; composite?: string;
  at?: number; rate?: number; paused?: boolean;
}
/** A CSS animation or transition as the view has it. */
export interface Found { key: number; node: number; pseudo?: string; css?: string; transition?: string; frames: Frame[]; timing: Timing; at: Time; rate: number; paused: boolean }
/** Goes to the view beside its changes. */
export interface Played {
  plays?: Play[];
  /** The events of CSS that the page listens to. */
  listen?: string[];
  /** Of these events the page has heard so many. */
  heard?: number;
}
export const CSS_EVENTS = ["animationstart", "animationiteration", "animationend", "animationcancel", "transitionrun", "transitionstart", "transitionend", "transitioncancel"];

interface Page {
  /** The number of an element, once the view has it. */
  id(el: Element): number;
  node(id: number): Element | null;
  /** The CSS animations of an element, and with `deep` of what is in it. None: nobody can say. */
  found(el: Element, deep: boolean): Found[] | undefined;
  style(el: Element, name: string, pseudo?: string): string;
}

const cssName = (name: string) => name.startsWith("--") ? name : name === "cssOffset" ? "offset" : name === "cssFloat" ? "float" : name.replace(/[A-Z]/g, "-$&").toLowerCase();
const TIMING: Timing = { delay: 0, endDelay: 0, fill: "auto", iterationStart: 0, iterations: 1, duration: "auto", direction: "normal", easing: "linear" };
const wrong = (what: string): never => { throw new TypeError(`Failed to execute 'animate' on 'Element': ${what}`); };

function timing(given: any, before: Timing = TIMING): Timing {
  const said: Timing = { ...before };
  for (const name of Object.keys(TIMING) as (keyof Timing)[]) if (given[name] !== undefined) (said as any)[name] = given[name];
  for (const name of ["delay", "endDelay"] as const) if (!Number.isFinite(said[name] = Number(said[name]))) wrong(`${name} must be a finite number.`);
  for (const name of ["iterationStart", "iterations"] as const) if (!((said[name] = Number(said[name])) >= 0)) wrong(`${name} must be non-negative.`);
  if (said.iterationStart === Infinity) wrong("iterationStart must be a finite number.");
  if (said.duration !== "auto" && !((said.duration = Number(said.duration)) >= 0)) wrong("duration must be non-negative or auto.");
  said.easing = easing(said.easing).text;
  return said;
}

/** As it goes from one side to the other. (A message has no number without an end.) */
export const written = (timing: any) => ({ ...timing, iterations: String(timing.iterations), duration: String(timing.duration) });

/** Both ways to write keyframes, as a list in which each has its place. */
function keyframes(given: any): Frame[] {
  if (!given) return [];
  let frames: any[];
  if (typeof given[Symbol.iterator] === "function") {
    frames = Array.from(given, (one: any) => ({ offset: null, computedOffset: 0, easing: "linear", composite: "auto", ...Object.fromEntries(Object.entries(one ?? {}).filter(([, value]) => value !== undefined)) }));
  } else {
    // Each property has a list of its own, spread over the whole time.
    const { offset, easing, composite, ...properties } = given, at = new Map<number, any>();
    for (const [name, values] of Object.entries(properties)) {
      const list = [values].flat();
      list.forEach((value, i) => {
        const place = list.length > 1 ? i / (list.length - 1) : 1;
        at.set(place, { ...at.get(place), [name]: value });
      });
    }
    const places = Array.from(at.keys()).sort((a, b) => a - b), lists = { offset: [offset ?? []].flat(), easing: [easing ?? "linear"].flat(), composite: [composite ?? "auto"].flat() };
    frames = places.map((place, i) => ({ offset: lists.offset[i] ?? null, computedOffset: place, easing: lists.easing[i % lists.easing.length], composite: lists.composite[i % lists.composite.length], ...at.get(place) }));
    if (!lists.offset.length) return tidy(frames);
  }
  let last = 0;
  for (const frame of frames) {
    if (frame.offset === null) continue;
    frame.offset = Number(frame.offset);
    if (!(frame.offset >= 0 && frame.offset <= 1)) wrong("Offsets must be null or in the range [0,1].");
    if (frame.offset < last) wrong("Offsets must be monotonically non-decreasing.");
    last = frame.offset;
  }
  spread(frames.map((frame) => frame.offset)).forEach((place, i) => { frames[i].computedOffset = place; });
  return tidy(frames);
}
const tidy = (frames: any[]) => frames.map((frame) => Object.fromEntries(Object.entries(frame)
  .map(([name, value]) => [name, /^(?:offset|computedOffset)$/.test(name) ? value : name === "easing" ? easing(value).text : String(value)]))) as Frame[];

/** The places of those that have none are spread between those that have one. */
function spread(places: Time[]): number[] {
  if (places.length) {
    places[places.length - 1] ??= 1;
    places[0] ??= 0;
  }
  for (let i = 0, from = 0; i < places.length; i++) {
    if (places[i] === null) continue;
    for (let j = from + 1; j < i; j++) places[j] = places[from]! + (places[i]! - places[from]!) * (j - from) / (i - from);
    from = i;
  }
  return places as number[];
}

const CURVES: Record<string, number[]> = { ease: [.25, .1, .25, 1], "ease-in": [.42, 0, 1, 1], "ease-out": [0, 0, .58, 1], "ease-in-out": [.42, 0, .58, 1] };
const JUMPS = ["start", "end", "jump-start", "jump-end", "jump-none", "jump-both"];
/** A timing function (https://drafts.csswg.org/css-easing-2/): as browsers write it, and how far `x` of the time has brought it.
 * (`before`: it has not begun, which counts where a step is.) */
function easing(said: unknown): { text: string; at(x: number, before: boolean): number } {
  const text = String(said).trim().toLowerCase(), no = (): never => wrong(`'${said}' is not a valid value for easing`);
  const number = (one: string) => /^[+-]?(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?$/.test(one) ? Number(one) : no();
  if (text === "linear") return { text, at: (x) => x };
  if (text === "step-start") return easing("steps(1, start)");
  if (text === "step-end") return easing("steps(1)");
  const [, what, inside] = CURVES[text] ? ["", "cubic-bezier", CURVES[text].join()] : /^(cubic-bezier|steps|linear)\(([^()]*)\)$/.exec(text) ?? no();
  const parts = inside.split(",").map((one) => one.trim());
  if (what === "cubic-bezier") {
    const points = parts.map(number), [x1, y1, x2, y2] = points, on = (a: number, b: number, t: number) => ((1 - 3 * b + 3 * a) * t + 3 * b - 6 * a) * t * t + 3 * a * t;
    if (points.length !== 4 || Math.min(x1, x2) < 0 || Math.max(x1, x2) > 1) no();
    return { text: CURVES[text] ? text : `cubic-bezier(${points.join(", ")})`, at(x) {
      if (x <= 0) return x1 > 0 ? x * y1 / x1 : !y1 && x2 > 0 ? x * y2 / x2 : 0;
      if (x >= 1) return x2 < 1 ? 1 + (x - 1) * (y2 - 1) / (x2 - 1) : y2 === 1 && x1 < 1 ? 1 + (x - 1) * (y1 - 1) / (x1 - 1) : 1;
      let low = 0, high = 1;
      for (let i = 0; i < 40; i++) { const middle = (low + high) / 2; if (on(x1, x2, middle) < x) low = middle; else high = middle; }
      return on(y1, y2, (low + high) / 2);
    } };
  }
  if (what === "steps") {
    const count = number(parts[0]), where = parts[1] ?? "end", none = where === "jump-none", both = where === "jump-both";
    if (!Number.isInteger(count) || count < (none ? 2 : 1) || parts.length > 2 || !JUMPS.includes(where)) no();
    const jumps = count + (both ? 1 : none ? -1 : 0);
    return { text: `steps(${count}${/^(?:jump-)?end$/.test(where) ? "" : `, ${where}`})`, at(x, before) {
      let step = Math.floor(x * count) + (both || /start$/.test(where) ? 1 : 0);
      if (before && Number.isInteger(x * count)) step--;
      return Math.min(jumps, Math.max(x >= 0 ? 0 : step, step)) / jumps;
    } };
  }
  // The points of a line, each with one place, two or none.
  const points = parts.flatMap((part) => {
    const words = part.split(/\s+/), places = words.filter((one) => one.endsWith("%")).map((one) => number(one.slice(0, -1)) / 100), [y, ...more] = words.filter((one) => !one.endsWith("%")).map(number);
    if (y === undefined || more.length || places.length > 2) no();
    return (places.length ? places : [null]).map((x) => ({ x: x as Time, y }));
  });
  let last = -Infinity;
  for (const point of points) if (point.x !== null) last = point.x = Math.max(last, point.x);
  const places = spread(points.map(({ x }) => x));
  return { text: `linear(${points.map(({ y }, i) => `${y} ${+(places[i] * 100).toFixed(4)}%`).join(", ")})`, at(x) {
    const from = Math.min(Math.max(places.findLastIndex((place) => place <= x), 0), points.length - 2), [a, b] = [places[from], places[from + 1]];
    return points.length < 2 || a === b ? points.at(from + 1)!.y : points[from].y + (points[from + 1].y - points[from].y) * (x - a) / (b - a);
  } };
}

export function installAnimations(doc: Document, g: any, page: Page) {
  // The time stands still while a script runs, and in a frame it is that of the frame.
  let moment: number | undefined, last = 0;
  const stand = (time: number) => {
    moment = last = Math.max(last, time);
    Promise.resolve().then(() => { moment = undefined; });
    return moment;
  };
  const clock = () => moment ?? stand(performance.now());
  const frame = g.requestAnimationFrame;
  if (frame) g.requestAnimationFrame = (then: FrameRequestCallback) => frame((time: number) => { stand(time); then(time); });

  class AnimationTimeline { get currentTime(): Time { return clock(); } get duration() { return null; } }
  class DocumentTimeline extends AnimationTimeline {}
  const main = new DocumentTimeline();

  class AnimationPlaybackEvent extends g.Event {
    currentTime: Time; timelineTime: Time;
    constructor(type: string, init: any = {}) { super(type, init); this.currentTime = init.currentTime ?? null; this.timelineTime = init.timelineTime ?? null; }
  }
  class AnimationEvent extends g.Event {
    animationName: string; elapsedTime: number; pseudoElement: string;
    constructor(type: string, init: any = {}) { super(type, init); this.animationName = init.animationName ?? ""; this.elapsedTime = init.elapsedTime ?? 0; this.pseudoElement = init.pseudoElement ?? ""; }
  }
  class TransitionEvent extends g.Event {
    propertyName: string; elapsedTime: number; pseudoElement: string;
    constructor(type: string, init: any = {}) { super(type, init); this.propertyName = init.propertyName ?? ""; this.elapsedTime = init.elapsedTime ?? 0; this.pseudoElement = init.pseudoElement ?? ""; }
  }

  // --- what an animation shows
  class AnimationEffect {
    /** @internal */ _timing = TIMING;
    /** @internal */ _of: Animation | null = null;
    getTiming() { return { ...this._timing }; }
    updateTiming(given: any = {}) {
      this._timing = timing(given, this._timing);
      this._of?._retimed();
    }
    /** @internal */ get _active() { const { duration, iterations } = this._timing, one = duration === "auto" ? 0 : duration; return one && iterations ? one * iterations : 0; }
    /** @internal */ get _end() { const { delay, endDelay } = this._timing; return Math.max(delay + this._active + endDelay, 0); }
    /** @internal Before, in or after its time, and how far into it. None: it shows nothing. */
    _at(local: Time, rate: number): { phase: string; active: Time } {
      if (local === null) return { phase: "idle", active: null };
      const { delay, fill } = this._timing, end = this._end, starts = Math.max(Math.min(delay, end), 0), ends = Math.max(Math.min(delay + this._active, end), 0);
      if (local < starts || rate < 0 && local === starts) return { phase: "before", active: /^(?:backwards|both)$/.test(fill) ? Math.max(local - delay, 0) : null };
      if (local > ends || rate >= 0 && local === ends) return { phase: "after", active: /^(?:forwards|both)$/.test(fill) ? Math.max(Math.min(local - delay, this._active), 0) : null };
      return { phase: "active", active: local - delay };
    }
    getComputedTiming() {
      const { duration: said, iterations, iterationStart, direction, fill } = this._timing, duration = said === "auto" ? 0 : said;
      const localTime = this._of?.currentTime ?? null, { phase, active } = this._at(localTime, this._of?.playbackRate ?? 1);
      let progress: Time = null, currentIteration: Time = null;
      if (active !== null) {
        const overall = (duration ? active / duration : phase === "before" ? 0 : iterations) + iterationStart;
        let simple = overall === Infinity ? iterationStart % 1 : overall % 1;
        if (!simple && phase !== "before" && active === this._active && iterations) simple = 1;
        currentIteration = phase === "after" && iterations === Infinity ? Infinity : simple === 1 ? Math.floor(overall) - 1 : Math.floor(overall);
        const turned = currentIteration + (direction === "alternate-reverse" ? 1 : 0);
        const forwards = direction === "normal" || direction !== "reverse" && (turned === Infinity || turned % 2 === 0);
        progress = easing(this._timing.easing).at(forwards ? simple : 1 - simple, phase === (forwards ? "before" : "after"));
      }
      return { ...this._timing, duration, fill: fill === "auto" ? "none" : fill, endTime: this._end, activeDuration: this._active, localTime, progress, currentIteration };
    }
  }
  class KeyframeEffect extends AnimationEffect {
    #target: Element | null = null;
    #pseudo: string | null = null;
    #composite = "replace";
    iterationComposite: string;
    /** @internal */ _frames: Frame[];
    constructor(target: Element | KeyframeEffect | null, frames?: any, options: any = {}) {
      super();
      if (target instanceof KeyframeEffect) {
        ({ target: this.target, pseudoElement: this.pseudoElement, composite: this.composite, iterationComposite: this.iterationComposite, _frames: this._frames, _timing: this._timing } = target);
        return;
      }
      if (typeof options !== "object" || !options) options = { duration: options };
      this.target = target;
      this.pseudoElement = options.pseudoElement ?? null;
      this.composite = options.composite ?? "replace";
      this.iterationComposite = options.iterationComposite ?? "replace";
      this._timing = timing(options);
      this._frames = keyframes(frames);
    }
    get target() { return this.#target; }
    set target(el) {
      leave(this._of, this.#target);
      this.#target = el;
      this._of?._retimed();
    }
    get pseudoElement() { return this.#pseudo; }
    set pseudoElement(name) { this.#pseudo = name; this._of?._retimed(); }
    get composite() { return this.#composite; }
    set composite(how) { this.#composite = how; this._of?._retimed(); }
    getKeyframes() { return this._frames.map((one) => ({ ...one })); }
    setKeyframes(frames: any) { this._frames = keyframes(frames); this._of?._retimed(); }
    /** @internal */ get _names() { return new Set(this._frames.flatMap((one) => Object.keys(one)).filter((name) => !/^(?:offset|computedOffset|easing|composite)$/.test(name))); }
  }

  // --- the time of an animation
  /** A promise from outside. That it fails is nobody's fault if nobody looks. */
  function promised<T>() {
    let settle!: (value: T) => void, fail!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => { settle = yes; fail = no; });
    promise.catch(() => {});
    const own = { promise, done: false, yes(value: T) { own.done = true; settle(value); }, no() { fail(new g.DOMException("The user aborted a request.", "AbortError")); } };
    return own;
  }
  // (Those that play, or show where they have ended. One whose element is out of the page is only known by its element.)
  const alive = new Set<Animation>(), resting = new Set<WeakRef<Animation>>(), of = new WeakMap<Element, Set<Animation>>();
  const news = new Set<Animation>(), leave = (one: Animation | null, el: Element | null | undefined) => { if (one && el) of.get(el)?.delete(one); };
  let keys = 0, pending: { on: Animation; event: any; time: Time }[] = [];

  class Animation extends g.EventTarget {
    id = "";
    replaceState = "active";
    /** @internal */ _key = ++keys;
    /** @internal The view has it, on this element, with these keyframes. */ _sent?: { node: number; effect: string };
    /** @internal It has ended, and the page has been told. */ _told = false;
    /** @internal A CSS animation: the view has made it. */ _css = false;
    #effect: any;
    #timeline: AnimationTimeline | null;
    #start: Time = null;
    #hold: Time = null;
    #before: Time = null;
    #rate = 1;
    #next: Time = null;
    #task = "";
    #turn = 0;
    #telling = false;
    #ready = promised<Animation>();
    #finished = promised<Animation>();
    constructor(effect: any = null, timeline: AnimationTimeline | null = main) {
      super();
      this.#ready.yes(this);
      this.#timeline = timeline;
      this.#take(effect);
    }

    get effect() { return this.#effect; }
    set effect(effect: any) {
      if (effect === this.#effect) return;
      leave(this, this.#effect?.target);
      if (this.#effect) this.#effect._of = null;
      this.#take(effect);
      this._retimed();
    }
    /** An effect is that of one animation. */
    #take(effect: any) {
      if (effect?._of) effect._of.effect = null;
      this.#effect = effect;
      if (effect) effect._of = this;
    }
    get timeline() { return this.#timeline; }
    set timeline(timeline) { this.#timeline = timeline; this._retimed(); }
    get ready() { return this.#ready.promise; }
    get finished() { return this.#finished.promise; }
    get pending() { return !!this.#task; }

    get #time() { return this.#timeline ? clock() : null; }
    get #end() { return this.#effect?._end ?? 0; }
    /** Where it is, or would be if nothing held it. */
    #now(free = false): Time {
      if (this.#hold !== null && !free) return this.#hold;
      const time = this.#time;
      return time === null || this.#start === null ? null : (time - this.#start) * this.#rate;
    }
    get #speed() { return this.#next ?? this.#rate; }

    get playState() {
      const now = this.#now(), task = this.#task;
      if (now === null && this.#start === null && !task) return "idle";
      if (task === "pause" || this.#start === null && task !== "play") return "paused";
      return now !== null && (this.#speed > 0 && now >= this.#end || this.#speed < 0 && now <= 0) ? "finished" : "running";
    }
    get currentTime() { return this.#now(); }
    set currentTime(time: Time) {
      this.#seek(time);
      if (this.#task === "pause") {
        this.#hold = time;
        this.#settleRate();
        this.#start = null;
        this.#stop();
      }
      this.#update(true);
    }
    get startTime() { return this.#start; }
    set startTime(start: Time) {
      const before = this.#now();
      this.#settleRate();
      this.#start = start === null ? null : Number(start);
      if (start === null) this.#hold = before;
      else if (this.#rate) this.#hold = null;
      if (this.#task) this.#stop();
      this.#update(true);
    }
    get playbackRate() { return this.#rate; }
    set playbackRate(rate: number) {
      this.#next = null;
      const before = this.#now();
      this.#rate = Number(rate);
      if (before !== null) this.currentTime = before;
      else changed(this);
    }
    updatePlaybackRate(rate: number) {
      const state = this.playState;
      this.#next = Number(rate);
      if (this.#task) return;
      if (state === "idle" || state === "paused") { this.#settleRate(); changed(this); }
      else if (state === "finished") {
        const now = this.#now(true) ?? 0, time = this.#time!;
        this.#start = this.#next ? time - now / this.#next : time;
        this.#settleRate();
        this.#update();
      } else this.#play(false);
    }
    play() { this.#play(true); }
    #play(rewind: boolean, how = "play") {
      const now = this.#now(), end = this.#end, speed = this.#speed, aborted = this.#task === "pause", waiting = !!this.#task;
      let to: Time = null;
      if (rewind && speed >= 0 && (now === null || now < 0 || now >= end)) to = 0;
      else if (rewind && speed < 0 && (now === null || now <= 0 || now > end)) {
        if (end === Infinity) throw new g.DOMException(`Failed to execute '${how}' on 'Animation': Cannot play reversed Animation with infinite target effect end.`, "InvalidStateError");
        to = end;
      } else if (this.#start === null && now === null) to = 0;
      if (to !== null) this.#hold = to;
      if (this.#hold !== null) this.#start = null;
      if (this.#hold === null && to === null && !aborted && this.#next === null) return;
      if (!waiting) this.#ready = promised();
      this.#begin("play");
      this.#update();
    }
    pause() {
      if (this.#task === "pause" || this.playState === "paused") return;
      if (this.#now() === null) {
        if (this.#rate < 0 && this.#end === Infinity) throw new g.DOMException("Failed to execute 'pause' on 'Animation': Cannot pause reversed Animation with infinite target effect end.", "InvalidStateError");
        this.#hold = this.#rate >= 0 ? 0 : this.#end;
      }
      if (!this.#task) this.#ready = promised();
      this.#begin("pause");
      this.#update();
    }
    reverse() {
      const before = this.#next;
      this.#next = -this.#speed;
      try { this.#play(true, "reverse"); }
      catch (e) { this.#next = before; throw e; }
    }
    finish() {
      if (!this.#speed || this.#speed > 0 && this.#end === Infinity) throw new g.DOMException("Failed to execute 'finish' on 'Animation': Cannot finish Animation with an infinite target effect end.", "InvalidStateError");
      this.#settleRate();
      const limit = this.#rate > 0 ? this.#end : 0;
      this.#seek(limit);
      if (this.#start === null && this.#time !== null) this.#start = this.#time - limit / this.#rate;
      if (this.#task && this.#start !== null) {
        if (this.#task === "pause") this.#hold = null;
        this.#stop();
      }
      this.#update(true, true);
    }
    cancel() {
      if (this.playState !== "idle") {
        if (this.#task) {
          this.#task = "";
          this.#settleRate();
          this.#ready.no();
          this.#ready = promised();
          this.#ready.yes(this);
        }
        this.#finished.no();
        this.#finished = promised();
        queue(this, "cancel", null, this.#time);
      }
      this.#hold = this.#start = null;
      this._told = false;
      changed(this);
    }
    persist() { if (this.replaceState !== "persisted") { this.replaceState = "persisted"; changed(this); } }
    commitStyles() {
      const el = this.#effect?.target;
      if (!el || this.#effect.pseudoElement) throw new g.DOMException("Failed to execute 'commitStyles' on 'Animation': The effect target is not an element with a style attribute.", "NoModificationAllowedError");
      if (!el.isConnected) throw new g.DOMException("Failed to execute 'commitStyles' on 'Animation': Target element is not rendered.", "InvalidStateError");
      const values = Array.from(this.#effect._names as Set<string>, (name) => [cssName(name), page.style(el, cssName(name))]);
      for (const [name, value] of values) if (value) el.style.setProperty(name, value);
    }

    #seek(time: Time) {
      if (time === null) {
        if (this.#now() !== null) throw new TypeError("Failed to set the 'currentTime' property on 'Animation': currentTime may not be changed from resolved to unresolved");
        return;
      }
      time = Number(time);
      const at = this.#time;
      if (this.#hold !== null || this.#start === null || at === null || !this.#rate) this.#hold = time;
      else this.#start = at - time / this.#rate;
      if (at === null) this.#start = null;
      this.#before = null;
    }
    #settleRate() {
      if (this.#next === null) return;
      this.#rate = this.#next;
      this.#next = null;
    }
    /** Has it play or pause as soon as it can, which is after what the page does now. */
    #begin(task: string) {
      this.#task = task;
      const turn = ++this.#turn;
      setTimeout(() => {
        if (this.#turn !== turn || !this.#task || this.#timeline === null) return;
        const time = this.#time!;
        this.#task = "";
        if (task === "pause") {
          if (this.#start !== null && this.#hold === null) this.#hold = (time - this.#start) * this.#rate;
          this.#settleRate();
          this.#start = null;
        } else {
          const now = this.#hold ?? (time - this.#start!) * this.#rate, still = this.#hold !== null || this.#next !== null;
          this.#settleRate();
          if (still) this.#start = this.#rate ? time - now / this.#rate : time;
          this.#hold = this.#rate ? null : now;
        }
        this.#ready.yes(this);
        this.#update();
      });
    }
    #stop() {
      this.#task = "";
      this.#turn++;
      this.#ready.yes(this);
    }
    /** @internal */ _retimed() { this.#update(); }
    /** @internal */ _tick() { this.#update(); }
    /** The steps to update its finished state. */
    #update(sought = false, now = false) {
      const free = sought ? this.#now() : this.#now(true), end = this.#end, rate = this.#rate;
      if (free !== null && this.#start !== null && !this.#task) {
        if (rate > 0 && free >= end) this.#hold = sought ? free : Math.max(this.#before ?? end, end);
        else if (rate < 0 && free <= 0) this.#hold = sought ? free : Math.min(this.#before ?? 0, 0);
        else if (rate) {
          if (sought && this.#hold !== null) this.#start = this.#time! - this.#hold / rate;
          this.#hold = null;
        }
      }
      this.#before = this.#now();
      const finished = this.playState === "finished";
      if (finished && !this.#finished.done) {
        if (now) this.#tell();
        else if (!this.#telling) {
          this.#telling = true;
          Promise.resolve().then(() => { if (this.#telling) this.#tell(); });
        }
      } else if (!finished) {
        if (this.#finished.done) this.#finished = promised();
        this._told = false;
      }
      changed(this);
    }
    #tell() {
      this.#telling = false;
      if (this.playState !== "finished" || this.#finished.done) return;
      this.#finished.yes(this);
      queue(this, "finish", this.#now(), this.#start === null ? null : this.#start + (this.#rate > 0 ? this.#end : 0) / this.#rate);
    }
    /** @internal How long until it ends, if it does by itself. */
    get _left() {
      const now = this.#now();
      if (this.#task || this.#start === null || now === null || !this.#rate) return Infinity;
      if (this.playState === "finished") return this.#finished.done || this.#telling ? Infinity : 0;
      return this.#rate > 0 ? (this.#end - now) / this.#rate : now / -this.#rate;
    }
    /** @internal (It stands where it is until it has begun, or the view would be ahead and then go back.) */
    get _state() { return { at: this.#now() ?? 0, rate: this.#speed, paused: this.#start === null || this.playState === "paused" }; }
    /** @internal Whether it counts for what its element looks like: it plays, will do so, or shows where it has ended. */
    get _relevant() {
      const state = this.playState;
      if (state === "idle" || this.replaceState === "removed" || !this.#effect) return false;
      const { phase, active } = this.#effect._at(this.#now(), this.#speed);
      return active !== null || state !== "finished" && (phase === "active" || phase === (this.#speed < 0 ? "after" : "before"));
    }
    /** @internal As the view has it now. */
    _adopt({ key, at, rate, paused }: Found) {
      Object.assign(this, { _key: key, _css: true });
      this.#rate = rate;
      this.#hold = paused ? at : null;
      this.#start = paused ? null : this.#time! - (at ?? 0) / (rate || 1);
      this.#update();
      news.delete(this);
    }
  }
  for (const type of ["finish", "cancel", "remove"]) {
    const set = new WeakMap<object, Function | null>();
    Object.defineProperty(Animation.prototype, `on${type}`, { configurable: true, enumerable: true, get() { return set.get(this) ?? null; }, set(then: unknown) {
      const known = set.has(this);
      set.set(this, typeof then === "function" ? then : null);
      if (!known) this.addEventListener(type, (e: unknown) => set.get(this)?.call(this, e));
    } });
  }
  class CSSAnimation extends Animation { animationName = ""; }
  class CSSTransition extends Animation { transitionProperty = ""; }

  // --- the end of an animation
  /** Something happened to an animation: the view may have to know, and it may end at another time. */
  function changed(one: Animation) {
    news.add(one);
    const el = one.effect?.target;
    if (el && !one._css) {
      let own = of.get(el);
      if (!own) of.set(el, own = new Set());
      own.add(one);
    }
    alive.add(one);
    plan();
  }
  let timer: any, planned = Infinity;
  function plan() {
    let left = Infinity;
    for (const one of alive) left = Math.min(left, one._left);
    const at = clock() + left;
    if (at === planned || Math.abs(at - planned) < .01) return;
    clearTimeout(timer);
    planned = at;
    if (left < Infinity) timer = setTimeout(() => {
      planned = Infinity;
      // (What has not ended yet is planned again.)
      for (const one of Array.from(alive)) if (one._left <= 0) one._tick();
      plan();
    }, Math.max(0, Math.ceil(left)));
  }
  /** Events come in the order of their time, and after the promises that say the same. */
  function queue(on: Animation, type: string, currentTime: Time, time: Time) {
    if (!pending.length) setTimeout(() => {
      const all = pending.sort((a, b) => (a.time ?? -Infinity) - (b.time ?? -Infinity) || 0);
      pending = [];
      for (const { on, event } of all) {
        fire(on, event);
        if (event.type === "finish" && on.playState === "finished") {
          on._told = true;
          news.add(on);
          replace(on.effect?.target);
        }
      }
    });
    pending.push({ on, time, event: new AnimationPlaybackEvent(type, { currentTime, timelineTime: clock() }) });
  }
  /** One that has ended is given up when others which ended later say the same of its element. */
  function replace(el: Element | null | undefined) {
    const ended = Array.from(el && of.get(el) || []).filter((one) => one.playState === "finished" && one._relevant), covered = new Set<string>();
    for (const one of ended.reverse()) {
      const names = Array.from(one.effect._names as Set<string>, (name) => `${one.effect.pseudoElement ?? ""} ${name}`);
      if (one.replaceState === "active" && names.every((name) => covered.has(name))) {
        one.replaceState = "removed";
        news.add(one);
        queue(one, "remove", one.currentTime, null);
      }
      for (const name of names) covered.add(name);
    }
  }

  // --- what the view has to know
  /** Those count again whose element is in the page again. */
  function wake() {
    for (const ref of resting) {
      const one = ref.deref();
      if (one && !one.effect?.target?.isConnected) continue;
      resting.delete(ref);
      if (one) alive.add(one);
    }
  }
  /** `asked`: a script reads now how the page looks. */
  function take(asked: boolean): Play[] | undefined {
    const plays: Play[] = [];
    wake();
    for (const one of alive) {
      const effect = one.effect, el: Element | null = effect?.target ?? null, there = !!el?.isConnected, node = there ? page.id(el!) : 0, told = news.has(one);
      if (one._css) {
        if (told) plays.push(one.playState === "idle" ? { key: one._key } : { key: one._key, node, ...one._state });
        if (!one._relevant) alive.delete(one);
        continue;
      }
      // One that has ended stays as it was for the view until the page has been told. What the page then does comes there
      // together with the end, as in a browser, where nothing is drawn in between.
      const ending = one.playState === "finished" && !one._told && one.replaceState === "active";
      if (node && (one._relevant || ending && !asked && one._sent)) {
        const said = { frames: effect._frames.map(({ computedOffset, offset, ...frame }: Frame) => ({ ...frame, offset: computedOffset })), pseudo: effect.pseudoElement ?? undefined, composite: effect.composite,
          timing: written(effect._timing) };
        const text = JSON.stringify(said);
        if (one._sent?.effect !== text) plays.push({ key: one._key, node, ...said, ...one._state });
        else if (told) plays.push({ key: one._key, node, ...one._state });
        else if (one._sent.node !== node) plays.push({ key: one._key, node });
        one._sent = { node, effect: text };
        continue;
      }
      if (one._sent) plays.push({ key: one._key });
      one._sent = undefined;
      // (One whose element is not in the page can still end, and then the page is told.)
      if (one._relevant ? !there && !one.pending && one._left === Infinity : one._told || one.playState === "idle" || one.replaceState === "removed") {
        alive.delete(one);
        if (one._relevant) resting.add(new WeakRef(one));
        else leave(one, el);
      }
    }
    news.clear();
    return plays.length ? plays : undefined;
  }

  // --- the events of CSS
  const wanted = new Set<string>();
  let heard = 0, due = false;

  // --- which there are
  const css = new Map<number, Animation>();
  function all(root: Element | Document, deep: boolean) {
    const top = root === doc ? doc.documentElement : root as Element;
    const found = top.isConnected ? page.found(top, deep) ?? [] : [];
    const theirs = found.flatMap((one) => {
      let known = css.get(one.key);
      if (!known) {
        const target = page.node(one.node);
        if (!target) return [];
        const effect = Object.assign(new KeyframeEffect(target, [], { ...one.timing, pseudoElement: one.pseudo }), { _frames: one.frames });
        known = one.css === undefined ? Object.assign(new CSSTransition(effect), { transitionProperty: one.transition }) : Object.assign(new CSSAnimation(effect), { animationName: one.css });
        css.set(one.key, known);
      }
      if (!known.pending) known._adopt(one);
      return [known];
    });
    // (What its styles have taken away is over.)
    for (const [key, one] of css) if (!theirs.includes(one) && (root === doc || one.effect?.target === top || deep && top.contains(one.effect?.target))) {
      if (one.playState !== "finished") one.cancel();
      css.delete(key);
    }
    wake();
    const own = Array.from(alive).filter((one) => !one._css && one._relevant && one.effect.target?.isConnected && (deep ? top.contains(one.effect.target) : one.effect.target === top && !one.effect.pseudoElement));
    return [...theirs.filter((one) => one._relevant), ...own.sort((a, b) => a._key - b._key)];
  }

  const element = g.Element.prototype;
  element.animate = function (this: Element, frames: any, options: any = {}) {
    const one = new Animation(new KeyframeEffect(this, frames, options), options?.timeline === undefined ? main : options.timeline);
    if (options?.id !== undefined) one.id = String(options.id);
    one.play();
    return one;
  };
  element.getAnimations = function (this: Element, { subtree = false } = {}) { return all(this, !!subtree); };
  (doc as any).getAnimations = () => all(doc, true);
  Object.defineProperty(doc, "timeline", { configurable: true, value: main });
  for (const [name, made] of Object.entries({ Animation, AnimationEffect, KeyframeEffect, AnimationTimeline, DocumentTimeline, AnimationPlaybackEvent, AnimationEvent, TransitionEvent, CSSAnimation, CSSTransition }))
    g[name] = Object.defineProperty(made, "name", { value: name });

  return {
    /** The page listens to an event. */
    listen(type: string) { if (CSS_EVENTS.includes(type) && !wanted.has(type)) { wanted.add(type); due = true; } },
    due: (asked: boolean) => due || news.size > 0 || asked && Array.from(alive).some((one) => one._sent && !one._relevant),
    take(asked: boolean): Played | undefined {
      const plays = alive.size || resting.size ? take(asked) : undefined, said = due ? { listen: Array.from(wanted), heard } : undefined;
      due = false;
      return plays || said ? { ...said, ...(plays ? { plays } : {}) } : undefined;
    },
    /** A new view knows nothing. */
    reset() {
      due = wanted.size > 0;
      for (const one of alive) if (one._css) alive.delete(one); else { one._sent = undefined; news.add(one); }
      css.clear();
    },
    heard(e: { event: string; node: number; name: string; elapsed: number; pseudo: string; turn: number }) {
      // (Where the page asks while it hears this, the animation is over.)
      heard = e.turn;
      due = true;
      const { event: type, name, elapsed: elapsedTime, pseudo: pseudoElement } = e, init = { bubbles: true, cancelable: true, elapsedTime, pseudoElement };
      const node = page.node(e.node);
      if (node) fire(node, type.startsWith("animation") ? new AnimationEvent(type, { ...init, animationName: name }) : new TransitionEvent(type, { ...init, propertyName: name }));
    },
  };
}
