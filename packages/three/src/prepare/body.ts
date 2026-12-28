// What moves as one: a car, a figure in each of its poses. It is prepared once, in its own coordinates, for wherever it
// gets to. The light there is not its to know, but how much of any light gets to each of its corners past the rest of it
// is, and how dark the ground is under it. A body is small and all of it comes near and goes far together, so its levels
// are of the whole: one draw, and nothing to choose but a number.
import { MeshoptSimplifier } from "three/addons/libs/meshopt_simplifier.module.js";
import { octEncode } from "../virtual/format.ts";
import { directions } from "./light.ts";
import { tracer, tree } from "./trace.ts";

const Simplifier = MeshoptSimplifier as any;
const CORNER = 11;
/** What counts as much as a dent, in metres: a normal that turns by a right angle, a colour from black to white. A picture
 *  that slides over it counts half as much as it slides, and a joint that bends as much as it is off in other poses. */
const NORMAL = 0.02, COLOUR = 0.04, SLIDE = 0.5;
/** Other poses that a level looks at. */
const BENT = 3;
/** A level has at most this share of the triangles of the one before, and there are no more of them than this: enough for a
 *  scan with a million. A device begins with the first one that it can show (fit.ts). */
const FEWER = 0.45, LEVELS = 12;
/** Fewer triangles than this are not worth another level. */
const LEAST = 40;
/** The levels of a surface keep to the seams of its picture and to lines between its colours for as long as that takes no more
 *  than so many times the triangles: a face is worth more than the shape of a sleeve. */
const SEAMS = 4;
/** The error of a level is at least so many times that of the one before. */
const STEPS = 1.25;
/** The cosine to which faces that meet are smooth to each other, and how close to their middle a normal has to be that was
 *  there before. */
const SMOOTH = 0.766, ALIKE = 0.94;
/** Colours at one place that differ by no more are one: a line that nobody sees is no seam. */
const TINT = 0.07;
/** Metres between the places of the ground whose shade is known, at most so many along a side, and how far it reaches
 *  beside the body, for its height. */
const STEP = 0.25, MOST = 24, BESIDE = 0.4;
const LIFT = 0.004;
/** Of a triangle with shorter sides than this all shows, or nothing. */
const SMALL = 0.03;
/** How far the two sides of a sheet are apart. */
const SHEET = 0.001;

export type BodyWork = { bodies: { surfaces: { importance: number; thin: boolean; both: boolean; pictured: boolean }[]; soups: SharedArrayBuffer[][] }[] };
export type Shaped = {
  box: number[]; levels: number[];
  /** `pictured`: so many levels, from the finest on, keep to the seams of its picture. */
  parts: { position: Float32Array; normal: Int16Array; color: Uint16Array; uv: Float32Array; open: Uint8Array; index: Uint32Array; ranges: number[]; pictured: number }[];
  shade: { from: [number, number]; step: [number, number]; size: [number, number]; data: Uint8Array };
};

