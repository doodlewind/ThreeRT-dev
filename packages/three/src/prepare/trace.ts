// Rays through triangles, on the CPU of the machine that builds. Everything is in shared memory, for many threads.

export type Tree = { nodes: SharedArrayBuffer; triangles: SharedArrayBuffer; owner: SharedArrayBuffer };
const LEAF = 4;

/** `corners` has nine numbers for each triangle, `part` what a hit on it is called. Halves the triangles where that leaves
 *  the least surface to test, from sixteen places along the longest side. */
export function tree(corners: Float32Array, part: Uint32Array): Tree {
  const n = part.length, order = Uint32Array.from({ length: n }, (_, i) => i);
  const low = new Float32Array(3 * n), high = new Float32Array(3 * n), middle = new Float32Array(3 * n);
  for (let t = 0; t < n; t++) for (let a = 0; a < 3; a++) {
    const o = 9 * t + a, x = corners[o], y = corners[o + 3], z = corners[o + 6];
    low[3 * t + a] = Math.min(x, y, z);
    high[3 * t + a] = Math.max(x, y, z);
    middle[3 * t + a] = (low[3 * t + a] + high[3 * t + a]) / 2;
  }
  // Eight numbers a node: box, first child or first triangle, how many triangles (0: two children side by side).
  const nodes = new ArrayBuffer(Math.max(32, 64 * n)), box = new Float32Array(nodes), info = new Uint32Array(nodes);
  let used = 1;
  const BINS = 16, count = new Uint32Array(BINS), bins = new Float32Array(6 * BINS), right = new Float32Array(BINS);
  const area = (b: Float32Array, o: number) => {
    const x = b[o + 3] - b[o], y = b[o + 4] - b[o + 1], z = b[o + 5] - b[o + 2];
    return x < 0 ? 0 : x * y + y * z + z * x;
  };
  const grow = (b: Float32Array, o: number, from: Float32Array, lo: number, to: Float32Array, hi: number) => {
    for (let a = 0; a < 3; a++) {
      if (from[lo + a] < b[o + a]) b[o + a] = from[lo + a];
      if (to[hi + a] > b[o + 3 + a]) b[o + 3 + a] = to[hi + a];
    }
  };
  const empty = (b: Float32Array, o: number) => { b.fill(Infinity, o, o + 3); b.fill(-Infinity, o + 3, o + 6); };
  const open: [node: number, start: number, end: number][] = [[0, 0, n]], span = new Float32Array(6), side = new Float32Array(6);
  while (open.length) {
    const [node, start, end] = open.pop()!, o = 8 * node;
    empty(box, o);
    empty(span, 0);
    for (let i = start; i < end; i++) {
      const t = 3 * order[i];
      grow(box, o, low, t, high, t);
      grow(span, 0, middle, t, middle, t);
    }
    let axis = 0;
    for (let a = 1; a < 3; a++) if (span[3 + a] - span[a] > span[3 + axis] - span[axis]) axis = a;
    const from = span[axis], wide = span[3 + axis] - from;
    let split = -1;
    if (end - start > LEAF && wide > 0) {
      count.fill(0);
      for (let b = 0; b < BINS; b++) empty(bins, 6 * b);
      const scale = (BINS * 0.9999) / wide;
      const bin = (t: number) => Math.min(BINS - 1, ((middle[3 * t + axis] - from) * scale) | 0);
      for (let i = start; i < end; i++) {
        const t = order[i], b = bin(t);
        count[b]++;
        grow(bins, 6 * b, low, 3 * t, high, 3 * t);
      }
      empty(side, 0);
      for (let b = BINS - 1, c = 0; b > 0; b--) {
        grow(side, 0, bins, 6 * b, bins, 6 * b + 3);
        right[b] = area(side, 0) * (c += count[b]);
      }
      empty(side, 0);
      let best = Infinity, at = 0;
      for (let b = 0, c = 0; b < BINS - 1; b++) {
        grow(side, 0, bins, 6 * b, bins, 6 * b + 3);
        c += count[b];
        const cost = c && c < end - start ? area(side, 0) * c + right[b + 1] : Infinity;
        if (cost < best) { best = cost; at = b; }
      }
      if (best < Infinity) {
        let i = start, j = end - 1;
        while (i <= j) {
          if (bin(order[i]) <= at) i++;
          else { const t = order[i]; order[i] = order[j]; order[j--] = t; }
        }
        split = i;
      }
    }
    if (split < 0 && end - start > 64) split = (start + end) >> 1;
    if (split < 0) { info[o + 6] = start; info[o + 7] = end - start; continue; }
    info[o + 6] = used;
    info[o + 7] = 0;
    open.push([used, start, split], [used + 1, split, end]);
    used += 2;
  }
  const triangles = new SharedArrayBuffer(36 * n), owner = new SharedArrayBuffer(4 * n), kept = new SharedArrayBuffer(32 * used);
  new Uint8Array(kept).set(new Uint8Array(nodes, 0, 32 * used));
  const to = new Float32Array(triangles), whose = new Uint32Array(owner);
  order.forEach((t, i) => {
    whose[i] = part[t];
    for (let a = 0; a < 3; a++) {
      const o = corners[9 * t + a];
      to[9 * i + a] = o;
      to[9 * i + 3 + a] = corners[9 * t + 3 + a] - o;
      to[9 * i + 6 + a] = corners[9 * t + 6 + a] - o;
    }
  });
  return { nodes: kept, triangles, owner };
}

