/// <reference path="../js/native.d.ts" />
// What `<audio>` and `new Audio()` do (docs/WEB-AUDIO.md): the HTML standard's media element, whose file is fetched whole and
// decoded while it plays (runtime/crates/audio/src/media.rs). The states and the order of the events are the standard's, and
// what it leaves open is Chromium's.
import { fire } from "../js/core/fire.ts";

const EMPTY = 0, IDLE = 1, LOADING = 2, NO_SOURCE = 3;
const NOTHING = 0, METADATA = 1, ENOUGH = 4;
const STATES = {
  NETWORK_EMPTY: EMPTY, NETWORK_IDLE: IDLE, NETWORK_LOADING: LOADING, NETWORK_NO_SOURCE: NO_SOURCE,
  HAVE_NOTHING: NOTHING, HAVE_METADATA: METADATA, HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3, HAVE_ENOUGH_DATA: ENOUGH,
};
const ERRORS = { MEDIA_ERR_ABORTED: 1, MEDIA_ERR_NETWORK: 2, MEDIA_ERR_DECODE: 3, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 };
const DECODE = 3, NOT_SUPPORTED = 4;
/** Milliseconds between two `timeupdate`s. */
const TICK = 250;

const constants = (to: any, values: Record<string, number>) => {
  for (const on of [to, to.prototype]) for (const [name, value] of Object.entries(values)) Object.defineProperty(on, name, { value, enumerable: true, configurable: true });
};

let making = false;
class MediaError {
  readonly code: number;
  readonly message: string;
  constructor(code: number, message: string) {
    if (!making) throw new TypeError("Failed to construct 'MediaError': Illegal constructor");
    this.code = code; this.message = message;
  }
}
constants(MediaError, ERRORS);

