// The mark in a web page. While the pointer is on it the path turns: its three bounces slide along the edges, out to the
// corners (for a moment the path is the mesh) and on, a third of a turn, leaving afterimages that catch up when it
// stops. It ends as it began, so it can go round again for as long as the pointer stays.
//
// brand/build.ts writes this file and what it needs of mark.ts as site/js/mark.js (a module) and site/brand/mark.js (a
// classic script that starts by itself). Colours are attributes, not style="", for pages whose CSP allows no inline style.
import { d, num } from "./draw.ts";
import { BOX, COLOR, inscribed, lightAxis, MARK, pathOf, SMALL, TURN, turning, type Triangle } from "./mark.ts";

const NS = "http://www.w3.org/2000/svg";
interface Turn { mesh: Triangle; ms: number; ghosts: number; lag: number; /** k: how far from rest, 0 to 1. */ lit?: (main: Element, k: number) => void }

/** Turns the light of `svg` while the pointer is over `over`.
 *    [data-ray]         paths drawn along the light's path (they all follow it)
 *    [data-ray="main"]  the one whose stroke the afterimages have
 *    .trail             the <g> they go in */
function turn(svg: Element, over: Element, how: Turn) {
  const rays = [...svg.querySelectorAll("[data-ray]")], main = svg.querySelector('[data-ray="main"]')!, trail = svg.querySelector(".trail")!;
  const ghosts = Array.from({ length: how.ghosts }, () => {
    const p = document.createElementNS(NS, "path");
    for (const [k, v] of Object.entries({ fill: "none", stroke: main.getAttribute("stroke")!, "stroke-width": num(Number(main.getAttribute("stroke-width")) * TURN.ghostLine), "stroke-linejoin": "round", display: "none" })) p.setAttribute(k, v);
    trail.append(p);
    return p;
  });
  const whole = 1 + how.ghosts * how.lag;
  let began = 0, frame = 0, hovering = false;
  function draw(now: number) {
    const t = (now - began) / how.ms, over = t >= whole, at = turning(over ? 0 : t, how);
    for (const p of rays) p.setAttribute("d", d(inscribed(how.mesh, at.u)));
    ghosts.forEach((p, k) => {
      const g = at.ghosts[k];
      if (!g) return p.setAttribute("display", "none");
      p.removeAttribute("display");
      p.setAttribute("d", d(inscribed(how.mesh, g.u)));
      p.setAttribute("opacity", g.opacity.toFixed(3));
    });
    how.lit?.(main, over ? 0 : Math.sin(Math.PI * Math.min(1, t)));
    frame = over ? 0 : requestAnimationFrame(draw);
    if (over && hovering) start();
  }
  function start() {
    if (frame) return;
    began = performance.now();
    frame = requestAnimationFrame(draw);
  }
  over.addEventListener("pointerenter", () => { hovering = true; start(); });
  over.addEventListener("pointerleave", () => { hovering = false; }); // the turn in progress finishes
  over.addEventListener("focus", start);
}

let serial = 0;
/** The small mark as elements, for the lockup. */
function small(): Element {
  const id = `mark-ray-${serial++}`, [a, b] = lightAxis(SMALL.mesh), svg = document.createElementNS(NS, "svg");
  for (const [k, v] of Object.entries({ viewBox: `0 0 ${BOX} ${BOX}`, class: "mark", "aria-hidden": "true" })) svg.setAttribute(k, v);
  svg.innerHTML =
    `<defs><linearGradient id="${id}" x1="${num(a[0])}" y1="${num(a[1])}" x2="${num(b[0])}" y2="${num(b[1])}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${COLOR.ember}"/><stop offset=".5" stop-color="${COLOR.tungsten}"/><stop offset="1" stop-color="${COLOR.filament}"/></linearGradient></defs>` +
    `<path d="${d(SMALL.mesh)}" fill="none" stroke="${COLOR.bone}" stroke-width="${SMALL.meshLine}" stroke-linejoin="round"/><g class="trail"></g>` +
    `<path data-ray="main" d="${d(pathOf(SMALL.mesh))}" fill="none" stroke="url(#${id})" stroke-width="${SMALL.pathLine}" stroke-linejoin="round"/>`;
  return svg;
}

/** The lockup's <img> on every page (a.logo: bar and footer) becomes a drawing that turns, and so does the landing page's
 *  large mark (svg[data-mark]). Without this script both stay as they are, still. */
export function mark(root: ParentNode = document) {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  for (const img of root.querySelectorAll("a.logo img")) {
    const svg = small();
    img.replaceWith(svg);
    if (!still) turn(svg, svg.closest("a.logo")!, { mesh: SMALL.mesh, ms: 1050, ghosts: 5, lag: 0.055 });
  }
  if (still) return;
  for (const svg of root.querySelectorAll("svg[data-mark]")) {
    const rest = Number(svg.querySelector('[data-ray="main"]')!.getAttribute("opacity") ?? 1);
    turn(svg, svg, { mesh: MARK.mesh, ...TURN, lit: (main, k) => main.setAttribute("opacity", (rest + (1 - rest) * Math.min(1, k * 1.6)).toFixed(3)) });
  }
}
