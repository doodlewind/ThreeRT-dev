// Cuts a prepared scene down to what one device has room for. The rule is the same for all of them: a device says how
// many bytes of geometry it holds, what a vertex and an index take there, and how small an error its picture can show.
// The finest levels go first, where no camera gets close enough to miss them, and then everywhere until it fits. What is
// left is a prepared scene of the same form.
import { Bytes, view, type Channel, type Plan, type SurfaceRecord } from "./file.ts";
import { always, GROUP, linksOf, NONE, RUN } from "./runs.ts";

export type Room = {
  /** Bytes for vertices and indices together, or each where they do not share a memory, and what one takes on this device. */
  geometry: number | { vertices: number; indices: number }; vertex: number; index: number;
  /** The least error in radians that a picture there can show: a pixel. */
  radians: number;
  /** The channels of the light that its materials read, in this order. Of lamps, those of all groups or only of some, by name. */
  light: (Channel["kind"] | { kind: Channel["kind"]; of: string[] })[];
};
export type Fitted = { plan: Plan & { radians: number; finest: number }; bytes: Bytes };

/** How close a camera can come to a box: from the squares of the ground that it can be over, as high as it can be. */
function standing(plan: Plan, data: ArrayBufferLike) {
  const { square, from: [x0, z0], size: [wide], table, ground } = plan.sight, rows = view<Uint32Array>(data, table), floor = view<Float32Array>(data, ground), places: number[] = [], [low, high] = plan.within.eyes;
  rows.forEach((row, i) => { if (row) places.push(x0 + ((i % wide) + 0.5) * square, floor[row - 1] + (low + high) / 2, z0 + (Math.floor(i / wide) + 0.5) * square); });
  const e = plan.world, half = [square / 2, (high - low) / 2, square / 2];
  return (box: ArrayLike<number>) => {
    // The box in the world: its middle, and how far it reaches.
    const m = [0, 1, 2].map((a) => (box[a] + box[a + 3]) / 2), h = [0, 1, 2].map((a) => (box[a + 3] - box[a]) / 2);
    const at = [0, 1, 2].map((r) => e[r] * m[0] + e[4 + r] * m[1] + e[8 + r] * m[2] + e[12 + r]), far = [0, 1, 2].map((r) => Math.abs(e[r]) * h[0] + Math.abs(e[4 + r]) * h[1] + Math.abs(e[8 + r]) * h[2] + half[r]);
    let least = Infinity;
    for (let i = 0; i < places.length; i += 3) {
      const x = Math.max(0, Math.abs(places[i] - at[0]) - far[0]), y = Math.max(0, Math.abs(places[i + 1] - at[1]) - far[1]), z = Math.max(0, Math.abs(places[i + 2] - at[2]) - far[2]), d = x * x + y * y + z * z;
      if (d < least) least = d;
    }
    // No camera has a wall or the ground right before its lens.
    return Math.max(low, Math.sqrt(least));
  };
}

