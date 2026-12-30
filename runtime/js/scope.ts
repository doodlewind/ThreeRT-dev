// The global object, as far as a window (index.ts) and a worker (worker-scope.ts) both have it.
import * as events from "./core/events.ts";
import * as timers from "./core/timers.ts";
import { console } from "./core/console.ts";
import * as web from "./core/web.ts";
import * as messages from "./core/messages.ts";
import * as session from "./core/session.ts";
import { ImageData } from "./core/image-data.ts";
import { navigator } from "./core/window.ts";
import { installWasm } from "./core/wasm.ts";
import { installNet } from "./net.ts";
import { Worker } from "./worker.ts";

export function installShared(g: any) {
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
    location: session.location, navigator, structuredClone, MessagePort, MessageChannel, BroadcastChannel, ImageData,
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
