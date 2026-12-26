// Fields to triangles by dual contouring: one vertex per cell that the surface crosses, placed where the planes of
// the surface meet, so edges and corners stay sharp. Only blocks near the surface are sampled. The even grid is then
// reduced to the triangles that the shape needs.
import { MeshoptSimplifier } from "three/addons/libs/meshopt_simplifier.module.js";
import type { Field } from "./field.ts";

export const ready: Promise<void> = MeshoptSimplifier.ready;

export type MeshOptions = {
  /** Metres between samples. Nothing thinner than about 1.5 cells is kept whole. */
  cell: number;
  /** Metres that the triangles may be off from the surface. Default a tenth of a cell; 0 keeps every cell. */
  error?: number;
  /** Degrees between two faces from which the edge between them is drawn sharp. Default 30. */
  crease?: number;
  /** Metres that `cavity` looks around, `edge` a quarter of it. Default 8 cells. */
  reach?: number;
  /** What a change of `cavity` and `edge` by one is worth, in metres of error. Default twice `error`. */
  maskWeight?: number;
};

export type Sculpted = {
  position: Float32Array;
  normal: Float32Array;
  index: Uint32Array;
  /** `Field.paint` of the part each vertex is on. Vertices are split where it changes. 0 where none was set. */
  paint: Uint8Array;
  /** 0 to 255: how enclosed the surface is (dirt gathers), and how exposed an edge (paint wears off). */
  cavity: Uint8Array;
  edge: Uint8Array;
};

const B = 8, C = B + 1;
const OFFSET = 1 << 20;

/** Least-squares point of planes (n, d) around `m`, in the directions that they fix. `a` is the 6 sums of n nT. */
function solve(a: Float64Array, bx: number, by: number, bz: number, out: Float64Array) {
  // Jacobi eigenvalues of the symmetric 3x3.
  let a00 = a[0], a01 = a[1], a02 = a[2], a11 = a[3], a12 = a[4], a22 = a[5];
  let v00 = 1, v01 = 0, v02 = 0, v10 = 0, v11 = 1, v12 = 0, v20 = 0, v21 = 0, v22 = 1;
  for (let s = 0; s < 5; s++) {
    if (Math.abs(a01) + Math.abs(a02) + Math.abs(a12) < 1e-9) break;
    if (Math.abs(a01) > 1e-12) {
      const h = (a11 - a00) / (2 * a01), t = Math.sign(h || 1) / (Math.abs(h) + Math.sqrt(h * h + 1)), c = 1 / Math.sqrt(t * t + 1), n = t * c;
      a00 -= t * a01; a11 += t * a01; const p = c * a02 - n * a12; a12 = n * a02 + c * a12; a02 = p; a01 = 0;
      let q = c * v00 - n * v01; v01 = n * v00 + c * v01; v00 = q; q = c * v10 - n * v11; v11 = n * v10 + c * v11; v10 = q; q = c * v20 - n * v21; v21 = n * v20 + c * v21; v20 = q;
    }
    if (Math.abs(a02) > 1e-12) {
      const h = (a22 - a00) / (2 * a02), t = Math.sign(h || 1) / (Math.abs(h) + Math.sqrt(h * h + 1)), c = 1 / Math.sqrt(t * t + 1), n = t * c;
      a00 -= t * a02; a22 += t * a02; const p = c * a01 - n * a12; a12 = n * a01 + c * a12; a01 = p; a02 = 0;
      let q = c * v00 - n * v02; v02 = n * v00 + c * v02; v00 = q; q = c * v10 - n * v12; v12 = n * v10 + c * v12; v10 = q; q = c * v20 - n * v22; v22 = n * v20 + c * v22; v20 = q;
    }
    if (Math.abs(a12) > 1e-12) {
      const h = (a22 - a11) / (2 * a12), t = Math.sign(h || 1) / (Math.abs(h) + Math.sqrt(h * h + 1)), c = 1 / Math.sqrt(t * t + 1), n = t * c;
      a11 -= t * a12; a22 += t * a12; const p = c * a01 - n * a02; a02 = n * a01 + c * a02; a01 = p; a12 = 0;
      let q = c * v01 - n * v02; v02 = n * v01 + c * v02; v01 = q; q = c * v11 - n * v12; v12 = n * v11 + c * v12; v11 = q; q = c * v21 - n * v22; v22 = n * v21 + c * v22; v21 = q;
    }
  }
  const most = Math.max(a00, a11, a22) * 0.05 + 1e-9;
  let x = 0, y = 0, z = 0;
  if (a00 > most) { const w = (v00 * bx + v10 * by + v20 * bz) / a00; x += v00 * w; y += v10 * w; z += v20 * w; }
  if (a11 > most) { const w = (v01 * bx + v11 * by + v21 * bz) / a11; x += v01 * w; y += v11 * w; z += v21 * w; }
  if (a22 > most) { const w = (v02 * bx + v12 * by + v22 * bz) / a22; x += v02 * w; y += v12 * w; z += v22 * w; }
  out[0] = x; out[1] = y; out[2] = z;
}