export function body({ bodies }: BodyWork) {
  return async (job: number): Promise<Shaped> => {
    await Simplifier.ready;
    const { surfaces, soups: shared } = bodies[job], poses = shared.length;
    let soups: Float32Array[][] = shared.map((pose) => pose.map((b) => new Float32Array(b)));
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (const pose of soups) for (const soup of pose) for (let o = 0; o < soup.length; o += CORNER) for (let a = 0; a < 3; a++) { box[a] = Math.min(box[a], soup[o + a]); box[3 + a] = Math.max(box[3 + a], soup[o + a]); }
    const some = poses > 1 ? [0, poses >> 1] : [0], around = some.map((pose) => surrounded(soups[pose].filter((_, i) => !surfaces[i].thin), box));
    // Nobody gets into it: what does not show from outside, through its panes too, is not there. Closed seats and engines
    // would have most of the triangles that a level can have. What bends shows more of itself in one pose than in another,
    // and has little inside.
    const shown = surfaces.map(({ thin, both }, i) => (thin || poses > 1 ? undefined : front(soups[0][i], around[0], both)));
    soups = soups.map((pose) => pose.map((soup, i) => (shown[i] ? only(soup, shown[i]) : soup)));
    // What can be seen from behind has another side there, as the sheets of a scene do.
    const rears = surfaces.map(({ both }, i) => (both ? rear(some.map((pose) => soups[pose][i]), around) : []));
    soups = soups.map((pose) => pose.map((soup, i) => turned(soup, rears[i])));

    const pieces = surfaces.map(({ importance, pictured }, i) => piece(soups.map((pose) => pose[i]), pictured, importance)), { levels, cuts, along } = simpler(pieces, Math.hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]));
    // The finest level first: a device that has no use for it leaves out the front of the vertices.
    const made = pieces.map(({ corners }) => ({ corners, index: [] as number[], ranges: [] as number[], used: new Map<number, number>() }));
    levels.forEach((_, l) => {
      const faced = l ? facing(pieces, cuts[l]) : pieces.map(({ own }) => own);
      made.forEach(({ index, ranges, used }, i) => {
        const first = index.length;
        for (const v of faced[i]) { let n = used.get(v); if (n === undefined) used.set(v, (n = used.size)); index.push(n); }
        ranges.push(first, index.length - first);
      });
    });
    const parts = pieces.map(({ soups: each, corners, normals, colours }, i) => {
      const { index, ranges, used } = made[i], n = used.size, position = new Float32Array(3 * n * poses), normal = new Int16Array(2 * n * poses), color = new Uint16Array(4 * n), uv = new Float32Array(2 * n), open = new Uint8Array(n), at = new Float32Array(6);
      let k = 0;
      for (const v of used.keys()) {
        const o = CORNER * corners[v], own = normals.get(v);
        for (const [pose, soup] of each.entries()) {
          position.set(soup.subarray(o, o + 3), 3 * (pose * n + k));
          const [x, y, z] = own ? own.subarray(3 * pose) : soup.subarray(o + 3);
          octEncode(x, y, z, normal, 2 * (pose * n + k));
        }
        const tint = colours.get(v) ?? each[0].subarray(o + 6);
        for (let a = 0; a < 3; a++) color[4 * k + a] = Math.round(65535 * Math.min(1, Math.max(0, tint[a])));
        color[4 * k + 3] = 65535;
        uv[2 * k] = each[0][o + 9]; uv[2 * k + 1] = each[0][o + 10];
        let free = 0;
        for (const [l, pose] of some.entries()) { at.set(each[pose].subarray(o, o + 6)); if (own) at.set(own.subarray(3 * pose, 3 * pose + 3), 3); free += around[l].open(at) / some.length; }
        open[k] = Math.round(255 * free);
        k++;
      }
      return { position, normal, color, uv, open, index: Uint32Array.from(index), ranges, pictured: surfaces[i].pictured ? along[i] : 0 };
    });
    return { box, levels, parts, shade: shade(box, around.map(({ over }) => over)) };
  };
}

/** A surface as the simplifier takes it. Its points are corners that agree in all but their normals: a crease is no seam.
 *  A vertex of a level is a corner of the soup, so it is where that is in every pose, or one with a normal of its own. */
