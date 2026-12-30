// `Worker`: a script on a thread and in an engine of its own (runtime/crates/worker). What it finds there: worker-scope.ts.
import { setTimeout } from "./core/timers.ts";
import { defineHandlers, DOMExceptionImpl as DOMException, ErrorEvent, Event, EventTarget, uncaught } from "./core/events.ts";
import { fire } from "./core/fire.ts";
import { Line } from "./core/line.ts";
import { deliver, list, needsOne, options } from "./core/messages.ts";
import { location } from "./core/session.ts";
import { URL } from "./core/web.ts";
import { fetch } from "./net.ts";

/** The runtime of a worker, worker-scope.ts as one script (tools/worker-runtime.ts). A worker knows no other than its own. */
declare const __THREERT_WORKER_RUNTIME__: string | undefined;

/** An error as it is told to the other side. */
export interface Told { message: string; filename: string; lineno: number; colno: number }

const { sys } = __native;
/** What the host has said of the page. The player of an app takes it away before the game begins (android/runtime/player.ts). */
const boot = __boot;

/** A request of a worker: as `__native.net.fetch` takes it. */
export type Asked = [id: number, method: string, url: string, headers: string[], body: unknown];
/** What came of it: as `__native.net` says it, the head and then the body, or no head and what went wrong. */
export type Answer = [id: number, head: unknown[], body: ArrayBuffer] | [id: number, head: null, error: string];

/** `postMessage(message, transfer)` or `(message, { transfer })`. */
export const handed = (how: any) => list(options(how)[Symbol.iterator] ? how : options(how).transfer);

/** The text of a script that a page may run. */
async function script(url: URL) {
  if (url.protocol !== "data:" && url.origin !== location.origin) throw "A page runs only its own scripts.";
  const response = await fetch(url.href);
  if (!response.ok) throw `The script could not be loaded (${response.status}).`;
  return response.text();
}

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
    fetch: ({ data }) => { this.answer(data); },
    // (`importScripts`: it waits for this.)
    load: ({ data }) => {
      script(new URL(data as string)).catch(why => { sys.log("error", `Worker script ${data}: ${why}`); return null; })
        .then(source => { if (this.id) __native.workers!.answer(this.id, source); });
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
    const own = JSON.stringify({ ...boot, visit: undefined, url: url.href, worker: String(name) });
    files ??= JSON.stringify(sys.files ?? {});
    try {
      this.id = __native.workers!.start(typeof __THREERT_WORKER_RUNTIME__ === "string" ? __THREERT_WORKER_RUNTIME__ : null,
        `${own.slice(0, -1)},"files":${files}}`, (text, buffers) => {
          if (text === undefined) this.ended(); else this.line.hear(text, buffers!);
        });
    } catch (e) { setTimeout(() => failed(e), 0); return; }
    // It has begun to set itself up, and keeps what is sent to it until it has its script.
    script(url).then(source => this.line.say("start", [source, type])).catch(failed);
  }

  postMessage(message: any, how?: any) {
    needsOne("postMessage' on 'Worker", arguments.length);
    this.line.say("message", message, handed(how));
  }

  terminate() {
    if (this.id) __native.workers!.stop(this.id);
    this.ended();
  }

  /** Asks for the worker what it cannot ask for itself (worker-scope.ts). */
  private async answer([id, method, url, headers, body]: Asked) {
    let answer: Answer;
    try {
      const pairs = headers.flatMap((_, i) => i % 2 ? [] : [[headers[i], headers[i + 1]]]) as [string, string][];
      const response = await fetch(url, { method, headers: pairs, body: body as BodyInit });
      answer = [id, [response.status, response.statusText, [...response.headers].flat(), response.url, response.redirected, false], await response.arrayBuffer()];
    } catch (e) { answer = [id, null, String((e as Error)?.message ?? e)]; }
    if (this.id) this.line.say("answer", answer);
  }

  private ended() {
    this.id = null;
    this.line.end();
  }
  get [Symbol.toStringTag]() { return "Worker"; }
}
defineHandlers(Worker.prototype, ["message", "messageerror", "error"]);
