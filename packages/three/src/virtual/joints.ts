// Makes one surface of what stands close together, as the stones of a wall: no edge collapse joins what does not touch.
// Two things happen to the triangles of a group once the error is large enough for them. The sides of a joint that nobody
// sees any more go, and what they were the sides of grows until it meets in the middle: stones do not stand corner to
// corner. And corners that are closer to each other than the error become one.

/** What is solid and thinner than this share of the error may close as well. */
const SOLID = 0.4;
/** Corners closer than this share of the error are at one place. */
const MET = 0.1;

export type Pieces = {
  indices: ArrayLike<number>;
  /** Three numbers a vertex, and its normal: the first three of `width`. */
  position: Float32Array; look: Float32Array; width: number;
  /** Of each vertex the first one at its place, and 1 where other groups have that place too. */
  head: number[]; lock: Uint8Array;
  /** Where corners meet, they meet at the one with the most of this. */
  rank: (vertex: number) => number;
  /** Vertices that have the same number at a place are one there. */
  kind: (vertex: number, at: number) => number;
  gap?: (triangle: readonly [number, number, number], error: number) => number;
};
/** A corner of the surface that is left: the vertices that it is like, and one that was at its place before. */
export type Corner = { like: number[]; at: number };
export type Joined = { triangles: number[]; corners: Corner[]; position: Float32Array; moved: (vertex: number) => boolean; error: number };

export function join({ indices, position: p, look, width, head, lock, rank, kind, gap }: Pieces, limit: number, joints: number): Joined | undefined {
  const near = limit * joints, thin = limit * Math.min(joints, SOLID), total = indices.length, places = head.flatMap((h, i) => (h === i ? [i] : [])), to = Int32Array.from(head);
  const held = (i: number) => (lock[i] & 1) === 1, off = (a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number) => Math.hypot(a[i * 3] - b[j * 3], a[i * 3 + 1] - b[j * 3 + 1], a[i * 3 + 2] - b[j * 3 + 2]);
  let error = 0, widest = 0;

  // What faces something so near goes, and its corners go half of the way there: to planes, for each its normal and how far
  // out it is.
  const gone = new Set<number>(), planes = new Map<number, number[][]>();
  const onto = (i: number, plane: number[]) => {
    let all = planes.get(i); if (!all) planes.set(i, all = []);
    // Of two that look the same way, the one that is further out here.
    const out = ([x, y, z, far]: number[]) => far - x * p[i * 3] - y * p[i * 3 + 1] - z * p[i * 3 + 2], same = all.findIndex(o => o[0] * plane[0] + o[1] * plane[1] + o[2] * plane[2] > 0.9);
    if (same < 0) all.push(plane); else if (out(plane) > out(all[same])) all[same] = plane;
  };
  if (gap) for (let t = 0; t < total; t += 3) {
    const v = [indices[t], indices[t + 1], indices[t + 2]] as const;
    // One whose corners other groups have too cannot close its joint yet.
    if (v.some(held)) continue;
    const away = gap(v, limit);
    if (away === Infinity) continue;
    gone.add(t); widest = Math.max(widest, away); error = Math.max(error, Math.min(limit, away / 2));
    const [a, b, c] = v.map(i => i * 3), e = [0, 1, 2].map(k => p[b + k] - p[a + k]), f = [0, 1, 2].map(k => p[c + k] - p[a + k]), n = [e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]], l = Math.hypot(n[0], n[1], n[2]) || 1, [x, y, z] = n.map(k => k / l);
    for (const i of v.map(i => head[i])) onto(i, [x, y, z, x * p[i * 3] + y * p[i * 3 + 1] + z * p[i * 3 + 2] + away / 2]);
  }
  /** Where a corner is on all of its planes. */
  const spot = new Map<number, number[]>(), settle = (i: number) => {
    const all = planes.get(i)!, at = [...p.subarray(i * 3, i * 3 + 3)];
    for (let turn = all.length > 1 ? 6 : 1; turn > 0; turn--) for (const [x, y, z, far] of all) { const s = far - at[0] * x - at[1] * y - at[2] * z; at[0] += s * x; at[1] += s * y; at[2] += s * z; }
    const d = off(at, 0, p, i); if (d > 1e-6 && d < near + widest) spot.set(i, at);
  };
  for (const i of planes.keys()) settle(i);
  const q = p.slice(); for (const [i, at] of spot) q.set(at, i * 3);

  // Where nothing goes on: what is left there is the edge of a joint that has closed, and has to stay where it is.
  const edges = new Map<number, number>(), side = (a: number, b: number) => { a = head[a]; b = head[b]; return a < b ? a * head.length + b : b * head.length + a; }, end = new Uint8Array(head.length);
  for (let t = 0; t < total; t += 3) if (!gone.has(t)) for (let k = 0; k < 3; k++) { const e = side(indices[t + k], indices[t + ((k + 1) % 3)]); edges.set(e, (edges.get(e) ?? 0) + 1); }
  for (const [e, n] of edges) if (n === 1) { end[Math.floor(e / head.length)] = 1; end[e % head.length] = 1; }

  // First corners that are at one place now, then those that are close: around the ones that matter most.
  const members = new Map<number, number[]>(places.map(i => [i, [i]])), before = (a: number, b: number) => Number(held(b)) - Number(held(a)) || end[b] - end[a] || rank(b) - rank(a) || a - b;
  const cells = new Map<string, number[]>(), cell = (i: number, x = 0, y = 0, z = 0) => `${Math.floor(q[i * 3] / near) + x},${Math.floor(q[i * 3 + 1] / near) + y},${Math.floor(q[i * 3 + 2] / near) + z}`;
  for (const i of places) { const key = cell(i), l = cells.get(key); if (l) l.push(i); else cells.set(key, [i]); }
  // What stands on both sides of a gap looks across it. The two sides of a board look away from each other: to close that
  // would be to lose the board.
  const apart = (i: number, j: number, d: number) => {
    const at = (v: number, w: number) => [0, 1, 2].reduce((sum, c) => sum + look[v * width + c] * (q[w * 3 + c] - q[v * 3 + c]), 0) / (d || 1);
    return at(i, j) < -0.3 && at(j, i) < -0.3;
  };
  places.sort(before);
  for (const within of [near * MET, near]) for (const i of places) {
    if (to[i] !== i) continue;
    for (let x = -1; x < 2; x++) for (let y = -1; y < 2; y++) for (let z = -1; z < 2; z++) for (const j of cells.get(cell(i, x, y, z)) ?? []) {
      if (j === i || to[j] !== j || held(j) || before(i, j) > 0) continue;
      const d = off(q, i, q, j), all = members.get(j)!;
      if (d >= within || (d >= thin && apart(i, j, d)) || all.some(k => off(q, k, q, i) >= near)) continue;
      for (const k of all) { to[k] = i; error = Math.max(error, off(q, k, q, i) / joints); }
      members.get(i)!.push(...all);
    }
  }
  // The one that they meet at is on the planes of all of them.
  const more = new Set<number>();
  for (const i of places) if (to[i] !== i && planes.has(i) && !held(to[i])) { for (const plane of planes.get(i)!) onto(to[i], plane); more.add(to[i]); }
  for (const i of more) settle(i);
  for (const i of more) { const at = spot.get(i); if (at) { for (const k of members.get(i)!) error = Math.max(error, off(at, 0, q, k) / joints); q.set(at, i * 3); } }

  // What is left, with one corner for each kind at a place. Two at one place would be a seam, and a seam that ends at an
  // edge holds that edge.
  const goes = head.map(h => to[h]), folded = without(indices, i => goes[i], i => q.subarray(goes[i] * 3, goes[i] * 3 + 3)), corners: Corner[] = [], known = new Map<number, number>(), slot = new Int32Array(head.length).fill(-1);
  const corner = (like: number, at: number) => { const k = kind(like, at); let o = known.get(k); if (o === undefined) { known.set(k, o = corners.length); corners.push({ like: [], at }); } return o; };
  const triangles: number[] = [];
  for (let t = 0; t < total; t += 3) if (!gone.has(t) && !folded.has(t)) for (let k = 0; k < 3; k++) { const i = indices[t + k]; if (slot[i] < 0) { slot[i] = corner(i, goes[i]); corners[slot[i]].like.push(i); } triangles.push(slot[i]); }

  return error ? { triangles, corners, position: q, moved: i => spot.has(i), error } : undefined;
}