class TimeRanges {
  #ranges: [number, number][];
  constructor(ranges: [number, number][]) {
    if (!making) throw new TypeError("Failed to construct 'TimeRanges': Illegal constructor");
    this.#ranges = ranges;
  }
  get length() { return this.#ranges.length; }
  #at(method: "start" | "end", index: number) {
    const range = this.#ranges[index >>> 0];
    if (range) return range[method === "start" ? 0 : 1];
    throw new DOMException(`Failed to execute '${method}' on 'TimeRanges': The index provided (${index >>> 0}) is greater than or equal to the maximum bound (${this.length}).`, "IndexSizeError");
  }
  start(index: number) { return this.#at("start", index); }
  end(index: number) { return this.#at("end", index); }
}
// (A bundler may give a class another name.)
for (const [name, made] of Object.entries({ MediaError, TimeRanges })) {
  Object.defineProperty(made, "name", { value: name, configurable: true });
  Object.defineProperty(made.prototype, Symbol.toStringTag, { value: name, configurable: true });
}
/** What a `play()` promised. */
interface Play { resolve(): void; reject(e: unknown): void }

const make = <T>(what: () => T): T => { making = true; try { return what(); } finally { making = false; } };

/** A number for a property, as WebIDL's `double` takes it. */
const double = (property: string, said: unknown) => {
  const value = Number(said);
  if (Number.isFinite(value)) return value;
  throw new TypeError(`Failed to set the '${property}' property on 'HTMLMediaElement': The provided double value is non-finite.`);
};

export function installMedia(doc: Document) {
  const g = globalThis as any;
  /** Absent on a host without sound: every file is then one that cannot be played. */
  const native: NativeAudio | undefined = g.__native?.audio;

  /** What `canPlayType` says of a container without its codecs, and the codecs it may have. */
  const formats = (): Record<string, [string, RegExp]> => {
    if (!native) return {};
    const opus = native.reads("opus") ? "|opus" : "", he = native.reads("he-aac") ? "|\\.5|\\.29" : "";
    const mp4: [string, RegExp] = ["maybe", new RegExp(`^(mp4a\\.40(\\.2${he})|alac|mp3|flac)$`)];
    const ogg: [string, RegExp] = ["maybe", new RegExp(`^(vorbis|flac${opus})$`)], wav: [string, RegExp] = ["maybe", /^[13]$/];
    const mp3: [string, RegExp] = ["probably", /^mp3$/];
    return {
      "audio/mpeg": mp3, "audio/mp3": mp3, "audio/ogg": ogg, "application/ogg": ogg, "audio/wav": wav, "audio/x-wav": wav,
      "audio/mp4": mp4, "audio/x-m4a": mp4, "audio/aac": ["probably", /^mp4a\.40\.2$/], "audio/flac": ["probably", /^flac$/],
      ...(native.reads("webm") ? { "audio/webm": ["maybe", /^(vorbis|opus)$/] } : {}),
    };
  };
  let known: ReturnType<typeof formats> | undefined;
  const canPlay = (said: unknown) => {
    const [type, ...rest] = `${said}`.split(";").map((part) => part.trim());
    const format = (known ??= formats())[type.toLowerCase()];
    if (!format) return "";
    const codecs = rest.map((part) => /^codecs\s*=\s*"?([^"]*)"?$/i.exec(part)?.[1]).find(Boolean);
    if (!codecs) return format[0];
    return codecs.split(",").every((one) => format[1].test(one.trim())) ? "probably" : "";
  };

  /** Those that load, look for a place or play. The page may have let go of them: they go on, and say when they end. */
  const busy = new Map<number, Player>();
  const gone = native && typeof FinalizationRegistry === "function" ? new FinalizationRegistry<number>((id) => native.mediaClose(id)) : null;
  let ticking: ReturnType<typeof setInterval> | undefined;
  const tick = () => {
    for (const player of busy.values()) player.tick();
    if (!busy.size) { clearInterval(ticking); ticking = undefined; }
  };

  class Player {
    readonly el: any;
    readonly id: number;
    network = EMPTY; ready = NOTHING;
    paused = true; seeking = false;
    error: MediaError | null = null;
    address = ""; duration = NaN;
    volume = 1; muted: boolean;
    rate = 1; usualRate = 1;
    /** Where it stands while nothing says better: the end of the file, or where it begins once there is one. */
    place: number | undefined = 0;
    /** `autoplay` counts until the page plays or pauses it. */
    #automatic = true;
    /** `preload` has it wait for the page to play it. */
    #waiting: (() => void) | undefined;
    /** A seek or another rate begins a new one, and what was said of the one before is past. */
    turn = 0;
    #plays: Play[] = [];
    #events: (() => void)[] = [];
    #loads = 0;
    #begun = false;
    #sounds = false;
    #opened: ((is: boolean) => void) | undefined;
    #fetching: AbortController | undefined;
    #inPage = false;
    /** A node of the page's plays it, which lives as long as the element. */
    connected = false;
    node: object | undefined;

    constructor(el: any) {
      this.el = el;
      this.muted = el.hasAttribute("muted");
      this.id = native?.media() ?? 0;
      if (native && this.id) {
        gone?.register(el, this.id);
        native.mediaLoop(this.id, el.hasAttribute("loop"));
        if (this.muted) native.mediaVolume(this.id, 0);
      }
    }

    // ---- events, each in a turn of its own

    later(task: () => void) {
      this.#events.push(task);
      setTimeout(() => this.#events.shift()?.(), 0);
    }
    say(...names: string[]) {
      for (const name of names) this.later(() => fire(this.el, new Event(name)));
    }
    /** The promises made so far, to be kept or broken in their turn. One that is made later is not among them. */
    #promised() {
      const plays = this.#plays;
      this.#plays = [];
      return plays;
    }

    /** After every change: whether it sounds, and whether it has anything left to do. */
    update() {
      const sounds = !this.paused && this.ready >= METADATA && !this.error;
      if (sounds !== this.#sounds) {
        this.#sounds = sounds;
        native?.mediaPlay(this.id, sounds);
      }
      const rests = this.network === EMPTY || this.network === NO_SOURCE || this.error || this.#waiting || this.paused && this.ready === ENOUGH;
      if (rests) { busy.delete(this.id); return; }
      busy.set(this.id, this);
      this.#inPage ||= this.el.isConnected;
      ticking ??= setInterval(tick, TICK);
    }

    tick() {
      // Taken out of the page, it stops.
      if (this.#inPage && !this.el.isConnected) { this.#inPage = false; this.pause(); }
      else if (this.#sounds) this.say("timeupdate");
    }

    // ---- loading

    /** `anyway`: the page asks for the file, whatever `preload` says. */
    load(anyway = false) {
      this.#loads++;
      this.#fetching?.abort();
      this.#fetching = this.#waiting = undefined;
      this.#events = [];
      for (const play of this.#promised()) play.reject(new DOMException("The play() request was interrupted by a new load request.", "AbortError"));
      if (this.network === LOADING || this.network === IDLE) this.say("abort");
      if (this.network !== EMPTY) {
        this.say("emptied");
        native?.mediaOpen(this.id, null);
        this.ready = NOTHING; this.seeking = this.#begun = this.#sounds = false; this.paused = true; this.place = 0; this.duration = NaN;
      }
      if (this.rate !== this.usualRate) this.setRate(this.usualRate);
      this.error = null; this.#automatic = true;
      this.select(anyway);
    }

    found() {
      if (this.network === EMPTY && (this.el.hasAttribute("src") || this.el.querySelector("source"))) this.select();
    }

    /** Look for a file: its own, or that of the first `<source>` that can be played. */
    select(anyway = false) {
      const load = this.#loads, { el } = this;
      this.network = NO_SOURCE;
      this.update();
      const source = el.getAttribute("src");
      // The page may let go of a blob's address right after.
      const now = source !== null && /^\s*blob:/i.test(source) ? this.fetch(new URL(source.trim())) : undefined;
      now?.catch(() => {});
      queueMicrotask(async () => {
        if (load !== this.#loads) return;
        const sources: any[] = source !== null ? [el] : Array.from(el.children as any[]).filter((child) => child.localName === "source");
        if (!sources.length) { this.network = EMPTY; this.update(); return; }
        this.network = LOADING;
        this.say("loadstart");
        this.update();
        for (const from of sources) {
          const address = from.getAttribute("src"), type = from === el ? null : from.getAttribute("type");
          let url: URL | undefined;
          try { url = address ? new URL(address.trim(), doc.baseURI) : undefined; } catch { /* none */ }
          if (url && from === el) this.address = url.href;
          if (url && (!type || canPlay(type))) {
            if (from !== el) this.address = url.href;
            if (el.preload === "none" && !anyway && this.paused && !el.hasAttribute("autoplay")) {
              const asked = new Promise<void>((go) => { this.#waiting = go; });
              this.network = IDLE;
              this.say("suspend");
              this.update();
              await asked;
              if (load !== this.#loads) return;
              this.network = LOADING;
              this.update();
            }
            const opened = await (from === el && now || this.fetch(url)).then((file) => load === this.#loads && this.open(file), () => false);
            if (load !== this.#loads || opened) return;
          }
          if (load !== this.#loads) return;
          if (from !== el) this.later(() => fire(from, new Event("error")));
          else return this.#unusable(address ? "Format error" : "Empty src attribute");
        }
        this.network = NO_SOURCE; // until there is another <source>
        this.update();
      });
    }

    async fetch(url: URL): Promise<ArrayBuffer> {
      const fetching = this.#fetching = new AbortController();
      if (!native || this.el.localName !== "audio") throw new Error("not supported");
      const response = await g.fetch(url.href, { signal: fetching.signal });
      if (!response.ok) throw new Error(`${response.status}`);
      // A radio station names itself in these. What it sends has no end to wait for.
      if ([...response.headers.keys()].some((name: string) => name.startsWith("icy-"))) { fetching.abort(); throw new Error("not a file"); }
      return response.arrayBuffer();
    }

    /** Whether it is a sound file. */
    open(file: ArrayBuffer): Promise<boolean> {
      this.later(() => { this.network = IDLE; fire(this.el, new Event("progress")); });
      this.say("suspend");
      return new Promise((opened) => {
        this.#opened = opened;
        native!.mediaOpen(this.id, file);
      });
    }

    #unusable(why: string) {
      this.later(() => {
        this.error = make(() => new MediaError(NOT_SUPPORTED, `MEDIA_ELEMENT_ERROR: ${why}`));
        this.network = NO_SOURCE;
        this.update();
        const plays = this.#promised();
        fire(this.el, new Event("error"));
        for (const play of plays) play.reject(new DOMException("Failed to load because no supported source was found.", "NotSupportedError"));
      });
    }

    // ---- from the native side

    opened(seconds: number) {
      this.duration = seconds;
      this.ready = METADATA;
      this.say("durationchange", "loadedmetadata");
      this.#opened?.(true);
      if (this.place) this.seek(this.place);
      else this.place = undefined;
      this.update();
    }

    failed() {
      if (this.ready === NOTHING) return this.#opened?.(false);
      this.error = make(() => new MediaError(DECODE, "PIPELINE_ERROR_DECODE"));
      this.network = IDLE;
      this.update();
      this.say("error");
    }

    /** What is to be heard next is there. */
    prepared() {
      if (this.ready === NOTHING) return;
      const first = !this.#begun;
      this.#begun = true;
      if (this.seeking) {
        this.seeking = false;
        this.say("timeupdate", "seeked");
      }
      if (this.ready === ENOUGH) return;
      this.ready = ENOUGH;
      if (first) this.say("loadeddata");
      this.say("canplay");
      if (this.#automatic && this.paused && this.el.hasAttribute("autoplay")) {
        this.paused = false;
        this.say("play");
      }
      if (!this.paused) this.#begins();
      this.say("canplaythrough");
      this.update();
    }

    #begins() {
      const plays = this.#promised();
      this.say("playing");
      this.later(() => plays.forEach((play) => play.resolve()));
    }

    lapped() { this.say("seeking", "timeupdate", "seeked"); }

    over() {
      if (this.el.hasAttribute("loop")) return this.seek(0); // said just now
      this.place = this.duration;
      this.say("timeupdate");
      if (!this.paused) {
        this.paused = true;
        this.say("pause");
        this.#broken();
      }
      this.say("ended");
      this.update();
    }

    lasts(seconds: number) {
      if (seconds === this.duration) return;
      this.duration = seconds;
      this.say("durationchange");
    }

    // ---- from the page

    get time() { return this.place ?? Math.min(native!.mediaTime(this.id), this.duration); }
    get #atEnd() { return this.ready >= METADATA && !this.seeking && this.time >= this.duration; }
    get ended() { return this.#atEnd && !this.el.hasAttribute("loop"); }

    seek(to: number) {
      if (this.ready === NOTHING) { this.place = to; return; }
      const time = Math.min(Math.max(to, 0), this.duration);
      this.turn++;
      this.seeking = true;
      this.ready = METADATA;
      this.place = undefined;
      native!.mediaSeek(this.id, time);
      this.say("seeking");
      if (!this.paused) this.say("waiting");
      this.update();
    }

    play(): Promise<void> {
      if (this.error?.code === NOT_SUPPORTED) return Promise.reject(new DOMException("The element has no supported sources.", "NotSupportedError"));
      const played = new Promise<void>((resolve, reject) => { this.#plays.push({ resolve, reject }); });
      if (this.network === EMPTY) this.select();
      if (this.#atEnd) this.seek(0);
      this.#automatic = false;
      if (this.paused) {
        this.paused = false;
        this.say("play");
        if (this.ready === ENOUGH) this.#begins();
        else this.say("waiting");
      } else if (this.ready === ENOUGH) {
        const plays = this.#promised();
        this.later(() => plays.forEach((play) => play.resolve()));
      }
      this.#waiting?.();
      this.#waiting = undefined;
      this.update();
      return played;
    }

    pause() {
      if (this.network === EMPTY) this.select();
      this.#automatic = false;
      if (this.paused) return;
      this.paused = true;
      this.say("timeupdate", "pause");
      this.#broken();
      this.update();
    }
    #broken() {
      const plays = this.#promised();
      this.later(() => plays.forEach((play) => play.reject(new DOMException("The play() request was interrupted by a call to pause().", "AbortError"))));
    }

    setVolume(volume: number, muted: boolean) {
      if (volume === this.volume && muted === this.muted) return;
      this.volume = volume; this.muted = muted;
      native?.mediaVolume(this.id, muted ? 0 : volume);
      this.say("volumechange");
    }

    setRate(rate: number) {
      if (rate === this.rate) return;
      this.rate = rate;
      if (rate > 0) this.turn++;
      native?.mediaSpeed(this.id, rate);
      this.say("ratechange");
    }
  }

  // (In its turn: the page hears of what came before while the element is still in that state.)
  native?.mediaHandler((id, event, value) => {
    const player = busy.get(id), turn = player?.turn;
    player?.later(() => {
      if (event === "opened") player.opened(value!);
      else if (event === "failed") player.failed();
      else if (event === "duration") player.lasts(value!);
      else if (turn !== player.turn) return;
      else if (event === "ready") player.prepared();
      else if (event === "lapped") player.lapped();
      else player.over();
    });
  });

  // ---------------------------------------------------------------- the elements

  const { HTMLMediaElement, HTMLAudioElement } = g, proto = HTMLMediaElement.prototype;
  const players = new WeakMap<object, Player>();
  const player = (el: object) => {
    let its = players.get(el);
    if (!its) players.set(el, its = new Player(el));
    return its;
  };
  const property = (name: string, get: (its: Player) => unknown, put?: (its: Player, value: any) => void) => Object.defineProperty(proto, name, {
    configurable: true, enumerable: true, get(this: object) { return get(player(this)); },
    ...(put && { set(this: object, value: any) { put(player(this), value); } }),
  });
  const file = (its: Player) => make(() => new TimeRanges(its.ready >= METADATA ? [[0, its.duration]] : []));
  property("error", (its) => its.error);
  property("currentSrc", (its) => its.address);
  property("networkState", (its) => its.network);
  property("readyState", (its) => its.ready);
  property("buffered", file);
  property("seekable", file);
  property("seeking", (its) => its.seeking);
  property("duration", (its) => its.duration);
  property("paused", (its) => its.paused);
  property("ended", (its) => its.ended);
  property("currentTime", (its) => its.time, (its, value) => its.seek(double("currentTime", value)));
  property("volume", (its) => its.volume, (its, value) => {
    const volume = double("volume", value);
    if (volume < 0 || volume > 1) throw new DOMException(`Failed to set the 'volume' property on 'HTMLMediaElement': The volume provided (${volume}) is outside the range [0, 1].`, "IndexSizeError");
    its.setVolume(volume, its.muted);
  });
  property("muted", (its) => its.muted, (its, value) => its.setVolume(its.volume, !!value));
  property("playbackRate", (its) => its.rate, (its, value) => {
    const rate = double("playbackRate", value);
    if (rate !== 0 && (rate < 0.0625 || rate > 16)) throw new DOMException(`Failed to set the 'playbackRate' property on 'HTMLMediaElement': The provided playback rate (${rate}) is not in the supported playback range.`, "NotSupportedError");
    its.setRate(rate);
  });
  property("defaultPlaybackRate", (its) => its.usualRate, (its, value) => {
    const rate = double("defaultPlaybackRate", value);
    if (rate === its.usualRate) return;
    its.usualRate = rate;
    its.say("ratechange");
  });
  // A sound that is played faster is higher.
  property("preservesPitch", () => false, () => {});
  Object.assign(proto, {
    load(this: object) { player(this).load(true); },
    play(this: object) { return player(this).play(); },
    pause(this: object) { player(this).pause(); },
    canPlayType(type: unknown) { return canPlay(type); },
  });
  constants(HTMLMediaElement, STATES);
  // For `createMediaElementSource` (runtime/js/audio.ts): the native node that plays the element in a context from now on, or
  // nothing where it has one. The element keeps the page's own object of it.
  Object.defineProperty(proto, "_source", { configurable: true, value(this: object, context: number, node?: object) {
    const its = player(this);
    if (node) { its.node = node; return; }
    if (its.connected) return;
    its.connected = true;
    return native!.mediaNode(its.id, context);
  } });

  // However an attribute is written, `src` begins another file and `loop` counts at once. Without `src` the file goes on.
  for (const name of ["setAttribute", "removeAttribute", "toggleAttribute"]) {
    const own = proto[name];
    Object.defineProperty(proto, name, { configurable: true, writable: true, value(this: any, ...said: any[]) {
      const result = own.apply(this, said), attribute = `${said[0]}`.toLowerCase();
      if (attribute === "loop") native?.mediaLoop(player(this).id, this.hasAttribute("loop"));
      else if (attribute === "src" && this.hasAttribute("src")) player(this).load();
      return result;
    } });
  }
  g.Audio = function Audio(...said: unknown[]) {
    if (!new.target) throw new TypeError("Failed to construct 'Audio': Please use the 'new' operator, this DOM object constructor cannot be called as a function.");
    const el = doc.createElement("audio");
    el.setAttribute("preload", "auto");
    if (said[0] !== undefined) el.setAttribute("src", `${said[0]}`);
    return el;
  };
  Object.defineProperty(g.Audio, "name", { value: "Audio", configurable: true });
  g.Audio.prototype = HTMLAudioElement.prototype;
  Object.assign(g, { MediaError, TimeRanges });

  // What is written with its file loads it too: in the page, in markup of a script's, as a copy, with a `<source>`.
  doc.querySelectorAll("audio,video").forEach((el) => player(el).found());
  const page = Object.getPrototypeOf(doc), { createElement } = page;
  page.createElement = function (this: Document, ...said: [any, any?]) {
    const el = createElement.apply(this, said);
    // (Markup is read into a document of its own, and only then belongs to the page.)
    if (el instanceof HTMLMediaElement) queueMicrotask(() => { if (el.ownerDocument === doc) player(el).found(); });
    return el;
  };
}
