import { accelerated, software, frame, type Projection } from "./projection.ts";

/** Camera angles in degrees, relative to the horizontal front face. */
export type PanoramaOptions = {
  pitch?: number;
  /** Optional vertical field of view in degrees. Recomputed on resize. */
  fov?: (aspect: number) => number;
  onTurn?: (yaw: number, pitch: number) => void;
};

/** Optional, explicitly still view. Six 90° captures, ordered front, right,
 * back, left, zenith, nadir. No scene geometry, WebGPU requirement or page-level listeners.
 * The host owns size, controls, labels and the choice to offer live rendering. */
export async function panorama(
  host: HTMLElement, faces: readonly string[], progress: (done: number, total: number) => void, signal: AbortSignal,
  options: PanoramaOptions = {}
) {
  await openPanorama(host, faces, progress, signal, options);
}

/** Keep a working still interactive until all six faces of the next one decode.
 * A newer selection supersedes pending work. A failure leaves the current view
 * and its input handlers alone. Pass a pitch to reset at a new camera position. */
export async function openPanorama(
  host: HTMLElement, faces: readonly string[], progress: (done: number, total: number) => void, signal: AbortSignal,
  options: PanoramaOptions = {}
) {
  signal.throwIfAborted();
  let canvas: HTMLCanvasElement | undefined, surface: Projection | undefined;
  let animation = 0, revision = 0;
  function dispose() {
    if (!canvas) return;
    canvas.removeEventListener("webglcontextlost", lost);
    surface?.dispose();
    surface = undefined;
    canvas.remove();
    canvas.width = canvas.height = 0;
    canvas = undefined;
  }
  function attach(images: HTMLImageElement[], allowGPU: boolean): void {
    let element = document.createElement("canvas");
    const gpu = allowGPU ? accelerated(element) : undefined;
    if (!gpu) element = document.createElement("canvas");
    const next = gpu ?? software(element);
    try {
      next.load(images);
    } catch (error) {
      next.dispose();
      if (gpu) return attach(images, false);
      throw error;
    }
    dispose();
    surface = next;
    canvas = element;
    canvas.dataset.projection = gpu ? "webgl2" : "2d";
    canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;touch-action:none;pointer-events:none";
    if (gpu) canvas.addEventListener("webglcontextlost", lost, { once: true });
    host.append(canvas);
  }
  function lost() {
    if (signal.aborted || !active.length) return;
    attach(active, false);
    update();
  }
  const release = (images: HTMLImageElement[]) => {
    for (const image of images) image.removeAttribute("src");
  };
  const resize = new ResizeObserver(update);
  let active: HTMLImageElement[] = [], pending: HTMLImageElement[] | undefined;
  const clear = () => {
    resize.disconnect();
    cancelAnimationFrame(animation);
    dispose();
    release(active);
    if (pending) release(pending);
    pending = undefined;
    active = [];
  };
  signal.addEventListener("abort", clear, { once: true });
  const clamp = (value: number) => Math.max(-80, Math.min(80, value));
  let start = clamp(options.pitch ?? 0);
  let angle = 0, pitch = start, focal = 1;
  function update() {
    const { clientWidth: w, clientHeight: h } = host;
    const fov = options.fov?.(w / Math.max(1, h));
    focal = fov && fov > 0 && fov < 180
      ? Math.max(1, h / (2 * Math.tan(fov * Math.PI / 360)))
      : Math.max(1, w / 2.1, h / 1.55);
    if (!surface || !canvas || w < 1 || h < 1) return;
    const budget = canvas.dataset.projection === "webgl2" ? 2400000 : 850000;
    const scale = Math.min(devicePixelRatio || 1, 2, Math.sqrt(budget / (w * h)), 3072 / Math.max(w, h));
    const f = frame(w, h, focal, angle, pitch, scale);
    if (canvas.width !== f.width) canvas.width = f.width;
    if (canvas.height !== f.height) canvas.height = f.height;
    surface.draw(f);
    canvas.dataset.yaw = String(angle);
    canvas.dataset.pitch = String(pitch);
    canvas.dataset.revision = String(revision);
  }
  async function replace(urls: readonly string[], report: typeof progress, resetPitch?: number) {
    signal.throwIfAborted();
    if (urls.length !== 6 || !urls.every(url => typeof url === "string" && url.length)) {
      throw new RangeError("A panorama needs six faces");
    }
    if (resetPitch !== undefined && !Number.isFinite(resetPitch)) throw new RangeError("Invalid pitch");
    if (pending) release(pending);
    const next = urls.map(url => {
      const img = new Image();
      if (new URL(url, document.baseURI).origin !== location.origin) img.crossOrigin = "anonymous";
      img.src = url;
      return img;
    });
    pending = next;
    const check = () => {
      signal.throwIfAborted();
      if (pending !== next) throw new DOMException("View superseded", "AbortError");
    };
    let count = 0;
    try {
      report(0, 6);
      await Promise.all(next.map(async img => {
        await img.decode();
        check();
        if (!img.naturalWidth || img.naturalWidth !== img.naturalHeight) throw new Error("Invalid panorama face");
        report(++count, 6);
      }));
      check();
      if (next.some(img => img.naturalWidth !== next[0].naturalWidth)) throw new Error("Mismatched panorama faces");
      if (!surface) attach(next, true);
      else surface.load(next);
      revision++;
      release(active);
      active = next;
      if (resetPitch !== undefined) {
        angle = 0;
        pitch = start = clamp(resetPitch);
      }
      update();
    } catch (e) {
      if (active !== next) release(next);
      throw signal.aborted ? signal.reason : e;
    } finally {
      if (pending === next) pending = undefined;
    }
  }
  try {
    await replace(faces, progress);
    signal.throwIfAborted();
  } catch (e) {
    signal.removeEventListener("abort", clear);
    clear();
    throw e;
  }
  resize.observe(host);
  update();
  let drag: { id: number; x: number; y: number } | undefined;
  function turn(dx: number, dy: number) {
    angle = (angle + dx) % 360;
    pitch = Math.min(80, Math.max(-80, pitch + dy));
    if (!animation) animation = requestAnimationFrame(() => {
      animation = 0;
      update();
    });
    options.onTurn?.(angle, pitch);
  }
  host.addEventListener("pointerdown", e => {
    if (drag || e.button !== 0) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
    host.setPointerCapture(e.pointerId);
  }, { signal });
  host.addEventListener("pointermove", e => {
    if (!drag || e.pointerId !== drag.id) return;
    const k = 180 / (Math.PI * focal);
    turn((drag.x - e.clientX) * k, (e.clientY - drag.y) * k);
    drag.x = e.clientX;
    drag.y = e.clientY;
  }, { signal });
  host.addEventListener("lostpointercapture", e => { if (drag?.id === e.pointerId) drag = undefined; }, { signal });
  host.addEventListener("keydown", e => {
    if (e.key === "Home") turn(-angle, start - pitch);
    else if (e.key === "ArrowRight") turn(8, 0);
    else if (e.key === "ArrowLeft") turn(-8, 0);
    else if (e.key === "ArrowUp") turn(0, 6);
    else if (e.key === "ArrowDown") turn(0, -6);
    else return;
    e.preventDefault();
  }, { signal });
  return {
    replace,
    cancel() {
      if (!pending) return;
      const batch = pending;
      pending = undefined;
      release(batch);
    }
  };
}