/** Pairs of triangles that a closed joint has brought together: the walls that looked at each other are gone, and so is
 *  one of two that look the same way. The sides of a thin board look away from each other and stay. */
function without(triangles: ArrayLike<number>, at: (corner: number) => number, position: (corner: number) => ArrayLike<number>) {
  const known = new Map<string, number[]>(), gone = new Set<number>();
  for (let t = 0; t < triangles.length; t += 3) {
    const v = [at(triangles[t]), at(triangles[t + 1]), at(triangles[t + 2])];
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2]) { gone.add(t); continue; }
    const low = v.indexOf(Math.min(...v)), [a, b, c] = [v[low], v[(low + 1) % 3], v[(low + 2) % 3]], turned = b > c, key = turned ? `${a},${c},${b}` : `${a},${b},${c}`;
    const others = known.get(key);
    if (!others) { known.set(key, [t, Number(turned)]); continue; }
    let stays = true;
    for (let i = 0; i < others.length; i += 2) {
      const o = others[i];
      if (gone.has(o)) continue;
      if (others[i + 1] === Number(turned)) { stays = false; break; }
      const p = [0, 1, 2].map(k => position(triangles[t + k])), q = [0, 1, 2].map(k => position(triangles[o + k]));
      const u = [0, 1, 2].map(k => p[1][k] - p[0][k]), w = [0, 1, 2].map(k => p[2][k] - p[0][k]), to = [0, 1, 2].map(k => q[0][k] + q[1][k] + q[2][k] - p[0][k] - p[1][k] - p[2][k]);
      if ((u[1] * w[2] - u[2] * w[1]) * to[0] + (u[2] * w[0] - u[0] * w[2]) * to[1] + (u[0] * w[1] - u[1] * w[0]) * to[2] > 0) { gone.add(o); stays = false; break; }
    }
    if (stays) others.push(t, Number(turned)); else gone.add(t);
  }
  return gone;
}