class Grow {
  data = new Float64Array(1 << 14);
  length = 0;
  push(...v: number[]) {
    if (this.length + v.length > this.data.length) { const d = new Float64Array(this.data.length * 2); d.set(this.data); this.data = d; }
    for (const x of v) this.data[this.length++] = x;
  }
}

/** The surface of a field as triangles. Await `ready` once before the first call. */
export function mesh(field: Field, options: MeshOptions): Sculpted {
  const { cell, crease = 30, reach = cell * 8 } = options, error = options.error ?? cell / 10;
  const { distance, paint } = field.compile(), [x0, y0, z0, x1, y1, z1] = field.bounds;
  if (!(x1 - x0 < 1e6 && y1 - y0 < 1e6 && z1 - z0 < 1e6)) throw new Error("sculpt: the solid has no bounds; cut it out of one that does");
  if (!(cell > 0)) throw new Error("sculpt: `cell` must be positive");
  // Samples lie a fraction of a cell off the usual planes, so that a face never runs exactly through them.
  const ox = (Math.floor(x0 / cell) - 1.4137) * cell, oy = (Math.floor(y0 / cell) - 1.3713) * cell, oz = (Math.floor(z0 / cell) - 1.4391) * cell;
  const blocks = Math.max(1, Math.ceil(Math.max(x1 - ox, y1 - oy, z1 - oz) / cell / B + 0.25));
  let root = 1; while (root < blocks) root *= 2;
  const lx = Math.ceil((x1 - ox) / cell / B + 0.25), ly = Math.ceil((y1 - oy) / cell / B + 0.25), lz = Math.ceil((z1 - oz) / cell / B + 0.25);

  const eps = cell * 0.02, g = new Float64Array(3);
  const gradient = (x: number, y: number, z: number) => {
    const a = distance(x + eps, y - eps, z - eps), b = distance(x - eps, y - eps, z + eps), c = distance(x - eps, y + eps, z - eps), d = distance(x + eps, y + eps, z + eps);
    const gx = a - b - c + d, gy = -a - b + c + d, gz = -a + b - c + d, l = Math.sqrt(gx * gx + gy * gy + gz * gz) || 1;
    g[0] = gx / l; g[1] = gy / l; g[2] = gz / l;
  };

  const cellOf = new Map<number, number>();
  const verts = new Grow(); // x, y, z, normal, sharp
  const quads = new Grow(); // cell x, y, z, axis, inside at the low end
  const key = (i: number, j: number, k: number) => (i * OFFSET + j) * OFFSET + k;
  const s = new Float64Array(C * C * C), cross = new Float64Array(C * C * C * 3 * 6), has = new Uint8Array(C * C * C * 3);
  const sums = new Float64Array(6), at = new Float64Array(3);
  const step = [1, C, C * C];

  const leaf = (bi: number, bj: number, bk: number) => {
    const ci = bi * B, cj = bj * B, ck = bk * B;
    let inside = 0, o = 0;
    for (let k = 0; k < C; k++) for (let j = 0; j < C; j++) for (let i = 0; i < C; i++, o++) if ((s[o] = distance(ox + (ci + i) * cell, oy + (cj + j) * cell, oz + (ck + k) * cell)) < 0) inside++;
    if (!inside || inside === C * C * C) return;
    // Where the surface crosses the grid's edges, and its normal there.
    o = 0;
    for (let k = 0; k < C; k++) for (let j = 0; j < C; j++) for (let i = 0; i < C; i++, o++) for (let a = 0; a < 3; a++) {
      const e = o * 3 + a;
      has[e] = 0;
      if ((a === 0 ? i : a === 1 ? j : k) === B) continue;
      let p = s[o], q = s[o + step[a]];
      if (p < 0 === q < 0) continue;
      has[e] = 1;
      let lo = 0, hi = 1, t = p / (p - q);
      const x = ox + (ci + i) * cell, y = oy + (cj + j) * cell, z = oz + (ck + k) * cell, dx = a === 0 ? cell : 0, dy = a === 1 ? cell : 0, dz = a === 2 ? cell : 0;
      for (let n = 0; n < 4; n++) {
        const v = distance(x + dx * t, y + dy * t, z + dz * t);
        if (Math.abs(v) < cell * 1e-3) break;
        if (v < 0 === p < 0) { lo = t; p = v; } else { hi = t; q = v; }
        t = lo + (hi - lo) * Math.min(Math.max(p / (p - q), 0.1), 0.9);
      }
      const w = e * 6;
      cross[w] = x + dx * t; cross[w + 1] = y + dy * t; cross[w + 2] = z + dz * t;
      gradient(cross[w], cross[w + 1], cross[w + 2]);
      cross[w + 3] = g[0]; cross[w + 4] = g[1]; cross[w + 5] = g[2];
      if (i < B && j < B && k < B) quads.push(ci + i, cj + j, ck + k, a, s[o] < 0 ? 1 : 0);
    }
    for (let k = 0; k < B; k++) for (let j = 0; j < B; j++) for (let i = 0; i < B; i++) {
      const c = i + j * C + k * C * C;
      let n = 0, mx = 0, my = 0, mz = 0, nx = 0, ny = 0, nz = 0;
      for (let a = 0; a < 3; a++) for (let u = 0; u < 4; u++) {
        const e = (c + (u & 1 ? step[(a + 1) % 3] : 0) + (u & 2 ? step[(a + 2) % 3] : 0)) * 3 + a;
        if (!has[e]) continue;
        const w = e * 6;
        n++; mx += cross[w]; my += cross[w + 1]; mz += cross[w + 2]; nx += cross[w + 3]; ny += cross[w + 4]; nz += cross[w + 5];
      }
      if (!n) continue;
      mx /= n; my /= n; mz /= n;
      sums.fill(0);
      let bx = 0, by = 0, bz = 0, least = 1;
      const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
      for (let a = 0; a < 3; a++) for (let u = 0; u < 4; u++) {
        const e = (c + (u & 1 ? step[(a + 1) % 3] : 0) + (u & 2 ? step[(a + 2) % 3] : 0)) * 3 + a;
        if (!has[e]) continue;
        const w = e * 6, p = cross[w + 3], q = cross[w + 4], r = cross[w + 5], d = p * (cross[w] - mx) + q * (cross[w + 1] - my) + r * (cross[w + 2] - mz);
        sums[0] += p * p; sums[1] += p * q; sums[2] += p * r; sums[3] += q * q; sums[4] += q * r; sums[5] += r * r;
        bx += p * d; by += q * d; bz += r * d;
        least = Math.min(least, p * nx + q * ny + r * nz);
      }
      if (least < 0.9999) solve(sums, bx, by, bz, at); else at.fill(0);
      // The point stays in its cell: beyond it, triangles would fold over.
      const gx = ox + (ci + i) * cell, gy = oy + (cj + j) * cell, gz = oz + (ck + k) * cell;
      cellOf.set(key(ci + i, cj + j, ck + k), verts.length / 7);
      verts.push(Math.min(Math.max(mx + at[0], gx), gx + cell), Math.min(Math.max(my + at[1], gy), gy + cell), Math.min(Math.max(mz + at[2], gz), gz + cell), nx, ny, nz, least < 0.97 ? 1 : 0);
    }
  };
  const visit = (i: number, j: number, k: number, size: number) => {
    if (i >= lx || j >= ly || k >= lz) return;
    const h = size * B * cell / 2, d = Math.abs(distance(ox + i * B * cell + h, oy + j * B * cell + h, oz + k * B * cell + h));
    if (d > (h + cell) * 1.7321 * field.stretch + field.slack * 2) return;
    if (size === 1) return leaf(i, j, k);
    const n = size / 2;
    for (let c = 0; c < 8; c++) visit(i + (c & 1 ? n : 0), j + (c & 2 ? n : 0), k + (c & 4 ? n : 0), n);
  };
  visit(0, 0, 0, root);

  // Faces. A vertex is split where the paint or the normal changes.
  const cos = Math.cos(crease * Math.PI / 180), v = verts.data, out = new Grow(), first = new Int32Array(verts.length / 7).fill(-1), next: number[] = [], index: number[] = [];
  const corner = (c: number, m: number, cx: number, cy: number, cz: number, fx: number, fy: number, fz: number) => {
    const o = c * 7;
    let nx = v[o + 3], ny = v[o + 4], nz = v[o + 5];
    if (v[o + 6]) {
      // On an edge: the normal of this face's side of it. The face itself decides where the field's is no guide.
      gradient(v[o] + (cx - v[o]) * 0.3, v[o + 1] + (cy - v[o + 1]) * 0.3, v[o + 2] + (cz - v[o + 2]) * 0.3);
      nx = g[0]; ny = g[1]; nz = g[2];
      if (nx * fx + ny * fy + nz * fz < 0.5) { nx = fx; ny = fy; nz = fz; }
    }
    for (let i = first[c]; i >= 0; i = next[i]) {
      const q = i * 7;
      if (out.data[q + 6] === m && out.data[q + 3] * nx + out.data[q + 4] * ny + out.data[q + 5] * nz > cos) return i;
    }
    const i = out.length / 7;
    out.push(v[o], v[o + 1], v[o + 2], nx, ny, nz, m);
    next.push(first[c]);
    first[c] = i;
    return i;
  };
  const q = quads.data, c4 = [0, 0, 0, 0];
  for (let n = 0; n < quads.length; n += 5) {
    const c = [q[n], q[n + 1], q[n + 2]], a = q[n + 3], b = (a + 1) % 3, d = (a + 2) % 3;
    let whole = true;
    for (let u = 0; u < 4; u++) {
      const p = [...c];
      if (u === 1 || u === 2) p[b]--;
      if (u >= 2) p[d]--;
      const id = cellOf.get(key(p[0], p[1], p[2]));
      if (id === undefined) { whole = false; break; }
      c4[u] = id;
    }
    if (!whole) continue;
    if (!q[n + 4]) { const t = c4[1]; c4[1] = c4[3]; c4[3] = t; }
    const [i, j, k, l] = c4.map(i => i * 7);
    // Along the shorter diagonal, except where that one runs across an edge that the other follows.
    const d1 = Math.hypot(v[i] - v[k], v[i + 1] - v[k + 1], v[i + 2] - v[k + 2]) * (v[i + 6] && v[k + 6] ? 0.5 : 1), d2 = Math.hypot(v[j] - v[l], v[j + 1] - v[l + 1], v[j + 2] - v[l + 2]) * (v[j + 6] && v[l + 6] ? 0.5 : 1);
    for (const [r, w, e] of d1 <= d2 ? [[0, 1, 2], [0, 2, 3]] : [[0, 1, 3], [1, 2, 3]]) {
      const A = c4[r] * 7, D = c4[w] * 7, E = c4[e] * 7;
      const ux = v[D] - v[A], uy = v[D + 1] - v[A + 1], uz = v[D + 2] - v[A + 2], wx = v[E] - v[A], wy = v[E + 1] - v[A + 1], wz = v[E + 2] - v[A + 2];
      let fx = uy * wz - uz * wy, fy = uz * wx - ux * wz, fz = ux * wy - uy * wx;
      const area = Math.hypot(fx, fy, fz);
      if (area < cell * cell * 1e-7) continue;
      fx /= area; fy /= area; fz /= area;
      const cx = (v[A] + v[D] + v[E]) / 3, cy = (v[A + 1] + v[D + 1] + v[E + 1]) / 3, cz = (v[A + 2] + v[D + 2] + v[E + 2]) / 3;
      const m = paint(cx, cy, cz);
      index.push(corner(c4[r], m, cx, cy, cz, fx, fy, fz), corner(c4[w], m, cx, cy, cz, fx, fy, fz), corner(c4[e], m, cx, cy, cz, fx, fy, fz));
    }
  }

  // Away from edges the normal is the field's own at the vertex, exact where a face runs into a fillet.
  const count = out.length / 7, position = new Float32Array(count * 3), normal = new Float32Array(count * 3), paints = new Uint8Array(count), cavity = new Uint8Array(count), edge = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const o = i * 7, [x, y, z] = out.data.subarray(o, o + 3);
    let [nx, ny, nz] = out.data.subarray(o + 3, o + 6);
    gradient(x, y, z);
    if (g[0] * nx + g[1] * ny + g[2] * nz > 0.9) { nx = g[0]; ny = g[1]; nz = g[2]; }
    position.set([x, y, z], i * 3); normal.set([nx, ny, nz], i * 3);
    paints[i] = out.data[o + 6];
    const open = (r: number) => Math.min(Math.max(distance(x + nx * r, y + ny * r, z + nz * r) / r, 0), 1), r = reach / 4;
    cavity[i] = Math.round((1 - (open(reach) + open(r)) / 2) * 255);
    edge[i] = Math.round((1 - Math.min(Math.max(-distance(x - nx * r, y - ny * r, z - nz * r) / r, 0), 1)) * 255);
  }
  const full: Sculpted = { position, normal, index: Uint32Array.from(index), paint: paints, cavity, edge };
  return error > 0 ? reduce(full, error, options.maskWeight ?? error * 2) : full;
}

