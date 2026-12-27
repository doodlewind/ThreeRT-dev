// One surface with all its levels of detail: a cluster DAG (../virtual/build.ts) of what a camera can see of it. Its
// clusters are handed on in runs. A run was made by one group of clusters and is replaced by another, so a renderer
// decides about groups alone: `coarse` = the group's error is small enough from where the camera is. It draws a run if
// the group that made it is coarse enough and the one that replaces it is not. Neighbours never disagree, and there is
// no gap, whichever processor does it and in whatever portions.
import { buildDag, ready, type DagCluster } from "../virtual/build.ts";
import { octEncode, ROOT } from "../virtual/format.ts";
import { gaps } from "./gap.ts";
import { GROUP, NONE, RUN } from "./runs.ts";
import { shown, type Look } from "./shown.ts";
import type { Tree } from "./trace.ts";

const CORNER = 11;
/** The error of a level, of that of the one before. */
const GROWTH = 1.3;
export type ReduceWork = {
  /** Of each surface: its triangles, the first of its corners and of its triangles among all, how much its shape counts, and
   *  whether it is a crowd of small parts, or glass. */
  surfaces: { soup: SharedArrayBuffer; corner: number; importance: number; crowd: boolean; thin: boolean }[];
  /** The sample at each corner, from which sides each triangle is seen (seen.ts), and how open each sample is. */
  ids: SharedArrayBuffer; seen: SharedArrayBuffer; open: SharedArrayBuffer;
  /** Channels of each sample as bytes, square roots of a share of the most: so many, and what the first of them count for
   *  in metres where a surface is made simpler. */
  light: SharedArrayBuffer; channels: number; weights: number[];
  /** All that stands there, and where the surfaces are in it. */
  tree: Tree; world: number[];
  /** How high above the ground one looks from, in metres. */
  eye: number;
};

export type Reduced = {
  position: Float32Array; normal: Int16Array; color: Uint16Array; uv: Float32Array; light: Uint8Array;
  index: Uint32Array; runs: Uint32Array; boxes: Float32Array; groups: Float32Array;
  /** Triangles of each cluster, one after the other in `index`. */
  clusters: Uint8Array;
  /** Of each triangle: 1, or 3 if it is seen from behind too. */
  sides: Uint8Array;
  before: number;
};

/** What counts as much as a dent, in metres: a normal that turns by a right angle, a colour from black to white. */
const NORMAL = 0.02, COLOUR = 0.03;
/** What it counts for when a part of a crowd goes and its neighbour grows, as a share of its size. */
const PART = 0.3;