/** What a ray meets first within `limit`: how far away, the part (-1: nothing), whether its back, the normal on the side
 *  the ray came from, and how much of the triangle's second and third corner there is at that place. */
export type Hit = { distance: number; part: number; back: boolean; x: number; y: number; z: number; u: number; v: number };
export type Tracer = (x: number, y: number, z: number, dx: number, dy: number, dz: number, limit?: number) => Hit;

export function tracer({ nodes, triangles, owner }: Tree): Tracer {
  const box = new Float32Array(nodes), info = new Uint32Array(nodes), tri = new Float32Array(triangles), whose = new Uint32Array(owner);
  const stack = new Uint32Array(128), entry = new Float32Array(128);
  const hit: Hit = { distance: Infinity, part: -1, back: false, x: 0, y: 0, z: 0, u: 0, v: 0 };
  return (x, y, z, dx, dy, dz, limit = Infinity) => {
    const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
    let best = limit, found = -1, top = 0, node = 0;
    const enter = (o: number) => {
      const a = (box[o] - x) * ix, b = (box[o + 3] - x) * ix, c = (box[o + 1] - y) * iy, d = (box[o + 4] - y) * iy;
      const e = (box[o + 2] - z) * iz, f = (box[o + 5] - z) * iz;
      const near = Math.max(a < b ? a : b, c < d ? c : d, e < f ? e : f, 0), far = Math.min(a < b ? b : a, c < d ? d : c, e < f ? f : e);
      return near <= far && near < best ? near : Infinity;
    };
    for (;;) {
      const o = 8 * node, many = info[o + 7], first = info[o + 6];
      if (many) {
        for (let i = first; i < first + many; i++) {
          const t = 9 * i, ax = tri[t + 3], ay = tri[t + 4], az = tri[t + 5], bx = tri[t + 6], by = tri[t + 7], bz = tri[t + 8];
          const px = dy * bz - dz * by, py = dz * bx - dx * bz, pz = dx * by - dy * bx, det = ax * px + ay * py + az * pz;
          if (det === 0) continue;
          const inv = 1 / det, sx = x - tri[t], sy = y - tri[t + 1], sz = z - tri[t + 2];
          const u = (sx * px + sy * py + sz * pz) * inv;
          if (u < 0 || u > 1) continue;
          const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax, v = (dx * qx + dy * qy + dz * qz) * inv;
          if (v < 0 || u + v > 1) continue;
          const d = (bx * qx + by * qy + bz * qz) * inv;
          if (d > 0 && d < best) { best = d; found = i; hit.u = u; hit.v = v; }
        }
      } else {
        const a = enter(8 * first), b = enter(8 * first + 8), swap = b < a;
        const near = swap ? b : a, far = swap ? a : b;
        if (far < Infinity) { stack[top] = swap ? first : first + 1; entry[top++] = far; }
        if (near < Infinity) { node = swap ? first + 1 : first; continue; }
      }
      do { if (!top) { node = -1; break; } node = stack[--top]; } while (entry[top] >= best);
      if (node < 0) break;
    }
    hit.distance = best;
    hit.part = found < 0 ? -1 : whose[found];
    if (found >= 0) {
      const t = 9 * found, ax = tri[t + 3], ay = tri[t + 4], az = tri[t + 5], bx = tri[t + 6], by = tri[t + 7], bz = tri[t + 8];
      hit.x = ay * bz - az * by; hit.y = az * bx - ax * bz; hit.z = ax * by - ay * bx;
      hit.back = hit.x * dx + hit.y * dy + hit.z * dz > 0;
      const s = (hit.back ? -1 : 1) / (Math.hypot(hit.x, hit.y, hit.z) || 1);
      hit.x *= s; hit.y *= s; hit.z *= s;
    }
    return hit;
  };
}