/** Drops the triangles whose absence moves the surface by no more than `error` metres. */
export function reduce(m: Sculpted, error: number, maskWeight = error * 2): Sculpted {
  const count = m.position.length / 3, attributes = new Float32Array(count * 6);
  for (let i = 0; i < count; i++) { attributes.set(m.normal.subarray(i * 3, i * 3 + 3), i * 6); attributes[i * 6 + 3] = m.cavity[i] / 255; attributes[i * 6 + 4] = m.edge[i] / 255; attributes[i * 6 + 5] = m.paint[i]; }
  // The weights are relative to the mesh's extent, as the simplifier's errors are inside.
  const w = error / MeshoptSimplifier.getScale(m.position, 3) || 0, mask = maskWeight / MeshoptSimplifier.getScale(m.position, 3) || 0;
  const [index] = MeshoptSimplifier.simplifyWithAttributes(m.index, m.position, 3, attributes, 6, [w * 12, w * 12, w * 12, mask, mask, 0], null, 0, error, ["ErrorAbsolute", "Prune"]);
  const map = new Int32Array(count).fill(-1), keep: number[] = [];
  const out = index.map(i => map[i] < 0 ? (keep.push(i), map[i] = keep.length - 1) : map[i]);
  const take = <T extends Float32Array | Uint8Array>(a: T, n: number, to: T) => { keep.forEach((i, j) => { for (let k = 0; k < n; k++) to[j * n + k] = a[i * n + k]; }); return to; };
  return {
    position: take(m.position, 3, new Float32Array(keep.length * 3)), normal: take(m.normal, 3, new Float32Array(keep.length * 3)), index: Uint32Array.from(out),
    paint: take(m.paint, 1, new Uint8Array(keep.length)), cavity: take(m.cavity, 1, new Uint8Array(keep.length)), edge: take(m.edge, 1, new Uint8Array(keep.length)),
  };
}