export function reduce(work: ReduceWork) {
  const ids = new Uint32Array(work.ids), seen = new Uint8Array(work.seen), open = new Float32Array(work.open), light = new Uint8Array(work.light), { channels, weights } = work, away = gaps(work.tree, work.world, work.eye);
  const front = shown(work.tree, work.world, ids, seen, light, channels);
  return async (job: number): Promise<Reduced> => {
    await ready;
    const { soup: shared, corner, importance, crowd, thin } = work.surfaces[job], soup = new Float32Array(shared), corners = soup.length / CORNER;
    // Corners that agree in everything a picture can show are one.
    const known = new Map<string, number>(), index: number[] = [], pick: number[] = [], turned: number[] = [], from: number[] = [];
    for (let i = 0; i < corners; i++) {
      const side = seen[Math.floor((corner + i) / 3)];
      if (!side) { i += 2; continue; }
      // What is only seen from behind has its front there from now on. As three.js does it, its normals turn too.
      const back = side === 2, v = back && i % 3 ? i + (i % 3 === 1 ? 1 : -1) : i, o = CORNER * v;
      let key = back ? "-" : "";
      for (let k = 0; k < CORNER; k++) key += String.fromCharCode(32 + ((Math.round(soup[o + k] * (k < 3 ? 2000 : k < 6 ? 60 : k < 9 ? 160 : 512)) + 0x40000000) & 0x7fff), 32 + ((Math.round(soup[o + k] * (k < 3 ? 2000 : k < 6 ? 60 : k < 9 ? 160 : 512)) + 0x40000000) >> 15));
      let n = known.get(key);
      if (n === undefined) { known.set(key, (n = pick.length)); pick.push(v); turned.push(back ? -1 : 1); }
      index.push(n);
      if (i % 3 === 2) from.push(side === 3 ? 3 : 1);
    }
    known.clear();
    if (!index.length) return { position: new Float32Array(), normal: new Int16Array(), color: new Uint16Array(), uv: new Float32Array(), light: new Uint8Array(), index: new Uint32Array(), runs: new Uint32Array(), boxes: new Float32Array(), groups: new Float32Array(), clusters: new Uint8Array(), sides: new Uint8Array(), before: corners / 3 };
    const n = pick.length, size = 3 + weights.length, uv = new Float32Array(2 * n), position = new Float32Array(3 * n), normal = new Float32Array(3 * n), data = new Float32Array(size * n), outer = new Float32Array(n);
    pick.forEach((v, i) => {
      const o = CORNER * v, s = ids[corner + v];
      position.set(soup.subarray(o, o + 3), 3 * i);
      for (let a = 0; a < 3; a++) normal[3 * i + a] = turned[i] * soup[o + 3 + a];
      data.set(soup.subarray(o + 6, o + 9), size * i);
      uv.set(soup.subarray(o + 9, o + 11), 2 * i);
      for (let c = 0; c < weights.length; c++) data[size * i + 3 + c] = light[s * channels + c] / 255;
      // Its rays go half a metre at most.
      outer[i] = open[s] / 2;
    });
    // One that stands for others is seen from behind too if something at each of its corners is.
    const both = new Uint8Array(n);
    from.forEach((side, t) => { if (side === 3) for (let k = 0; k < 3; k++) both[index[3 * t + k]] = 1; });
    const dag = buildDag({ position, normal, uv, index: Uint32Array.from(index) }, {
      name: String(job), joints: 1, growth: GROWTH, outer, gap: (corners, [a, b, c], error) => (both[a] && both[b] && both[c] ? Infinity : away(corners, error)), detail: importance, weights: { normal: NORMAL }, aggregate: crowd ? PART / importance : undefined,
      extra: { data, size, weights: [COLOUR, COLOUR, COLOUR, ...weights], hue: 3 },
    });
    // The finest clusters have the triangles as they were given, turned at most.
    const sides = new Map<string, number>(), key = (a: number, b: number, c: number) => [a, b, c].sort((x, y) => x - y).join();
    for (let t = 0; t < from.length; t++) { const k = key(index[3 * t], index[3 * t + 1], index[3 * t + 2]); sides.set(k, (sides.get(k) ?? 0) | from[t]); }
    // A level that lies behind what it stands for has the look of that, not its own.
    const look = (v: number, error: number, to: Look) => {
      const own = pick[dag.source[v]], o = CORNER * own + 6, l = channels * ids[corner + own];
      for (let a = 0; a < 3; a++) to.color[a] = soup[o + a];
      for (let c = 0; c < channels; c++) to.light[c] = light[l + c];
      if (error > 0 && !thin) front(dag.position, dag.normal, 3 * v, error, to, soup, corner / 3);
    };
    return { ...arrange(dag.clusters, dag.position, dag.normal, dag.uv!, dag.source, look, channels, (a, b, c) => sides.get(key(a, b, c)) ?? (both[a] && both[b] && both[c] ? 3 : 1)), before: corners / 3 };
  };
}

const spread = (v: number) => { v = Math.min(1023, Math.max(0, Math.floor(v * 1023))); v = (v | (v << 16)) & 0x030000ff; v = (v | (v << 8)) & 0x0300f00f; v = (v | (v << 4)) & 0x030c30c3; return (v | (v << 2)) & 0x09249249; };

