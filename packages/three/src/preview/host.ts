import type { Progress } from "./progress.ts";

export type PreviewMessage<T> = { type: "progress"; progress: Progress } | { type: "error"; message: string } | { type: "support"; worker: boolean } | T;
export type StartVisit<V> = { type: "start"; visit: V; canvas: HTMLCanvasElement | OffscreenCanvas };
export type PreviewPort<V, I> = { input(data: StartVisit<V> | I): void; stop(): void };

type Host<V, I, O> = {
  canvas: HTMLCanvasElement; module: string; visit: V;
  /** The same module, for browsers which expose graphics APIs only on the page. */
  inline: () => Promise<{ connect(send: (out: PreviewMessage<O>) => void): PreviewPort<V, I> }>;
  message: (out: PreviewMessage<O>) => void;
  /** Own canvas.hidden for this visit. Size the renderer from the container, not the hidden canvas. */
  revealOnReady?: boolean;
  stalledMs?: number;
};

/** Start a visit behind one cover, using a separate execution context when possible.
 * A handshake precedes canvas transfer. A failed visit must be retried with a new canvas.
 * The watchdog may report a failure, but can never mark a visit ready. */
export function mountPreview<V, I, O>(options: Host<V, I, O>) {
  const { canvas, module, visit, message, stalledMs = 60000 } = options;
  let worker: Worker | undefined, port: PreviewPort<V, I> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stopped = false, started = false, ready = false;
  const queue: I[] = [];
  // A transferred canvas composited under a second canvas can stay transparent
  // on first reveal even after a GPU fence. Attach it to the visible page only
  // when the scene is ready, before the host dismisses the cover or focuses it.
  const managed = options.revealOnReady;
  if (managed) canvas.hidden = true;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (managed) canvas.hidden = true;
    clearTimeout(timeout);
    worker?.terminate();
    port?.stop();
    queue.length = 0;
  };
  const fault = (reason: string) => {
    if (stopped) return;
    stop();
    message({ type: "error", message: reason });
  };
  const watchdog = () => {
    clearTimeout(timeout);
    if (!stopped && !ready) timeout = setTimeout(() => {
      if (document.hidden) watchdog();
      else fault("No progress from the preview renderer");
    }, stalledMs);
  };
  const input = (data: I) => {
    if (stopped) return;
    if (!started) queue.push(data);
    else if (worker) worker.postMessage(data);
    else port?.input(data);
  };
  const flush = () => {
    started = true;
    for (const data of queue) input(data);
    queue.length = 0;
  };
  const receive = (out: PreviewMessage<O>) => {
    if (stopped) return;
    if (out && typeof out === "object" && "type" in out) {
      if (out.type === "error") { fault((out as { message: string }).message); return; }
      if (out.type === "progress") {
        const next = (out as { progress: Progress }).progress.ready;
        if (managed && next !== ready) canvas.hidden = !next;
        ready = next;
        watchdog();
      }
    }
    message(out);
  };
  async function inline() {
    worker?.terminate();
    worker = undefined;
    try {
      const api = await options.inline();
      if (stopped) return;
      port = api.connect(receive);
      port.input({ type: "start", canvas, visit });
      flush();
    } catch (e) { fault(String(e)); }
  }
  watchdog();
  if (typeof Worker === "function" && typeof canvas.transferControlToOffscreen === "function") {
    try {
      const w = worker = new Worker(module, { type: "module" });
      w.onerror = event => {
        if (w !== worker || stopped) return;
        if (started) fault(event.message || "Preview worker failed");
        else { event.preventDefault(); void inline(); }
      };
      w.onmessage = ({ data }: MessageEvent<PreviewMessage<O>>) => {
        if (w !== worker || stopped) return;
        if (started) { receive(data); return; }
        if (!data || typeof data !== "object" || !("type" in data) || data.type !== "support" || !(data as { worker: boolean }).worker) {
          void inline();
          return;
        }
        let surface: OffscreenCanvas;
        try { surface = canvas.transferControlToOffscreen(); }
        catch { void inline(); return; }
        try {
          w.postMessage({ type: "start", canvas: surface, visit }, [surface]);
          flush();
        } catch (e) { fault(String(e)); }
      };
    } catch { void inline(); }
  } else void inline();
  return { input, stop, get worker() { return !!worker; } };
}

/** A navigator may expose WebGPU while having no usable adapter. Probe
 * before downloading a renderer. A timeout can only select the fallback. */
export async function canDrawPreview(
  gpu: Pick<GPU, "requestAdapter"> | undefined, timeoutMs = 4500
): Promise<boolean> {
  if (!gpu) return false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const adapter = await Promise.race([
      gpu.requestAdapter({ powerPreference: "high-performance" }),
      new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), timeoutMs); })
    ]);
    return !!adapter;
  } catch { return false; }
  finally { clearTimeout(timeout); }
}
