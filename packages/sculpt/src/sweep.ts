// Mouldings, frames, kerbs, rails: a section drawn along a path. Corners of both may be rounded, and the rounded ones
// are smooth to the light, so that what goes round a corner is one piece and not two boxes that meet there.
import earcut from "earcut";
import type { Vec2 } from "./field.ts";

/** A line in the plane, ready to be swept. Its outside is on the left as one walks along it, y up. */
export type Rail = {
  readonly closed: boolean;
  /** Points with their normals. A sharp corner has two. */
  readonly points: readonly RailPoint[];
  /** Pairs of points that a straight piece joins. */
  readonly spans: readonly (readonly [number, number])[];
};
export type RailPoint = {
  x: number; y: number; nx: number; ny: number;
  /** Metres from the start. */
  at: number;
  /** The corner that it belongs to: where it was before it was rounded, and the way that a parallel line's corner moves. */
  corner?: { x: number; y: number; mx: number; my: number; /** Radius, positive if the corner points outwards. */ r: number };
};
export type RailOptions = {
  closed?: boolean;
  /** Radius of all corners or of each. Taken back where the pieces beside the corner are too short for it. */
  radius?: number | ((corner: number) => number);
  /** Largest distance between an arc and its chords. */
  tolerance?: number;
  /** The most that a chord turns, in radians. */
  turn?: number;
};

/** A line through points, its corners rounded. */
export function rail(points: readonly Vec2[], { closed = false, radius = 0, tolerance = 0.0015, turn = 0.6 }: RailOptions = {}): Rail {
  const p = points.filter((a, i) => { const b = points[(i + 1) % points.length]; return (!closed && i === points.length - 1) || Math.hypot(a[0] - b[0], a[1] - b[1]) > 1e-6; }), n = p.length, out: RailPoint[] = [], spans: [number, number][] = [];
  if (n < 2) return { closed, points: out, spans };
  const pieces = closed ? n : n - 1, length: number[] = [], dir: Vec2[] = [];
  for (let i = 0; i < pieces; i++) { const a = p[i], b = p[(i + 1) % n], l = Math.hypot(b[0] - a[0], b[1] - a[1]); length.push(l); dir.push([(b[0] - a[0]) / l, (b[1] - a[1]) / l]); }
  /** What each corner takes of the pieces beside it. */
  const corners = p.map((_, i) => {
    if (!closed && (i === 0 || i === n - 1)) return undefined;
    const a = dir[(i + pieces - 1) % pieces], b = dir[i], cross = a[0] * b[1] - a[1] * b[0], dot = a[0] * b[0] + a[1] * b[1], angle = Math.atan2(Math.abs(cross), dot);
    const want = typeof radius === "function" ? radius(i) : radius, tan = Math.tan(Math.min(angle, 3) / 2);
    return { angle, sign: cross < 0 ? 1 : -1, tan, cut: angle < 1e-4 ? 0 : want * tan };
  });
  for (let i = 0; i < pieces; i++) { const a = corners[i], b = corners[(i + 1) % n], sum = (a?.cut ?? 0) + (b?.cut ?? 0); if (sum > length[i] * 0.999) { const k = length[i] * 0.999 / sum; if (a) a.cut *= k; if (b) b.cut *= k; } }
  let at = 0, first = -1, last = -1;
  const push = (q: RailPoint) => out.push(q) - 1, left = (d: Vec2): Vec2 => [-d[1], d[0]];
  for (let i = 0; i < n; i++) {
    const c = corners[i], [x, y] = p[i];
    if (!c) { const m = left(i ? dir[i - 1] : dir[0]); const k = push({ x, y, nx: m[0], ny: m[1], at }); if (last >= 0) spans.push([last, k]); last = k; if (first < 0) first = k; if (i < pieces) at += length[i]; continue; }
    const a = dir[(i + pieces - 1) % pieces], b = dir[i], na = left(a), nb = left(b), s = 1 + na[0] * nb[0] + na[1] * nb[1], mx = (na[0] + nb[0]) / Math.max(s, 0.15), my = (na[1] + nb[1]) / Math.max(s, 0.15), r = c.tan > 1e-6 ? c.cut / c.tan : 0, corner = { x, y, mx, my, r: r * c.sign };
    if (c.angle < 1e-4 || r < 1e-6) {
      const soft = c.angle < 0.02, k = push({ x, y, nx: soft ? mx : na[0], ny: soft ? my : na[1], at, corner });
      if (last >= 0) spans.push([last, k]); else first = k;
      last = soft ? k : push({ x, y, nx: nb[0], ny: nb[1], at, corner });
      if (first === k && !soft && closed) { /* The last piece ends at the corner's first point. */ }
    } else {
      const steps = Math.max(1, Math.ceil(c.angle / Math.min(turn, 2 * Math.acos(Math.max(-1, 1 - tolerance / r))) - 1e-6)), cx = x - mx * r * c.sign, cy = y - my * r * c.sign, start = at - c.cut;
      for (let j = 0; j <= steps; j++) {
        const t = c.angle * j / steps * -c.sign, cs = Math.cos(t), sn = Math.sin(t), nx = na[0] * cs - na[1] * sn, ny = na[0] * sn + na[1] * cs, k = push({ x: cx + nx * r * c.sign, y: cy + ny * r * c.sign, nx, ny, at: start + r * c.angle * j / steps, corner });
        if (last >= 0) spans.push([last, k]); else first = k;
        last = k;
      }
    }
    if (i < pieces) at += length[i];
  }
  if (closed && first !== last) spans.push([last, first]);
  return { closed, points: out, spans };
}
/** The point of a parallel line, `w` further out. Rounded corners keep their centre; past it they are sharp. */
export function beside(p: RailPoint, w: number): Vec2 {
  const c = p.corner;
  if (c && (c.r === 0 || (c.r > 0 ? -w : w) >= Math.abs(c.r) * 0.999)) return [c.x + c.mx * w, c.y + c.my * w];
  return [p.x + p.nx * w, p.y + p.ny * w];
}