type Piece = {
  soups: Float32Array[]; importance: number;
  /** Of the vertices: their corner of the soup, and their normals in all poses and their colours where they are not that corner's. */
  corners: number[]; normals: Map<number, Float32Array>; colours: Map<number, number[]>;
  /** Vertices by point, and of the soup itself by corner. */
  members: number[][]; own: Uint32Array;
  /** Points by corner of a triangle, and where they are. */
  index: Uint32Array; position: Float32Array;
  /** Where there are seams, of a point the one that stands for all at its place when a level crosses them, and what those say. */
  place?: Uint32Array; across?: Said;
} & Said;
/** What the points say for the simplifier besides their places, and how much that counts. */
type Said = { says: Float32Array; weights: number[] };
function piece(soups: Float32Array[], pictured: boolean, importance: number): Piece {
  const [first] = soups, count = first.length / CORNER, near = [2000, 2000, 2000, 60, 60, 60, 160, 160, 160, 8192, 8192], tints = [6, 7, 8];
  /** Joins corners that agree in these numbers, in every pose, and in colour but for so little. */
  const joined = (also: readonly number[], tint: number) => {
    let size = 1024;
    while (size < 2 * count) size *= 2;
    const table = new Int32Array(size).fill(-1), of = new Uint32Array(count), pick: number[] = [], much = (soup: Float32Array, c: number, k: number) => Math.round(soup[CORNER * c + k] * near[k]);
    for (let c = 0; c < count; c++) {
      let hash = 0;
      for (let k = 0; k < 3; k++) hash = Math.imul(hash ^ much(first, c, k), 0x9e3779b1) ^ (hash >>> 15);
      for (const k of also) hash = Math.imul(hash ^ much(first, c, k), 0x9e3779b1) ^ (hash >>> 15);
      let slot = (hash ^ (hash >>> 13)) & (size - 1);
      for (; table[slot] >= 0; slot = (slot + 1) & (size - 1)) {
        const other = pick[table[slot]];
        if (also.every((k) => much(first, c, k) === much(first, other, k)) && tints.every((k) => Math.abs(first[CORNER * c + k] - first[CORNER * other + k]) <= tint) && soups.every((soup) => much(soup, c, 0) === much(soup, other, 0) && much(soup, c, 1) === much(soup, other, 1) && much(soup, c, 2) === much(soup, other, 2))) break;
      }
      if (table[slot] < 0) { table[slot] = pick.length; pick.push(c); }
      of[c] = table[slot];
    }
    return { of, pick };
  };
  const seam = pictured ? [9, 10] : [], points = joined(seam, TINT), vertices = joined([...tints, ...seam, 3, 4, 5], 1), spots = joined([], 1), n = points.pick.length, crosses = spots.pick.length < n;
  // After the points come the places: a level that crosses seams has those.
  const picks = crosses ? [...points.pick, ...spots.pick] : points.pick, members: number[][] = picks.map(() => []), position = new Float32Array(3 * picks.length), place = crosses ? new Uint32Array(n) : undefined;
  vertices.pick.forEach((c, v) => { members[points.of[c]].push(v); if (place) { place[points.of[c]] = n + spots.of[c]; members[n + spots.of[c]].push(v); } });
  picks.forEach((c, i) => position.set(first.subarray(CORNER * c, CORNER * c + 3), 3 * i));
  // How many metres a unit of the picture is wide.
  let metres = 0, flat = 0;
  for (let o = 0; o < first.length && pictured; o += 3 * CORNER) {
    const [u, v] = [1, 2].map((k) => [0, 1, 2, 9, 10].map((a) => first[o + k * CORNER + a] - first[o + a]));
    metres += Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]); flat += Math.abs(u[3] * v[4] - u[4] * v[3]);
  }
  const wide = flat > 0 ? Math.sqrt(metres / flat) : 0, other = soups.length > 1 ? [...new Set(Array.from({ length: BENT }, (_, i) => Math.round(((i + 1) * soups.length) / (BENT + 1))))].filter((p) => p && p < soups.length) : [];
  /** What all points say, with what is on both sides of a seam. */
  const said = (seam: number[]): Said => {
    const weights = [NORMAL, NORMAL, NORMAL, COLOUR, COLOUR, COLOUR, ...seam.map(() => SLIDE * wide), ...other.flatMap(() => [1, 1, 1])], says = new Float32Array(weights.length * picks.length);
    picks.forEach((c, i) => {
      const at = CORNER * c, mean = [0, 0, 0, 0, 0, 0];
      for (const v of members[i]) for (let a = 0; a < 6; a++) mean[a] += first[CORNER * vertices.pick[v] + 3 + a];
      const long = Math.hypot(mean[0], mean[1], mean[2]) || 1;
      says.set([...mean.map((x, a) => x / (a < 3 ? long : members[i].length)), ...seam.map((k) => first[at + k]), ...other.flatMap((pose) => [0, 1, 2].map((a) => soups[pose][at + a] - first[at + a]))], weights.length * i);
    });
    return { says, weights };
  };
  return { soups, importance, corners: vertices.pick, normals: new Map(), colours: new Map(), members, own: vertices.of, index: whole(points.of, position), position, ...said(seam), ...(place && { place, across: said([]) }) };
}
/** Without the triangles that are lines. */
const whole = (index: Uint32Array, position: Float32Array) => {
  const same = (a: number, b: number) => position[3 * a] === position[3 * b] && position[3 * a + 1] === position[3 * b + 1] && position[3 * a + 2] === position[3 * b + 2];
  return index.filter((_, i) => { const t = i - (i % 3); return !same(index[t], index[t + 1]) && !same(index[t + 1], index[t + 2]) && !same(index[t], index[t + 2]); });
};

/** The levels of all pieces together: the errors, from none on, at which there are clearly fewer triangles each time, and the
 *  points of each piece at each. `along`: how many of them keep to its seams. */
