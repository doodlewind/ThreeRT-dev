// ThreeRT native runtime (web-platform globals for JavaScriptCore guests):
// events, timers, console, web utilities, window surface, Canvas 2D, and networking.
//
// Dependencies point one way: runtime/js never imports webgpu/js or renderer/.
// WebGPU builds boot through webgpu/js/index.ts, which calls installRuntime() then installWebGPU().
import * as events from "./core/events.ts";
import { fire } from "./core/fire.ts";
import * as timers from "./core/timers.ts";
import { console } from "./core/console.ts";
import * as web from "./core/web.ts";
import * as messages from "./core/messages.ts";
import * as win from "./core/window.ts";
import * as session from "./core/session.ts";
import { installCanvas2D } from "./canvas2d.ts";
import { surfaces, type ImageHost } from "./shared/surfaces.ts";
import { installNet } from "./net.ts";
import { installAudio } from "./audio.ts";
import { installThreeRTCapabilities } from "./core/capabilities.ts";
import { installOS } from "./os.ts";
import { installWasm } from "./core/wasm.ts";
import { installWorkerScope, Worker } from "./worker.ts";

export * from "./core/capabilities.ts";
export type * from "./os.ts";

let installed = false;

// ImageLoader / TextureLoader use an img event target even without a layout
// engine. Share Canvas2D's decoder, cancellation and native image lifetime.
class RuntimeImage extends events.EventTarget implements ImageHost {
  _imageId = 0;
  naturalWidth = 0;
  naturalHeight = 0;
  complete = true;
  crossOrigin: string | null = null;
  private source = "";
  private displayWidth?: number;
  private displayHeight?: number;

  constructor(width?: number, height?: number) {
    super();
    this.displayWidth = width;
    this.displayHeight = height;
  }
  get width() { return this.displayWidth ?? this.naturalWidth; }
  set width(value: number) { this.displayWidth = value; }
  get height() { return this.displayHeight ?? this.naturalHeight; }
  set height(value: number) { this.displayHeight = value; }
  get src() { return this.source; }
  set src(value: string) {
    this.source = String(value);
    const old = this._imageId;
    this._imageId = this.naturalWidth = this.naturalHeight = 0;
    this.complete = false;
    surfaces.loadImage!(this, this.source, old);
  }
  _loaded(id: number, width: number, height: number) {
    this._imageId = id;
    this.naturalWidth = width;
    this.naturalHeight = height;
    this.complete = true;
    fire(this, new events.Event("load"));
  }
  _failed() {
    this.complete = true;
    fire(this, new events.Event("error"));
  }
}
events.defineHandlers(RuntimeImage.prototype, ["load", "error"]);

/** What a window and a worker both have. */
function installShared(g: any) {
  g.self = g;
  g.console = console;

  // events
  for (const k of ["Event", "CustomEvent", "ErrorEvent", "MessageEvent", "CloseEvent", "ProgressEvent", "EventTarget"] as const) g[k] = (events as any)[k];
  g.DOMException = events.DOMExceptionImpl;

  // the global object is an EventTarget whose methods are called without it too
  const { addEventListener, removeEventListener, dispatchEvent, _fire, _eventParent } = events.EventTarget.prototype;
  for (const [name, method] of Object.entries({ addEventListener, removeEventListener, dispatchEvent, _fire, _eventParent })) g[name] = (method as Function).bind(g);

  // timers
  Object.assign(g, {
    setTimeout: timers.setTimeout, setInterval: timers.setInterval, clearTimeout: timers.clearTimeout, clearInterval: timers.clearInterval,
    queueMicrotask: timers.queueMicrotask,
    reportError: events.reportError,
  });

  // performance
  const marks = new Map<string, number>();
  g.performance = {
    now: () => __native.sys.now(),
    timeOrigin: Date.now() - __native.sys.now(),
    mark: (n: string) => { marks.set(n, __native.sys.now()); },
    measure: () => {},
    getEntriesByName: () => [],
    getEntriesByType: (type: string) => type === "navigation"
      ? [{ name: session.location.href, entryType: type, startTime: 0, duration: __native.sys.now(), type: session.navigationType }] : [],
    clearMarks: () => marks.clear(), clearMeasures: () => {},
    memory: undefined,
    toJSON() { return {}; },
  };

  // web utilities
  const { structuredClone, MessagePort, MessageChannel, BroadcastChannel } = messages;
  Object.assign(g, {
    URL: web.URL, URLSearchParams: web.URLSearchParams, TextEncoder: web.TextEncoder, TextDecoder: web.TextDecoder,
    atob: web.atob, btoa: web.btoa, crypto: web.crypto, AbortController: web.AbortController, AbortSignal: web.AbortSignal,
    location: session.location, navigator: win.navigator, structuredClone, MessagePort, MessageChannel, BroadcastChannel,
  });
  Object.defineProperties(g, {
    isSecureContext: { value: true, configurable: true },
    origin: { get: () => session.location.origin, configurable: true },
  });

  // WebAssembly's promise APIs settle without the platform run loop (see core/wasm.ts)
  installWasm();

  if (__native.net || __native.sys.readAsset) installNet();
  if (__native.workers) g.Worker = Worker;
}

