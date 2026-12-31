/** Camera angles in degrees, relative to the horizontal front face. */
export type PanoramaOptions = {
  pitch?: number;
  /** Optional vertical field of view in degrees. Recomputed on resize. */
  fov?: (aspect: number) => number;
  onTurn?: (yaw: number, pitch: number) => void;
};

/** Optional, explicitly still view. Six 90° captures, ordered front, right,
 * back, left, zenith, nadir. No graphics context, geometry or page-level listeners.
 * The host owns size, controls, labels and the choice to offer live rendering. */
export async function panorama(
  host: HTMLElement, faces: readonly string[], progress: (done: number, total: number) => void, signal: AbortSignal,
  options: PanoramaOptions = {}
) {
  signal.throwIfAborted();
  if (faces.length !== 6) throw new RangeError("A panorama needs six faces");
  let count = 0;
  const cube = document.createElement("div");
  cube.style.cssText = "position:absolute;left:50%;top:50%;width:0;height:0;transform-style:preserve-3d;transform-origin:center";
  const images = faces.map((url, i) => {
    const img = new Image();
    img.alt = "";
    img.draggable = false;
    const turn = i < 4 ? "rotateY(" + (-90 * i) + "deg)" : "rotateX(" + (i === 4 ? -90 : 90) + "deg)";
    // A one pixel overlap covers rasterisation at shared edges.
    img.style.cssText = "position:absolute;pointer-events:none;left:-512.5px;top:-512.5px;width:1025px;height:1025px;max-width:none;backface-visibility:hidden;transform:" + turn + " translateZ(-512px)";
    img.src = url;
    cube.append(img);
    return img;
  });
  const resize = new ResizeObserver(update);
  const clear = () => {
    resize.disconnect();
    cube.remove();
    for (const image of images) image.removeAttribute("src");
    host.style.removeProperty("perspective");
  };
  signal.addEventListener("abort", clear, { once: true });
  const start = Math.max(-80, Math.min(80, options.pitch ?? 0));
  let angle = 0, pitch = start, focal = 1;
  function update() {
    const { clientWidth: w, clientHeight: h } = host;
    const fov = options.fov?.(w / Math.max(1, h));
    focal = fov && fov > 0 && fov < 180
      ? Math.max(1, h / (2 * Math.tan(fov * Math.PI / 360)))
      : Math.max(1, w / 2.1, h / 1.55);
    host.style.perspective = focal + "px";
    cube.style.transform = "translateZ(" + focal + "px) rotateX(" + pitch + "deg) rotateY(" + angle + "deg)";
  }
  try {
    progress(0, 6);
    await Promise.all(images.map(async img => {
      await img.decode();
      signal.throwIfAborted();
      if (!img.naturalWidth || img.naturalWidth !== img.naturalHeight) throw new Error("Invalid panorama face");
      progress(++count, 6);
    }));
    signal.throwIfAborted();
  } catch (e) {
    signal.removeEventListener("abort", clear);
    clear();
    throw e;
  }
  host.append(cube);
  resize.observe(host);
  update();
  let drag: { id: number; x: number; y: number } | undefined;
  function turn(dx: number, dy: number) {
    angle = (angle + dx) % 360;
    pitch = Math.min(80, Math.max(-80, pitch + dy));
    update();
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
