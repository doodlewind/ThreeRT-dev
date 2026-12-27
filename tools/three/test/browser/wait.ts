// A page of a browser that a script can wait for, as the desktop's host waits for its view. The browser is spoken to in
// a thread of its own while this one stands still. That thread also serves the files, which the page may need meanwhile.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isMainThread, MessageChannel, type MessagePort, receiveMessageOnPort, Worker, workerData } from "node:worker_threads";

export type Files = Record<string, [mime: string, text: string | Uint8Array, wait?: number]>;
type Order = { files: Files } | { page: string; text: string; answer: boolean } | { join: string; port: number };
interface Start { wait: MessageChannel | { port: MessagePort; flag: Int32Array } }

/** One for all pages: a thread and a server. */
export async function waiting() {
  const { port1, port2 } = new MessageChannel(), flag = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(new URL(import.meta.url), { workerData: { wait: { port: port2, flag } }, transferList: [port2] });
  worker.unref();
  function order(what: Order): any {
    Atomics.store(flag, 0, 0);
    port1.postMessage(what);
    if (Atomics.wait(flag, 0, 0, 10_000) === "timed-out") throw new Error("the browser does not answer");
    const { error, value } = receiveMessageOnPort(port1)!.message;
    if (error) throw new Error(error);
    return value;
  }
  const port: number = order({ files: {} });
  return {
    address: `http://localhost:${port}/`,
    /** Files the server has from now on, some after a while. */
    serve: (files: Files) => { order({ files }); },
    join: (page: string, port: number) => { order({ join: page, port }); },
    ask: (page: string, text: string): string => order({ page, text, answer: true }),
    tell: (page: string, text: string) => { order({ page, text, answer: false }); },
  };
}

if (!isMainThread && (workerData as Start | undefined)?.wait) {
  const { port, flag } = (workerData as Start).wait as { port: MessagePort; flag: Int32Array };
  let files: Files = {}, last = 0;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const [mime, text, wait] = files[new URL(request.url!, "http://localhost").pathname] ?? ["text/html", "<!doctype html><html><head></head><body></body></html>"];
    setTimeout(() => { response.writeHead(200, { "content-type": mime }); response.end(text); }, wait ?? 0);
  });
  const sockets = new Map<string, WebSocket>(), waits = new Map<number, (answer: any) => void>();
  /** (Those of one page arrive in their order.) */
  const evaluate = (page: string, expression: string) => new Promise<any>((done) => {
    waits.set(++last, done);
    sockets.get(page)!.send(JSON.stringify({ id: last, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  });
  async function run(what: Order) {
    if ("files" in what) {
      files = { ...files, ...what.files };
      if (!server.listening) await new Promise<void>((done) => server.listen(0, "localhost", done));
      return (server.address() as { port: number }).port;
    }
    if ("join" in what) {
      const socket = new WebSocket(`ws://127.0.0.1:${what.port}/devtools/page/${what.join}`);
      socket.onmessage = (e) => { const said = JSON.parse(e.data as string); waits.get(said.id)?.(said); waits.delete(said.id); };
      await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
      sockets.set(what.join, socket);
      return;
    }
    const { result } = await evaluate(what.page, `hear(${JSON.stringify(what.text)}, ${what.answer})`);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }
  port.on("message", async (what: Order) => {
    const answer = await run(what).then((value) => ({ value }), (error) => ({ error: `${error?.message ?? error}` }));
    port.postMessage(answer);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
  });
}