function simpler(pieces: Piece[], size: number) {
  const levels = [0], cuts = [pieces.map(({ index }) => index)], along = pieces.map(() => 1), crossed = pieces.map(() => false), total = (cut: Uint32Array[]) => cut.reduce((s, i) => s + i.length / 3, 0);
  const fewer = (source: Uint32Array, position: Float32Array, { says, weights }: Said, error: number, cross: boolean) => {
    const slot = new Int32Array(position.length / 3).fill(-1), used: number[] = [], index = source.map((v) => { if (slot[v] < 0) { slot[v] = used.length; used.push(v); } return slot[v]; });
    const some = (a: Float32Array, wide: number) => { const out = new Float32Array(wide * used.length); used.forEach((v, n) => out.set(a.subarray(wide * v, wide * v + wide), wide * n)); return out; };
    const [got] = Simplifier.simplifyWithAttributes(index, some(position, 3), 3, some(says, weights.length), weights.length, weights, null, 0, error, ["ErrorAbsolute", "Prune", ...(cross ? ["Permissive"] : [])]) as [Uint32Array, number];
    return got.map((v) => used[v]);
  };
  /** A piece with so large an error, made of a level with a small part of it: that is less work than from the start. */
  const cut = (i: number, error: number, cross: boolean) => {
    const from = Math.max(0, levels.findLastIndex((e) => e <= error / 4)), { position, place, across, importance } = pieces[i], source = cuts[from][i];
    if (!source.length) return source;
    return fewer(cross ? source.map((v) => place![v] ?? v) : source, position, cross ? across! : pieces[i], (error - levels[from]) / importance, cross);
  };
  /** The least error that leaves no more triangles than these. */
  const least = (most: number) => {
    const all = (error: number) => pieces.map((_, i) => cut(i, error, crossed[i]));
    let low = Math.max(levels.at(-1)!, 1e-4), high = Math.min(size, STEPS * low), got = all(high);
    while (total(got) > most) { if (high >= size) return { error: size, got, fits: false }; low = high; high = Math.min(size, high * 2); got = all(high); }
    for (let step = 0; step < 4 && low < high; step++) { const middle = Math.sqrt(low * high), some = all(middle); if (total(some) > most) low = middle; else { high = middle; got = some; } }
    return { error: high, got, fits: true };
  };
  while (levels.length < LEVELS && total(cuts.at(-1)!) >= LEAST) {
    const most = FEWER * total(cuts.at(-1)!);
    let next = least(most);
    for (;;) {
      // Half as far on: one that cannot do with less keeps all that it has until nothing of it is left.
      const half = Math.max(levels.at(-1)!, next.error / 2), dear = pieces.flatMap(({ place }, i) => (place && !crossed[i] && cut(i, half, false).length > SEAMS * cut(i, half, true).length + 3 * LEAST ? [i] : []));
      if (!dear.length) break;
      // Without their seams the same number is enough for a smaller error.
      for (const i of dear) crossed[i] = true;
      next = least(most);
    }
    if (!next.fits || !total(next.got) || next.error <= levels.at(-1)!) break;
    crossed.forEach((c, i) => { if (!c) along[i]++; });
    levels.push(next.error); cuts.push(next.got);
  }
  return { levels, cuts, along };
}

/** The vertices of a level: at each corner of a triangle the one at its point that faces as the level does there, from all of
 *  its faces that meet at that place smoothly. Of a fold that is gone the normals would shade a flat face as if it were one. */