export type Swept = {
  position: Float32Array; normal: Float32Array; /** Metres along the path and along the section. */ uv: Float32Array; index: Uint32Array;
  /** For each vertex: the span of the section that it belongs to, or -1 in `fill` and -2 in `caps`. */ span: Int16Array;
};
export type SweepOptions = {
  /** Closes the ends of an open path with the section's shape. The section has to be closed for it. */
  caps?: boolean;
  /** Fills a closed path at the section's start, its end, or both: the faces of a plate. */
  fill?: "start" | "end" | "both";
};

/** Draws a section along a path. The section's x goes outwards from the path and its y up; the path lies in x and z, so
 *  the result is in metres with y up. Use another frame by turning the result. */
export function sweep(path: Rail, section: Rail, { caps = false, fill }: SweepOptions = {}): Swept {
  const position: number[] = [], normal: number[] = [], uv: number[] = [], index: number[] = [], span: number[] = [];
  const vertex = (x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number, s: number) => { position.push(x, y, z); normal.push(nx, ny, nz); uv.push(u, v); span.push(s); return position.length / 3 - 1; };
  /** Three corners, turned so that they face the way of `n`. */
  const face = (a: number, b: number, c: number, n: readonly [number, number, number]) => {
    const P = (i: number, k: number) => position[i * 3 + k], ux = P(b, 0) - P(a, 0), uy = P(b, 1) - P(a, 1), uz = P(b, 2) - P(a, 2), vx = P(c, 0) - P(a, 0), vy = P(c, 1) - P(a, 1), vz = P(c, 2) - P(a, 2);
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; if (nx * nx + ny * ny + nz * nz < 1e-16) return;
    if (nx * n[0] + ny * n[1] + nz * n[2] > 0) index.push(a, b, c); else index.push(a, c, b);
  };
  section.spans.forEach(([i, j], s) => {
    const a = section.points[i], b = section.points[j], row = path.points.map(p => { const o = beside(p, a.x), q = beside(p, b.x); return [vertex(o[0], a.y, o[1], p.nx * a.nx, a.ny, p.ny * a.nx, p.at, a.at, s), vertex(q[0], b.y, q[1], p.nx * b.nx, b.ny, p.ny * b.nx, p.at, b.at, s)]; });
    for (const [k, l] of path.spans) { const p = path.points[k], q = path.points[l], n = [(p.nx + q.nx) * (a.nx + b.nx), 2 * (a.ny + b.ny), (p.ny + q.ny) * (a.nx + b.nx)] as const; face(row[k][0], row[k][1], row[l][1], n); face(row[k][0], row[l][1], row[l][0], n); }
  });
  const unique = (r: Rail) => r.points.filter((p, i) => { const q = r.points[(i + r.points.length - 1) % r.points.length]; return i === 0 || Math.hypot(p.x - q.x, p.y - q.y) > 1e-9; });
  if (fill && path.closed) for (const end of fill === "both" ? [0, 1] : [fill === "end" ? 1 : 0]) {
    const s = section.points[end ? section.points.length - 1 : 0], other = section.points[end ? 0 : section.points.length - 1], up = Math.sign(s.y - other.y) || 1, list = unique(path).map(p => beside(p, s.x)), flat = list.flat();
    const ids = list.map(p => vertex(p[0], s.y, p[1], 0, up, 0, p[0], p[1], -1)), t = earcut(flat);
    for (let i = 0; i < t.length; i += 3) face(ids[t[i]], ids[t[i + 1]], ids[t[i + 2]], [0, up, 0]);
  }
  if (caps && !path.closed && path.points.length > 1) for (const end of [0, 1]) {
    const p = path.points[end ? path.points.length - 1 : 0], out = end ? 1 : -1, n = [p.ny * out, 0, -p.nx * out] as const, list = unique(section), t = earcut(list.flatMap(q => [q.x, q.y]));
    const ids = list.map(q => { const o = beside(p, q.x); return vertex(o[0], q.y, o[1], n[0], 0, n[2], q.x, q.y, -2); });
    for (let i = 0; i < t.length; i += 3) face(ids[t[i]], ids[t[i + 1]], ids[t[i + 2]], n);
  }
  return { position: Float32Array.from(position), normal: Float32Array.from(normal), uv: Float32Array.from(uv), index: Uint32Array.from(index), span: Int16Array.from(span) };
}
