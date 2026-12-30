// `Worker`: a script on a thread and in an engine of its own (runtime/crates/worker), and what it finds there. A worker runs
// this same runtime, with `__boot.worker`: it has timers, `fetch`, messages, `crypto` and WebAssembly as a page has them, and
// neither a window nor a document.
import { cancelTimers, setTimeout } from "./core/timers.ts";
import { defineHandlers, DOMExceptionImpl as DOMException, ErrorEvent, Event, EventTarget, onUncaught, placeOf, reportError, uncaught } from "./core/events.ts";
import { fire } from "./core/fire.ts";
import { Line } from "./core/line.ts";
import { type Arrived, deliver, list, needsOne, options } from "./core/messages.ts";
import { location } from "./core/session.ts";
import { URL } from "./core/web.ts";
import { fetch, loadNow } from "./net.ts";

/** An error as it is told to the other side. */
interface Told { message: string; filename: string; lineno: number; colno: number }

const { sys } = __native;

/** `postMessage(message, transfer)` or `(message, { transfer })`. */
const handed = (how: any) => list(options(how)[Symbol.iterator] ? how : options(how).transfer);

/** What came with the page, as text: a game may have thousands of files, and start several workers. */
let files: string | undefined;

export class Worker extends EventTarget {
  declare onmessage: ((e: MessageEvent) => void) | null;
  declare onmessageerror: ((e: MessageEvent) => void) | null;
  declare onerror: ((e: ErrorEvent) => void) | null;
  /** 0: the system had no thread for it. Null: it has ended. */
  private id: number | null = 0;
  private readonly line = new Line((text, buffers) => { if (this.id) __native.workers!.post(this.id, text, buffers); }, 0, {
    message: message => deliver(this, message),
    error: ({ data }) => {
      // (The worker has logged it.)
      const { message, filename, lineno, colno } = data as Told;
      if (fire(this, new ErrorEvent("error", { message, filename, lineno, colno, error: null, cancelable: true }))) {
        uncaught(Object.assign(new Error(message), { stack: "", sourceURL: filename, line: lineno, column: colno }));
      }
    },
  });

  constructor(address: string | URL, how?: WorkerOptions) {
    super();
    if (!arguments.length) throw new TypeError("Failed to construct 'Worker': 1 argument required, but only 0 present.");
    const { type = "classic", name = "" } = options(how);
    if (type !== "classic" && type !== "module") throw new TypeError(`Failed to construct 'Worker': The provided value '${type}' is not a valid enum value of type WorkerType.`);
    const said = String(address);
    let url: URL;
    try { url = new URL(said, location.href); }
    catch { throw new DOMException(`Failed to construct 'Worker': '${said}' is not a valid URL.`, "SyntaxError"); }
    const failed = (why: unknown) => {
      if (this.id === null) return;
      this.terminate();
      sys.log("error", `Worker ${url.href}: ${why}`);
      fire(this, new Event("error"));
    };
    const boot = JSON.stringify({ ...__boot, visit: undefined, url: url.href, worker: String(name) });
    files ??= JSON.stringify(sys.files ?? {});
    try {
      this.id = __native.workers!.start(`${boot.slice(0, -1)},"files":${files}}`, (text, buffers) => {
        if (text === undefined) this.ended(); else this.line.hear(text, buffers!);
      });
    } catch (e) { setTimeout(() => failed(e), 0); return; }
    // It has begun to set itself up, and keeps what is sent to it until it has its script.
    const script = async () => {
      if (url.protocol !== "data:" && url.origin !== location.origin) throw "A page runs only its own scripts.";
      const response = await fetch(url.href);
      if (!response.ok) throw `The script could not be loaded (${response.status}).`;
      return response.text();
    };
    script().then(source => this.line.say("start", [source, type])).catch(failed);
  }

  postMessage(message: any, how?: any) {
    needsOne("postMessage' on 'Worker", arguments.length);
    this.line.say("message", message, handed(how));
  }