function facing(pieces: Piece[], cut: Uint32Array[]) {
  const places = new Map<string, number[]>(), faces: { piece: Piece; at: number[]; way: number[]; angles: number[] }[] = [];
  const key = ({ position }: Piece, v: number) => `${position[3 * v]},${position[3 * v + 1]},${position[3 * v + 2]}`;
  /** The normal of a face, as long as twice its area, and the angles at its corners. */
  const face = (of: (corner: number, a: number) => number) => {
    const side = [0, 1, 2].map((k) => [0, 1, 2].map((a) => of((k + 1) % 3, a) - of(k, a))), long = side.map((s) => Math.hypot(...s) || 1e-12), [u, v] = side;
    return { way: [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], angles: [0, 1, 2].map((k) => { const b = (k + 2) % 3; return Math.acos(Math.max(-1, Math.min(1, -(side[k][0] * side[b][0] + side[k][1] * side[b][1] + side[k][2] * side[b][2]) / (long[k] * long[b])))); }) };
  };
  const unit = (v: number[]) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); }, dot = (a: ArrayLike<number>, b: ArrayLike<number>) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  pieces.forEach((piece, i) => {
    for (let t = 0; t < cut[i].length; t += 3) {
      const at = [...cut[i].subarray(t, t + 3)], { way, angles } = face((k, a) => piece.position[3 * at[k] + a]), n = faces.length;
      faces.push({ piece, at, way, angles });
      for (const v of at) { const k = key(piece, v), list = places.get(k); if (list) list.push(n); else places.set(k, [n]); }
    }
  });
  let n = 0;
  return pieces.map((piece, i) => {
    const out = new Uint32Array(cut[i].length), { members, corners, normals, colours, soups, place, across } = piece, first = soups[0];
    for (let t = 0; t < out.length; t += 3, n++) {
      const { at, way } = faces[n], own = unit(way);
      at.forEach((v, k) => {
        const here = key(piece, v), meet = places.get(here)!.filter((f) => dot(unit(faces[f].way), own) >= SMOOTH), corner = (f: number) => faces[f].at.findIndex((w) => key(faces[f].piece, w) === here);
        const sum = [0, 0, 0];
        for (const f of meet) for (let a = 0; a < 3; a++) sum[a] += faces[f].way[a] * faces[f].angles[corner(f)];
        const wanted = dot(sum, sum) > 0 ? unit(sum) : own;
        // Beyond a seam it has the colour of both sides.
        const o = across && v >= place!.length ? v * across.weights.length + 3 : 0, colour = o ? [...across!.says.subarray(o, o + 3)] : undefined;
        let best = -1, most = ALIKE;
        for (const m of members[v]) {
          const d = dot(normals.get(m) ?? first.subarray(CORNER * corners[m] + 3), wanted), its = colours.get(m) ?? first.subarray(CORNER * corners[m] + 6);
          if (d > most && (!colour || colour.every((c, a) => Math.abs(c - its[a]) <= TINT))) { most = d; best = m; }
        }
        if (best < 0) {
          // The same faces give its normal in every pose.
          const all = new Float32Array(3 * soups.length);
          soups.forEach((soup, pose) => {
            const total = [0, 0, 0];
            for (const f of meet.length ? meet : [n]) { const { piece: of, at: its } = faces[f], { way, angles } = face((c, a) => of.soups[pose][CORNER * of.corners[of.members[its[c]][0]] + a]), k = Math.max(0, corner(f)); for (let a = 0; a < 3; a++) total[a] += way[a] * angles[k]; }
            all.set(unit(total), 3 * pose);
          });
          best = corners.length;
          corners.push(corners[members[v][0]]); members[v].push(best); normals.set(best, all);
          if (colour) colours.set(best, colour);
        }
        out[t + k] = best;
      });
    }
    return out;
  });
}

type Around = ReturnType<typeof surrounded>;
/** A place of a triangle, so far from its middle to one of its corners, and where it faces there, or its back. */
function place(soup: Float32Array, o: number, corner: number, far: number, side: 1 | -1, out: Float32Array) {
  for (let a = 0; a < 6; a++) {
    const middle = (soup[o + a] + soup[o + CORNER + a] + soup[o + 2 * CORNER + a]) / 3;
    out[a] = (middle + far * (soup[o + corner * CORNER + a] - middle)) * (a < 3 ? 1 : side);
  }
  return out;
}
/** Most backs are those of something closed, and all rays go in vain. One that shows through a slit alone is not missed. */
const FEW = directions.filter((_, i) => i % 4 === 1);
/** The triangles whose backs can be seen in one of the poses. */
function rear(poses: Float32Array[], around: Around[]) {
  const from = new Float32Array(6), out: number[] = [];
  for (let o = 0; o < poses[0].length; o += 3 * CORNER) if (poses.some((soup, pose) => around[pose].seen(place(soup, o, 0, 0, -1, from), FEW))) out.push(o);
  return out;
}
/** The triangles that can be seen, and nothing if those are all. Of a large one a part may show. */
function front(soup: Float32Array, around: Around, both: boolean) {
  const from = new Float32Array(6), out: number[] = [], sides = both ? ([1, -1] as const) : ([1] as const);
  for (let o = 0; o < soup.length; o += 3 * CORNER) {
    let long = 0;
    for (let c = 0; c < 3; c++) { const p = o + c * CORNER, q = o + ((c + 1) % 3) * CORNER; long = Math.max(long, Math.hypot(soup[p] - soup[q], soup[p + 1] - soup[q + 1], soup[p + 2] - soup[q + 2])); }
    const places = long < SMALL ? 1 : 4;
    if (sides.some((side) => { for (let k = 0; k < places; k++) if (around.seen(place(soup, o, Math.max(0, k - 1), k ? 0.9 : 0, side, from))) return true; return false; })) out.push(o);
  }
  return 3 * CORNER * out.length < soup.length ? out : undefined;
}
const only = (soup: Float32Array, triangles: number[]) => { const out = new Float32Array(3 * CORNER * triangles.length); triangles.forEach((o, i) => out.set(soup.subarray(o, o + 3 * CORNER), 3 * CORNER * i)); return out; };
/** The triangles, and once more those from the other side. */
function turned(soup: Float32Array, rears: number[]) {
  if (!rears.length) return soup;
  const out = new Float32Array(soup.length + 3 * CORNER * rears.length);
  out.set(soup);
  let to = soup.length;
  for (const o of rears) for (const corner of [0, 2, 1]) {
    const from = o + corner * CORNER;
    out.set(soup.subarray(from, from + CORNER), to);
    for (let a = 0; a < 3; a++) { out[to + a] -= SHEET * out[to + 3 + a]; out[to + 3 + a] *= -1; }
    to += CORNER;
  }
  return out;
}

