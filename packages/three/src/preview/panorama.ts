/** Optional, explicitly still view. Six 90° captures, ordered front, right,
 * back, left, zenith, nadir. No graphics context, geometry or page-level listeners.
 * The host owns size, controls, labels and the choice to offer live rendering. */
export async function panorama(
  host: HTMLElement, faces: readonly string[], progress: (done: number, total: number) => void, signal: AbortSignal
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
  let angle = 0, pitch = 0, focal = 1;
  function update() {
    focal = Math.max(1, host.clientWidth / 2.1, host.clientHeight / 1.55);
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
    if (e.key === "Home") turn(-angle, -pitch);
    else if (e.key === "ArrowRight") turn(8, 0);
    else if (e.key === "ArrowLeft") turn(-8, 0);
    else if (e.key === "ArrowUp") turn(0, 6);
    else if (e.key === "ArrowDown") turn(0, -6);
    else return;
    e.preventDefault();
  }, { signal });
}
