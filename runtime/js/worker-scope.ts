// The runtime of a worker, on its own thread: the global object that its script finds, and what the page that has started it
// (worker.ts) says to it. It has timers, `fetch`, messages, `crypto` and WebAssembly as a page has them, and neither a window
// nor a document. tools/worker-runtime.ts makes one script of it, which the runtime of a page brings along.
import { cancelTimers, runTimers, setTimeout } from "./core/timers.ts";
import { defineHandlers, DOMExceptionImpl as DOMException, ErrorEvent, onUncaught, placeOf, reportError } from "./core/events.ts";
import { fire } from "./core/fire.ts";
import { Line } from "./core/line.ts";
import { type Arrived, deliver, needsOne } from "./core/messages.ts";
import { location } from "./core/session.ts";
import { URL } from "./core/web.ts";
import { FETCH_BODY, FETCH_ERROR, FETCH_HEAD, loadNow, native as net } from "./net.ts";
import { installShared } from "./scope.ts";
import { type Answer, type Asked, handed, type Told } from "./worker.ts";

const g = globalThis as any, { sys } = __native, owner = __native.owner!;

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

sys.files = __boot.files;
installShared(g);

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
  answer({ data }) {
    const [id, head, body] = data as Answer;
    if (!head) { net!.dispatch(FETCH_ERROR, id, body); return; }
    net!.dispatch(FETCH_HEAD, id, ...head);
    net!.dispatch(FETCH_BODY, id, body);
  },
});

// Where the shell of an app gives the page its files (android/runtime/files.ts), a worker has them from its page. So it is
// with everything that the host makes no connections for itself.
if (net && !sys.readAsset) {
  const { features, fetch, fetchAbort } = net;
  net.fetch = (id, method, url, headers, body, redirect) => {
    if (features && new URL(url).origin !== location.origin) fetch(id, method, url, headers, body, redirect);
    else line.say("fetch", [id, method, url, headers, body] satisfies Asked);
  };
  net.fetchAbort = id => { if (features) fetchAbort(id); };
  if (!features) delete g.WebSocket;
}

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
      let source = loadNow(url);
      if (source === null) {
        line.say("load", url.href);
        source = owner.answer();
      }
      if (source === null) throw new DOMException(`Failed to execute 'importScripts' on 'WorkerGlobalScope': The script at '${url.href}' failed to load.`, "NetworkError");
      evaluate(source, url.href);
    }
  },
});

g.__rt = { timers: runTimers, receive: (text: string, buffers: ArrayBuffer[]) => line.hear(text, buffers) };
