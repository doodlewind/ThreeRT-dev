// ThreeRT's mark, live: it turns while the pointer is on it (a classic script, which starts by itself).
// Written by brand/build.ts from brand/live.ts and brand/mark.ts: change it there.
(() => {
  // brand/mark.ts
  var BOX = 64;
  var MARK = { mesh: [[18.39, 59.5], [4.78, 4.5], [59.22, 20.21]], meshLine: 3.2, pathLine: 3.2 };
  var SMALL = { mesh: [[18.89, 58.5], [5.77, 5.5], [58.23, 20.64]], meshLine: 4.4, pathLine: 5 };
  var MOVING = { mesh: MARK.mesh, meshLine: 2, pathLine: 1.8 };
  var COLOR = { bone: "#ECE8E1", ember: "#FF6A13", tungsten: "#FFB454", filament: "#FFEBC4", glow: "#FFAD4E" };
  function inscribed(mesh, u) {
    const at = (s) => {
      const r = s % 3, i = Math.floor(r), f = r - i, a = mesh[i], b = mesh[(i + 1) % 3];
      return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
    };
    return [at(u), at(1 + u), at(2 + u)];
  }
  var pathOf = (mesh) => inscribed(mesh, 0.5);
  var lightAxis = (mesh) => {
    const p = pathOf(mesh);
    return [p[0], p[1]];
  };
  var TURN = { ms: 1700, ghosts: 10, lag: 0.034, ghostLine: 0.6, ghostOpacity: 0.6, fade: 1.5 };
  var clamp = (t) => Math.max(0, Math.min(1, t));
  var ease = (t) => t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
  function turning(t, { ghosts, lag } = TURN) {
    const u = 0.5 + ease(clamp(t));
    return { u, ghosts: Array.from({ length: ghosts }, (_, k) => ({ u: 0.5 + ease(clamp(t - (k + 1) * lag)), opacity: TURN.ghostOpacity * (1 - k / ghosts) ** TURN.fade })).filter((g) => u - g.u >= 3e-3) };
  }

  // brand/draw.ts
  var num = (n) => String(Math.round(n * 100 + 1e-6) / 100);
  var d = (t) => `M${t.map((p) => p.map(num).join(" ")).join(" L")} Z`;
  var box = `${BOX} ${BOX}`;

  // brand/live.ts
  var NS = "http://www.w3.org/2000/svg";
  function turn(svg, over, how) {
    const rays = [...svg.querySelectorAll("[data-ray]")], main = svg.querySelector('[data-ray="main"]'), trail = svg.querySelector(".trail");
    const ghosts = Array.from({ length: how.ghosts }, () => {
      const p = document.createElementNS(NS, "path");
      for (const [k, v] of Object.entries({ fill: "none", stroke: main.getAttribute("stroke"), "stroke-width": num(Number(main.getAttribute("stroke-width")) * TURN.ghostLine), "stroke-linejoin": "round", display: "none" })) p.setAttribute(k, v);
      trail.append(p);
      return p;
    });
    const whole = 1 + how.ghosts * how.lag;
    let began = 0, frame = 0, hovering = false;
    function draw(now) {
      const t = (now - began) / how.ms, over2 = t >= whole, at = turning(over2 ? 0 : t, how);
      for (const p of rays) p.setAttribute("d", d(inscribed(how.mesh, at.u)));
      ghosts.forEach((p, k) => {
        const g = at.ghosts[k];
        if (!g) return p.setAttribute("display", "none");
        p.removeAttribute("display");
        p.setAttribute("d", d(inscribed(how.mesh, g.u)));
        p.setAttribute("opacity", g.opacity.toFixed(3));
      });
      how.lit?.(main, over2 ? 0 : Math.sin(Math.PI * Math.min(1, t)));
      frame = over2 ? 0 : requestAnimationFrame(draw);
      if (over2 && hovering) start();
    }
    function start() {
      if (frame) return;
      began = performance.now();
      frame = requestAnimationFrame(draw);
    }
    over.addEventListener("pointerenter", () => {
      hovering = true;
      start();
    });
    over.addEventListener("pointerleave", () => {
      hovering = false;
    });
    over.addEventListener("focus", start);
  }
  var serial = 0;
  function small() {
    const id = `mark-ray-${serial++}`, [a, b] = lightAxis(SMALL.mesh), svg = document.createElementNS(NS, "svg");
    for (const [k, v] of Object.entries({ viewBox: `0 0 ${BOX} ${BOX}`, class: "mark", "aria-hidden": "true" })) svg.setAttribute(k, v);
    svg.innerHTML = `<defs><linearGradient id="${id}" x1="${num(a[0])}" y1="${num(a[1])}" x2="${num(b[0])}" y2="${num(b[1])}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${COLOR.ember}"/><stop offset=".5" stop-color="${COLOR.tungsten}"/><stop offset="1" stop-color="${COLOR.filament}"/></linearGradient></defs><path d="${d(SMALL.mesh)}" fill="none" stroke="${COLOR.bone}" stroke-width="${SMALL.meshLine}" stroke-linejoin="round"/><g class="trail"></g><path data-ray="main" d="${d(pathOf(SMALL.mesh))}" fill="none" stroke="url(#${id})" stroke-width="${SMALL.pathLine}" stroke-linejoin="round"/>`;
    return svg;
  }
  function mark(root = document) {
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (const img of root.querySelectorAll("a.logo img")) {
      const svg = small();
      img.replaceWith(svg);
      if (!still) turn(svg, svg.closest("a.logo"), { mesh: SMALL.mesh, ms: 1050, ghosts: 5, lag: 0.055 });
    }
    if (still) return;
    for (const svg of root.querySelectorAll("svg[data-mark]")) {
      const rest = Number(svg.querySelector('[data-ray="main"]').getAttribute("opacity") ?? 1);
      turn(svg, svg, { mesh: MARK.mesh, ...TURN, lit: (main, k) => main.setAttribute("opacity", (rest + (1 - rest) * Math.min(1, k * 1.6)).toFixed(3)) });
    }
  }

  // <stdin>
  try {
    mark();
  } catch (e) {
    console.error("mark:", e);
  }
})();