function arrange(clusters: DagCluster[], position: Float32Array, normal: Float32Array, uv: Float32Array, source: Uint32Array, look: (vertex: number, error: number, to: Look) => void, channels: number, side: (a: number, b: number, c: number) => number): Omit<Reduced, "before"> {
  const groups: number[] = [], numbers = new Map<string, number>();
  const group = (sphere: readonly number[], error: number) => {
    const key = sphere.join() + "," + error;
    let g = numbers.get(key);
    if (g === undefined) { numbers.set(key, (g = groups.length / GROUP)); groups.push(Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity, error); }
    return g;
  };
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  for (const { bounds: b } of clusters) [b.centerX, b.centerY, b.centerZ].forEach((x, a) => { low[a] = Math.min(low[a], x); high[a] = Math.max(high[a], x); });
  const wide = Math.max(1e-9, ...high.map((h, a) => h - low[a])), curve = (x: number, y: number, z: number) => spread((x - low[0]) / wide) | (spread((y - low[1]) / wide) << 1) | (spread((z - low[2]) / wide) << 2);
  const sets = new Map<string, { list: DagCluster[]; from: number; into: number; error: number; at: number }>();
  for (const c of clusters) {
    const from = c.level && c.error > 0 ? group(c.sphere, c.error) : NONE, into = c.parentError >= ROOT ? NONE : group(c.parentSphere, c.parentError), key = from + "," + into, set = sets.get(key);
    if (set) set.list.push(c);
    else { const s = into === NONE ? c.sphere : c.parentSphere; sets.set(key, { list: [c], from, into, error: c.error, at: curve(s[0], s[1], s[2]) }); }
  }
  // The coarsest first, neighbours next to each other: what is drawn alike lies together.
  const step = (e: number) => (e > 0 ? Math.round(Math.log2(e) * 2) : -99), order = [...sets.values()].sort((a, b) => step(b.error) - step(a.error) || a.at - b.at || a.from - b.from);
  // Corners at one place that differ by less than anybody sees at the run's error are one. A vertex of a coarser run serves a
  // finer one if it is close enough for that.
  const heads = new Map<string, number[]>(), used: number[] = [], colors: number[] = [], here: Look = { color: [0, 0, 0], light: new Uint8Array(channels) };
  let lights = new Uint8Array(channels << 12);
  const one = (v: number, error: number) => {
    look(v, error, here);
    const key = `${position[3 * v]},${position[3 * v + 1]},${position[3 * v + 2]}`, list = heads.get(key) ?? [];
    const bend = Math.min(0.45, 0.02 + 4 * error), hue = Math.min(0.06, 0.004 + error / 2), slide = Math.min(0.02, error / 20), dim = 255 * Math.min(0.1, 0.012 + error);
    for (const i of list) {
      const w = used[i];
      if (w !== v) {
        if (Math.hypot(normal[3 * v] - normal[3 * w], normal[3 * v + 1] - normal[3 * w + 1], normal[3 * v + 2] - normal[3 * w + 2]) > bend) continue;
        if (Math.abs(uv[2 * v] - uv[2 * w]) > slide || Math.abs(uv[2 * v + 1] - uv[2 * w + 1]) > slide) continue;
      }
      let same = true;
      for (let a = 0; a < 3; a++) if (Math.abs(Math.sqrt(here.color[a]) - Math.sqrt(colors[3 * i + a])) > hue) same = false;
      for (let c = 0; same && c < channels; c++) if (Math.abs(here.light[c] - lights[i * channels + c]) > dim) same = false;
      if (same) return i;
    }
    const i = used.push(v) - 1;
    list.push(i);
    heads.set(key, list);
    colors.push(...here.color);
    if ((i + 1) * channels > lights.length) { const more = new Uint8Array(2 * lights.length); more.set(lights); lights = more; }
    lights.set(here.light, i * channels);
    return i;
  };
  const index: number[] = [], runs = new Uint32Array(RUN * order.length), boxes = new Float32Array(6 * order.length), sizes: number[] = [], sides: number[] = [];
  order.forEach(({ list, from, into, error }, r) => {
    const first = index.length, mine = new Map<number, number>(), box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    runs.set([first, 0, from, into, sizes.length, list.length], RUN * r);
    for (const c of list) {
      sizes.push(c.triangles.length / 3);
      for (let t = 0; t < c.triangles.length; t += 3) sides.push(side(source[c.triangles[t]], source[c.triangles[t + 1]], source[c.triangles[t + 2]]));
      for (const corner of c.triangles) {
        let i = mine.get(corner);
        if (i === undefined) mine.set(corner, (i = one(corner, error)));
        index.push(i);
        for (let a = 0; a < 3; a++) { const x = position[3 * corner + a]; if (x < box[a]) box[a] = x; if (x > box[3 + a]) box[3 + a] = x; }
      }
    }
    runs[RUN * r + 1] = index.length - first;
    boxes.set(box, 6 * r);
    // The spheres of a DAG nest, and reach much further than what is in them. Whoever decides goes by the place itself.
    for (const g of [from, into]) if (g !== NONE) for (let a = 0; a < 3; a++) {
      groups[GROUP * g + a] = Math.min(groups[GROUP * g + a], box[a]);
      groups[GROUP * g + 3 + a] = Math.max(groups[GROUP * g + 3 + a], box[3 + a]);
    }
  });
  const out = { position: new Float32Array(3 * used.length), normal: new Int16Array(2 * used.length), color: new Uint16Array(4 * used.length), uv: new Float32Array(2 * used.length), light: lights.slice(0, channels * used.length) };
  used.forEach((v, i) => {
    out.position.set(position.subarray(3 * v, 3 * v + 3), 3 * i);
    octEncode(normal[3 * v], normal[3 * v + 1], normal[3 * v + 2], out.normal, 2 * i);
    for (let a = 0; a < 3; a++) out.color[4 * i + a] = Math.round(Math.min(1, Math.max(0, colors[3 * i + a])) * 65535);
    out.color[4 * i + 3] = 65535;
    out.uv.set(uv.subarray(2 * v, 2 * v + 2), 2 * i);
  });
  return { ...out, index: Uint32Array.from(index), runs, boxes, groups: Float32Array.from(groups), clusters: Uint8Array.from(sizes), sides: Uint8Array.from(sides) };
}
