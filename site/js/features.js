// The moving pictures of the landing page's features. Each is a figure with its still in it and a muted clip over the
// still (`data-video`, and `data-video-sm` for a small screen), which plays while it is on screen. A button pauses it.
// With reduced motion or a data saver, or where a browser refuses to play, the still stays until the button is pressed.
const ICON = {
  pause: `<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="2" y="1.5" width="3" height="9" fill="currentColor"/><rect x="7" y="1.5" width="3" height="9" fill="currentColor"/></svg>`,
  play: `<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 1.5v9l7.5-4.5z" fill="currentColor"/></svg>`,
};

export function loop(el) {
  const d = el.dataset, button = document.createElement("button"), v = document.createElement("video");
  Object.assign(v, { muted: true, loop: true, playsInline: true, preload: "none", disablePictureInPicture: true });
  for (const name of ["muted", "playsinline"]) v.setAttribute(name, "");
  v.setAttribute("aria-hidden", "true");
  button.type = "button";
  button.className = "pp";
  el.append(v, button);
  let visible = false, paused = matchMedia("(prefers-reduced-motion: reduce)").matches || !!navigator.connection?.saveData;
  const show = () => {
    button.innerHTML = paused ? ICON.play : ICON.pause;
    button.setAttribute("aria-label", paused ? "Play the clip" : "Pause the clip");
  };
  const run = () => {
    show();
    if (!visible || paused) return v.pause();
    if (!v.getAttribute("src")) v.src = el.clientWidth * (devicePixelRatio || 1) > 900 ? d.video : d.videoSm || d.video;
    v.play().catch((e) => { if (e.name === "NotAllowedError") { paused = true; show(); } });
  };
  v.addEventListener("playing", () => el.classList.add("playing"));
  button.addEventListener("click", () => { paused = !paused; run(); });
  new IntersectionObserver(([en]) => { visible = en.isIntersecting; run(); }, { threshold: 0.1 }).observe(el);
  show();
  return v;
}

/** So many seconds the reel has of each feature (site/tools/features.ts). */
const SECONDS = 4;

/** The reel under the headline, and the list of what is in it: the one on screen is lit and fills up. Pointing at one
 * brings it on screen, and following it leads to its section. */
export function stage(el, links) {
  const v = loop(el);
  let lit = -1;
  const draw = () => {
    const k = Math.min(Math.floor(v.currentTime / SECONDS), links.length - 1);
    if (k !== lit) links.forEach((a, i) => a.classList.toggle("on", i === k));
    lit = k;
    links[k].style.setProperty("--p", String((v.currentTime / SECONDS) % 1));
    if (!v.paused) requestAnimationFrame(draw);
  };
  v.addEventListener("playing", draw);
  v.addEventListener("seeked", draw);
  links.forEach((a, k) => {
    const go = () => { if (v.readyState && k !== lit) v.currentTime = k * SECONDS + 0.02; };
    a.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") go(); });
    a.addEventListener("focus", () => { if (a.matches(":focus-visible")) go(); });
  });
}