/** Whether anything stands within `limit` metres of a place in some direction. What did for the ray before is tried first:
 *  with rays of `kinds` that differ, as towards several places, for the last one of the same kind. */
export function blocker({ nodes, triangles }: Tree, kinds = 1) {
  const box = new Float32Array(nodes), info = new Uint32Array(nodes), tri = new Float32Array(triangles), stack = new Uint32Array(128);
  const last = new Uint32Array(kinds);
  return (x: number, y: number, z: number, dx: number, dy: number, dz: number, limit: number, kind = 0) => {
    const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
    const meets = (i: number) => {
      const t = 9 * i, ax = tri[t + 3], ay = tri[t + 4], az = tri[t + 5], bx = tri[t + 6], by = tri[t + 7], bz = tri[t + 8];
      const px = dy * bz - dz * by, py = dz * bx - dx * bz, pz = dx * by - dy * bx, det = ax * px + ay * py + az * pz;
      if (det === 0) return false;
      const inv = 1 / det, sx = x - tri[t], sy = y - tri[t + 1], sz = z - tri[t + 2], u = (sx * px + sy * py + sz * pz) * inv;
      if (u < 0 || u > 1) return false;
      const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax, v = (dx * qx + dy * qy + dz * qz) * inv;
      if (v < 0 || u + v > 1) return false;
      const d = (bx * qx + by * qy + bz * qz) * inv;
      return d > 0 && d < limit;
    };
    const enter = (o: number) => {
      const a = (box[o] - x) * ix, b = (box[o + 3] - x) * ix, c = (box[o + 1] - y) * iy, d = (box[o + 4] - y) * iy;
      const e = (box[o + 2] - z) * iz, f = (box[o + 5] - z) * iz;
      const near = Math.max(a < b ? a : b, c < d ? c : d, e < f ? e : f, 0);
      return near <= Math.min(a < b ? b : a, c < d ? d : c, e < f ? f : e) && near < limit ? near : Infinity;
    };
    if (meets(last[kind])) return true;
    for (let top = 0, node = 0; ; ) {
      const o = 8 * node, many = info[o + 7], first = info[o + 6];
      if (many) {
        for (let i = first; i < first + many; i++) if (meets(i)) { last[kind] = i; return true; }
      } else {
        // The nearer one first: what hides a place mostly lies close to it.
        const a = enter(8 * first), b = enter(8 * first + 8), swap = b < a;
        if ((swap ? a : b) < Infinity) stack[top++] = swap ? first : first + 1;
        if ((swap ? b : a) < Infinity) { node = swap ? first + 1 : first; continue; }
      }
      if (!top) return false;
      node = stack[--top];
    }
  };
}