export function fit(plan: Plan, data: ArrayBufferLike, room: Room): Fitted {
  const near = standing(plan, data), surfaces = plan.surfaces.map((s) => ({
    s, runs: view<Uint32Array>(data, s.runs), groups: view<Float32Array>(data, s.groups), index: view<Uint32Array>(data, s.index), good: new Uint8Array(),
    // Worked out once: the distance does not depend on the size of a pixel.
    away: new Float32Array(), links: linksOf(view<Uint32Array>(data, s.runs), s.groups.count / GROUP),
  }));
  for (const one of surfaces) one.away = Float32Array.from({ length: one.groups.length / GROUP }, (_, g) => near(one.groups.subarray(GROUP * g, GROUP * g + 6)));
  const mark = surfaces.map(({ s }) => new Uint8Array(s.vertices));
  const weigh = (finest: number) => surfaces.reduce((sum, one, i) => {
    let vertices = 0, indices = 0;
    const seen = mark[i].fill(0), good = (one.good = always(one.groups, one.links, room.radians, finest, (g) => one.away[g]));
    for (let r = 0; r < one.runs.length / RUN; r++) if (!good[one.runs[RUN * r + 3]]) {
      const first = one.runs[RUN * r], end = first + one.runs[RUN * r + 1];
      indices += end - first;
      for (let k = first; k < end; k++) { const v = one.index[k]; if (!seen[v]) { seen[v] = 1; vertices++; } }
    }
    return { vertices: sum.vertices + vertices * room.vertex, indices: sum.indices + indices * room.index };
  }, { vertices: 0, indices: 0 });
  // Where it is not enough, the smallest errors go everywhere: a triangle spent on one of them is worth the least.
  const { geometry } = room, fits = (finest: number) => { const { vertices, indices } = weigh(finest); return typeof geometry === "number" ? vertices + indices <= geometry : vertices <= geometry.vertices && indices <= geometry.indices; };
  let finest = 0;
  if (!fits(finest)) {
    let low = 0.001, high = 0.001;
    while (!fits(high)) { low = high; high *= 1.5; if (high > 100) throw new Error(`fit: ${JSON.stringify(geometry)} bytes are not enough for the coarsest level`); }
    for (let i = 0; i < 6; i++) { const middle = Math.sqrt(low * high); if (fits(middle)) high = middle; else low = middle; }
    fits((finest = high));
  }

  const bytes = new Bytes(), records: SurfaceRecord[] = [], from: number[] = [];
  const all = plan.channels.map((c, i) => ({ ...c, i })), C = all.length;
  // In the order that the device asks for them.
  const picked = room.light.flatMap((l) => (typeof l === "string" ? all.filter((c) => c.kind === l) : l.of.flatMap((name) => all.filter((c) => c.kind === l.kind && plan.groups[c.of] === name)))).map((c) => c.i);
  let total = 0;
  for (const [i, { s, runs, groups, index, good }] of surfaces.entries()) {
    const position = view<Float32Array>(data, s.position), normal = view<Int16Array>(data, s.normal), color = view<Uint16Array>(data, s.color), uv = view<Float32Array>(data, s.uv), light = view<Uint8Array>(data, s.light), boxes = view<Float32Array>(data, s.boxes), sizes = view<Uint8Array>(data, s.clusters), sides = view<Uint8Array>(data, s.sides);
    const map = new Int32Array(s.vertices).fill(-1), used: number[] = [], out: number[] = [], runs2: number[] = [], boxes2: number[] = [], groups2: number[] = [], sizes2: number[] = [], sides2: number[] = [], names = new Map<number, number>();
    const group = (g: number) => {
      if (g === NONE || good[g]) return NONE;
      let n = names.get(g);
      if (n === undefined) { names.set(g, (n = names.size)); for (let k = 0; k < GROUP; k++) groups2.push(groups[GROUP * g + k]); }
      return n;
    };
    for (let r = 0; r < runs.length / RUN; r++) if (!good[runs[RUN * r + 3]]) {
      const [first, many, made, into, cluster, clusters] = runs.subarray(RUN * r, RUN * r + RUN), start = out.length;
      for (let k = first; k < first + many; k++) { const v = index[k]; if (map[v] < 0) { map[v] = used.length; used.push(v); } out.push(map[v]); }
      runs2.push(start, many, group(made), group(into), sizes2.length, clusters);
      for (let k = first / 3; k < (first + many) / 3; k++) sides2.push(sides[k]);
      for (let k = 0; k < 6; k++) boxes2.push(boxes[6 * r + k]);
      for (let k = cluster; k < cluster + clusters; k++) sizes2.push(sizes[k]);
      from.push(s.first + r);
    }
    const n = used.length, p = new Float32Array(3 * n), nn = new Int16Array(2 * n), c = new Uint16Array(4 * n), u = new Float32Array(2 * n), l = new Uint8Array(picked.length * n);
    used.forEach((v, k) => {
      for (let a = 0; a < 3; a++) p[3 * k + a] = position[3 * v + a];
      nn[2 * k] = normal[2 * v]; nn[2 * k + 1] = normal[2 * v + 1];
      for (let a = 0; a < 4; a++) c[4 * k + a] = color[4 * v + a];
      u[2 * k] = uv[2 * v]; u[2 * k + 1] = uv[2 * v + 1];
      for (let a = 0; a < picked.length; a++) l[picked.length * k + a] = light[C * v + picked[a]];
    });
    records.push({
      ...plan.surfaces[i], vertices: n, first: total, position: bytes.add(p), normal: bytes.add(nn), color: bytes.add(c), uv: bytes.add(u), light: bytes.add(l),
      index: bytes.add(n < 65536 ? Uint16Array.from(out) : Uint32Array.from(out)), runs: bytes.add(Uint32Array.from(runs2)), boxes: bytes.add(Float32Array.from(boxes2)), groups: bytes.add(Float32Array.from(groups2)), clusters: bytes.add(Uint8Array.from(sizes2)), sides: bytes.add(Uint8Array.from(sides2)),
    });
    total += runs2.length / RUN;
  }

  // The same rows of the table, for the runs that are left.
  const rows = view<Uint32Array>(data, plan.sight.table), codes = view<Uint8Array>(data, plan.sight.codes), squares = codes.length / plan.runs, codes2 = new Uint8Array(squares * total);
  for (let q = 0; q < squares; q++) for (let r = 0; r < total; r++) codes2[q * total + r] = codes[q * plan.runs + from[r]];
  const { air } = plan;
  const fitted = {
    ...plan, radians: room.radians, finest, channels: picked.map((c) => plan.channels[c]), surfaces: records, runs: total,
    sight: { ...plan.sight, table: bytes.add(rows.slice()), codes: bytes.add(codes2), ground: bytes.add(view<Float32Array>(data, plan.sight.ground).slice()) }, air: air && { ...air, data: bytes.add(view<Uint8Array>(data, air.data).slice()) }, bytes: 0,
  };
  fitted.bytes = bytes.size;
  return { plan: fitted, bytes };
}