/** What is around a body: itself, and the ground that it stands on, which it leaves dark. */
function surrounded(soups: Float32Array[], box: number[]) {
  const count = soups.reduce((s, a) => s + a.length / CORNER, 0), solid = new Float32Array(3 * count);
  let at = 0;
  for (const soup of soups) for (let o = 0; o < soup.length; o += CORNER, at += 3) solid.set(soup.subarray(o, o + 3), at);
  const trace = count ? tracer(tree(solid, Uint32Array.from({ length: count / 3 }, (_, i) => i))) : undefined, known = new Map<string, number>();
  const past = (x: number, y: number, z: number, [dx, dy, dz]: readonly [number, number, number]) => {
    if (trace && trace(x, y, z, dx, dy, dz).part >= 0) return false;
    if (dy >= 0) return true;
    const far = (y - box[1]) / -dy, u = x + dx * far, w = z + dz * far;
    return u < box[0] || u > box[3] || w < box[2] || w > box[5];
  };
  return {
    /** Whether anything but the body itself is before a place that faces some way: in one of all directions, or of a few. */
    seen: ([px, py, pz, nx, ny, nz]: Float32Array, among = directions) => among.some((way) => nx * way[0] + ny * way[1] + nz * way[2] > 0.05 && past(px + SHEET * nx, py + SHEET * ny, pz + SHEET * nz, way)),
    /** How much of what is before a corner gets to it. */
    open(at: Float32Array) {
      const key = at.join(), old = known.get(key);
      if (old !== undefined) return old;
      const [px, py, pz, nx, ny, nz] = at;
      let all = 0, free = 0;
      for (const way of directions) {
        const cos = nx * way[0] + ny * way[1] + nz * way[2];
        if (cos <= 0.05) continue;
        all += cos;
        if (past(px + LIFT * nx, py + LIFT * ny, pz + LIFT * nz, way)) free += cos;
      }
      const share = all ? free / all : 1;
      known.set(key, share);
      return share;
    },
    /** How much of what is above a place of the ground it hides. */
    over(x: number, z: number) {
      let all = 0, gone = 0;
      for (const [dx, dy, dz] of directions) if (dy > 0.05) { all += dy; if (trace && trace(x, box[1] - LIFT, z, dx, dy, dz).part >= 0) gone += dy; }
      return gone / all;
    },
  };
}

function shade(box: number[], over: ((x: number, z: number) => number)[]): Shaped["shade"] {
  const beside = BESIDE * (box[4] - box[1]), from: [number, number] = [box[0] - beside, box[2] - beside], long = [box[3] + beside - from[0], box[5] + beside - from[1]];
  const size = long.map((l) => Math.min(MOST, Math.max(3, Math.ceil(l / STEP) + 1))) as [number, number], step = long.map((l, a) => l / (size[a] - 1)) as [number, number], data = new Uint8Array(size[0] * size[1]);
  for (let j = 0; j < size[1]; j++) for (let i = 0; i < size[0]; i++) {
    // It ends in nothing at the edge.
    const edge = i === 0 || j === 0 || i === size[0] - 1 || j === size[1] - 1;
    data[i + j * size[0]] = edge ? 0 : Math.round((255 * over.reduce((s, f) => s + f(from[0] + i * step[0], from[1] + j * step[1]), 0)) / over.length);
  }
  return { from, step, size, data };
}