export type LoadingPanorama = PanoramaOptions & {
  /** The caller owns an initially hidden, dedicated container. */
  host: HTMLElement;
  faces: readonly string[];
  signal: AbortSignal;
  /** Avoid extra traffic for a quick or mostly completed load. */
  delayMs?: number;
  needed?: () => boolean;
  ready: () => void;
};

/** Let visitors look around while a larger live view loads. The panorama
 * is optional, never gates the renderer and never changes the live budget.
 * Close on success, failure or cancellation. Missing faces leave the poster. */
export function loadingPanorama(options: LoadingPanorama) {
  const { signal, host, faces, needed, ready, delayMs = 900 } = options;
  if (signal.aborted || faces.length !== 6) return () => {};
  const job = new AbortController();
  function close() {
    if (job.signal.aborted) return;
    signal.removeEventListener("abort", close);
    clearTimeout(timer);
    job.abort();
    host.hidden = true;
  }
  const timer = setTimeout(async () => {
    if (job.signal.aborted) return;
    if (needed && !needed()) return close();
    try {
      await panorama(host, faces, () => {}, job.signal, options);
      if (job.signal.aborted) return;
      host.hidden = false;
      ready();
    } catch { close(); }
  }, delayMs);
  signal.addEventListener("abort", close, { once: true });
  return close;
}