/** The global object of a worker, on its own thread (worker.ts). The renderers' runtimes put nothing else there. */
export function installWorker() {
  const g = globalThis as any;
  installShared(g);
  g.__rt = { timers: timers.runTimers, ...installWorkerScope(g) };
}

export function installRuntime() {
  if (installed) return;
  installed = true;

  const g = globalThis as any;
  installShared(g);
  g.window = g; g.top = g; g.parent = g; g.frames = g;

  for (const k of ["UIEvent", "FocusEvent", "MouseEvent", "PointerEvent", "WheelEvent", "KeyboardEvent",
    "InputEvent", "CompositionEvent", "SubmitEvent", "ToggleEvent"] as const) g[k] = (events as any)[k];
  Object.assign(g, session.sessionEvents);

  const windowTarget: events.EventTarget = g;
  session.installSession(windowTarget);
  events.defineHandlers(g, [...events.HANDLER_TYPES, "beforeunload", "unload", "pagehide", "pageshow", "message", "messageerror", "online", "offline", "popstate", "hashchange", "storage", "unhandledrejection"]);

  Object.assign(g, {
    requestAnimationFrame: timers.requestAnimationFrame, cancelAnimationFrame: timers.cancelAnimationFrame,
    requestIdleCallback: (cb: any) => timers.setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 8 }), 1),
    cancelIdleCallback: timers.clearTimeout,
  });

  // window surface
  Object.defineProperties(g, {
    innerWidth: { get: () => win.viewport.width, configurable: true },
    innerHeight: { get: () => win.viewport.height, configurable: true },
    outerWidth: { get: () => win.viewport.width, configurable: true },
    outerHeight: { get: () => win.viewport.height, configurable: true },
    devicePixelRatio: { get: () => win.viewport.dpr, configurable: true },
    scrollX: { value: 0, configurable: true }, scrollY: { value: 0, configurable: true },
    pageXOffset: { value: 0, configurable: true }, pageYOffset: { value: 0, configurable: true },
    screenX: { value: 0, configurable: true }, screenY: { value: 0, configurable: true },
    closed: { value: false, configurable: true },
    name: { value: "", writable: true, configurable: true },
  });
  Object.assign(g, {
    history: session.history, screen: win.screen,
    localStorage: win.localStorage, sessionStorage: win.sessionStorage, Storage: win.Storage,
    matchMedia: win.matchMedia, MediaQueryList: win.MediaQueryList, MediaQueryListEvent: win.MediaQueryListEvent,
    alert: win.alert, confirm: win.confirm, prompt: win.prompt, open: win.open,
    close: () => __native.sys.closeWindow(), focus: () => {}, blur: () => {}, scrollTo: () => {}, scroll: () => {}, scrollBy: () => {},
    print: () => {}, stop: () => {}, postMessage: messages.postMessage,
  });

  // optional native subsystems (only mounted when the host installs them on __native)
  installCanvas2D();
  if (__native.c2d && !g.Image) Object.assign(g, { Image: RuntimeImage, HTMLImageElement: RuntimeImage });
  installThreeRTCapabilities().setStorageFeatures(win.localStoragePersists ? ["local", "persistent"] : ["local"]);
  if (__native.sys.memory) installThreeRTCapabilities().addMemorySource(__native.sys.memory);
  if (__native.audio) installAudio();
  installOS(); // ThreeRT.os: app icons, wallpaper, appearance... (empty without __native.os)

  // Minimal document surface for libraries (three.js, UI helpers) without a browser DOM.
  const documentTarget = new events.EventTarget() as events.EventTarget & { _hidden?: boolean };
  documentTarget._eventParent = () => windowTarget;
  let focused = true;
  windowTarget.addEventListener("focus", () => { focused = true; });
  windowTarget.addEventListener("blur", () => { focused = false; });
  g.document = Object.assign(documentTarget, {
    get hidden() { return !!documentTarget._hidden; },
    get visibilityState() { return documentTarget._hidden ? "hidden" : "visible"; },
    hasFocus: () => focused,
    referrer: session.referrer,
    get title() { return __boot.title ?? ""; },
    set title(_v: string) { /* the shell owns the window title */ },
    documentElement: { lang: "", style: {} },
    fonts: surfaces.fonts,
    createElement(tag: string) {
      if (String(tag).toLowerCase() === "img" && g.Image) return new g.Image();
      if (String(tag).toLowerCase() === "canvas") return new g.OffscreenCanvas(300, 150);
      throw new DOMException(`no DOM in this runtime: <${tag}>`, "NotSupportedError");
    },
    createElementNS(_namespace: string | null, tag: string) { return g.document.createElement(tag); },
  });

  g.__rt = {
    boot() {},
    timers: timers.runTimers,
    frame(now: number) { timers.runFrame(now); },
    pendingFrames() { return timers.pendingFrames(); },
    windowEvent(name: string, ...data: number[]) {
      // (A page's document takes the place of the minimal one: runtime/dom/document.ts.)
      win.windowEvent(windowTarget, g.document, name, data);
    },
    unload() {
      return session.unload(() => win.windowEvent(windowTarget, g.document, "visibility", [0]));
    },
  };
}