  terminate() {
    if (this.id) __native.workers!.stop(this.id);
    this.ended();
  }

  private ended() {
    this.id = null;
    this.line.end();
  }
  get [Symbol.toStringTag]() { return "Worker"; }
}
defineHandlers(Worker.prototype, ["message", "messageerror", "error"]);

// ---------------------------------------------------------------- in a worker

/** Runs a script here. What it declares at the top level is there for the scripts after it. */
function evaluate(source: string, url: string) {
  const thrown = sys.evaluate!(source, url);
  if (thrown) throw thrown[0];
}

/** A module in one piece, as bundlers leave them. The engine takes scripts only: what a module has more than one is that it
 *  can wait at its top level and knows its address. */
const asScript = (module: string) =>
  `(async () => { "use strict"; ${module.replace(/\bimport\s*\.\s*meta\b/g, "({ url: self.location.href })")}\n})().catch(reportError);`;

function told(error: any): Told {
  const message = error?.message !== undefined && error?.name !== "Error" ? `${error.name}: ${error.message}` : String(error?.message ?? error);
  const place = placeOf(error);
  return { message, ...place, filename: place.filename || location.href };
}

/** Makes the global object that of a worker, and returns what the host calls. (What it has in common with a window is there:
 *  index.ts.) */
export function installWorkerScope(g: any) {
  const owner = __native.owner!;
  sys.files = __boot.files;

  /** What has come before the script. */
  let early: Arrived[] | undefined = [];
  const next = () => {
    const message = early!.shift();
    if (!message) { early = undefined; return; }
    deliver(g, message);
    setTimeout(next, 0);
  };
  const line = new Line((text, buffers) => owner.post(text, buffers), 1, {
    start({ data: [source, type] }) {
      try { evaluate(type === "module" ? asScript(source) : source, location.href); } catch (e) {
        if (type === "module" && /^\s*(?:import|export)\b/m.test(source)) sys.log("error", `${location.href} is not in one piece: a worker's module has to be bundled with what it imports.`);
        reportError(e);
      }
      next();
    },
    message(message) { if (early) early.push(message); else deliver(g, message); },
  });

  g.onerror = null;
  let telling = false;
  onUncaught(error => {
    const what = told(error);
    // An error of those who are told of one goes to the other side at once.
    if (!telling) {
      telling = true;
      let settled = false;
      // (Unlike other handlers, this one gets no event, and says that the matter is settled by returning true.)
      try { settled = typeof g.onerror === "function" && g.onerror(what.message, what.filename, what.lineno, what.colno, error) === true; } catch (e) { reportError(e); }
      settled ||= !fire(g, new ErrorEvent("error", { ...what, error, cancelable: true }));
      telling = false;
      if (settled) return;
    }
    line.say("error", what);
  });
  defineHandlers(g, ["message", "messageerror"]);

  class WorkerGlobalScope { static [Symbol.hasInstance](v: unknown) { return v === g; } }
  class DedicatedWorkerGlobalScope extends WorkerGlobalScope {}
  Object.assign(g, {
    WorkerGlobalScope, DedicatedWorkerGlobalScope,
    name: __boot.worker,
    postMessage(message: any, how?: any) {
      needsOne("postMessage' on 'DedicatedWorkerGlobalScope", arguments.length);
      line.say("message", message, handed(how));
    },
    close() {
      owner.close();
      cancelTimers();
    },
    importScripts(...addresses: unknown[]) {
      for (const url of addresses.map(address => new URL(String(address), location.href))) {
        const source = loadNow(url);
        if (source === null) throw new DOMException(`Failed to execute 'importScripts' on 'WorkerGlobalScope': The script at '${url.href}' failed to load.`, "NetworkError");
        evaluate(source, url.href);
      }
    },
  });
  return { receive: (text: string, buffers: ArrayBuffer[]) => line.hear(text, buffers) };
}
