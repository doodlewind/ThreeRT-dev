// SVG path data (`new Path2D("M10 10h20...")`) as the calls that build a path.

/** The native canvas's path calls; `id` is the path they add to. */
export interface PathSink {
  moveTo(id: number, x: number, y: number): void;
  lineTo(id: number, x: number, y: number): void;
  quadTo(id: number, cx: number, cy: number, x: number, y: number): void;
  bezierTo(id: number, ax: number, ay: number, bx: number, by: number, x: number, y: number): void;
  ellipse(id: number, x: number, y: number, rx: number, ry: number, rotation: number, start: number, end: number, ccw: boolean): void;
  closePath(id: number): void;
}

/**
 * Feed SVG path data into a native path (absolute/relative commands, implicit repeats, arcs). Read by the grammar of SVG
 * paths and not split into numbers first: an arc's flags are one character each and may touch what follows ("0 011 1").
 */
export function svgPath(c2d: PathSink, id: number, d: string) {
  const space = /[\s,]*/y, number = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
  let i = d.search(/\S|$/), cmd = "", x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0, qx = 0, qy = 0, prev = "";
  const skip = () => { space.lastIndex = i; space.exec(d); i = space.lastIndex; };
  const num = () => { skip(); number.lastIndex = i; const m = number.exec(d); if (!m) throw new Error("bad path"); i = number.lastIndex; return Number(m[0]); };
  const flag = () => { skip(); const c = d[i++]; if (c !== "0" && c !== "1") throw new Error("bad flag"); return c === "1"; };
  if (!/^[Mm]/.test(d.slice(i, i + 1))) return;
  try {
    for (; i < d.length; skip()) {
      if (/[a-z]/i.test(d[i])) cmd = d[i++];
      else if (!cmd || cmd === "z" || cmd === "Z") break;
      const rel = cmd === cmd.toLowerCase();
      const ox = rel ? x : 0, oy = rel ? y : 0;
      switch (cmd.toLowerCase()) {
        case "m": x = ox + num(); y = oy + num(); c2d.moveTo(id, x, y); sx = x; sy = y; cmd = rel ? "l" : "L"; break;
        case "l": x = ox + num(); y = oy + num(); c2d.lineTo(id, x, y); break;
        case "h": x = ox + num(); c2d.lineTo(id, x, y); break;
        case "v": y = oy + num(); c2d.lineTo(id, x, y); break;
        case "c": { const a = ox + num(), b = oy + num(); cx = ox + num(); cy = oy + num(); x = ox + num(); y = oy + num(); c2d.bezierTo(id, a, b, cx, cy, x, y); break; }
        case "s": { const a = /[cs]/i.test(prev) ? 2 * x - cx : x, b = /[cs]/i.test(prev) ? 2 * y - cy : y; cx = ox + num(); cy = oy + num(); x = ox + num(); y = oy + num(); c2d.bezierTo(id, a, b, cx, cy, x, y); break; }
        case "q": qx = ox + num(); qy = oy + num(); x = ox + num(); y = oy + num(); c2d.quadTo(id, qx, qy, x, y); break;
        case "t": qx = /[qt]/i.test(prev) ? 2 * x - qx : x; qy = /[qt]/i.test(prev) ? 2 * y - qy : y; x = ox + num(); y = oy + num(); c2d.quadTo(id, qx, qy, x, y); break;
        case "a": {
          let rx = Math.abs(num()), ry = Math.abs(num());
          const rot = (num() * Math.PI) / 180, large = flag(), sweep = flag();
          const x2 = ox + num(), y2 = oy + num();
          arcToEndpoint(c2d, id, x, y, rx, ry, rot, large, sweep, x2, y2);
          x = x2; y = y2;
          break;
        }
        case "z": c2d.closePath(id); x = sx; y = sy; break;
        default: return;
      }
      if (cmd.toLowerCase() === "z") { prev = "z"; continue; }
      prev = cmd;
    }
  } catch { /* stop at the first error, keeping what was parsed (SVG error handling) */ }
}

function arcToEndpoint(c2d: PathSink, id: number, x1: number, y1: number, rx: number, ry: number, phi: number, large: boolean, sweep: boolean, x2: number, y2: number) {
  if (x1 === x2 && y1 === y2) return;
  if (!rx || !ry) { c2d.lineTo(id, x2, y2); return; }
  const cos = Math.cos(phi), sin = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const xp = cos * dx + sin * dy, yp = -sin * dx + cos * dy;
  const lam = (xp * xp) / (rx * rx) + (yp * yp) / (ry * ry);
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
  const num = rx * rx * ry * ry - rx * rx * yp * yp - ry * ry * xp * xp;
  let k = Math.sqrt(Math.max(0, num / (rx * rx * yp * yp + ry * ry * xp * xp)));
  if (large === sweep) k = -k;
  const cxp = (k * rx * yp) / ry, cyp = (-k * ry * xp) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2, cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t1 = ang(1, 0, (xp - cxp) / rx, (yp - cyp) / ry);
  let dt = ang((xp - cxp) / rx, (yp - cyp) / ry, (-xp - cxp) / rx, (-yp - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  else if (sweep && dt < 0) dt += 2 * Math.PI;
  c2d.ellipse(id, cx, cy, rx, ry, phi, t1, t1 + dt, !sweep);
}
