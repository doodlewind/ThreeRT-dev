// Cuts a prepared scene down to what one device has room for. The rule is the same for all of them: a device says how
// many bytes of geometry it holds, what a vertex and an index take there, and how small an error its picture can show.
// The finest levels go first, where no camera gets close enough to miss them. Then those go that a picture loses the
// least by for the vertices they take, until it fits. What is left is a prepared scene of the same form.
import { Bytes, view, type BodyRecord, type Channel, type Plan, type SurfaceRecord } from "./file.ts";
import { GROUP, linksOf, NONE, RUN, upward } from "./runs.ts";
import { SMALLEST } from "./sight.ts";

export type Room = {
  /** Bytes for vertices and indices together, or each where they do not share a memory, and what one takes on this device. */
  geometry: number | { vertices: number; indices: number }; vertex: number; index: number;
  /** The least error in radians that a picture there can show: a pixel. */
  radians: number;
  /** The most triangles that a picture there has for one thing that moves, right before the camera. No limit if not said. */
  body?: number;
  /** `false` for an app that draws what moves by itself: then there is nothing of that, nor the ground that a script asks about. */
  bodies?: false;
  /** The channels of the light that its materials read, in this order. Of lamps, those of all groups or only of some, by name. */
  light: (Channel["kind"] | { kind: Channel["kind"]; of: string[] })[];
};
/** `loss`: what is given up for want of room. How often the error that is seen would have to be halved, on average over
 *  the pictures: 0 where there is room for all that this device can show. */
export type Fitted = { plan: Plan & { radians: number; loss: number }; bytes: Bytes };

/** The squares of the ground that a camera can be over, and how far it is at least from a box there. */
function standing(plan: Plan, data: ArrayBufferLike) {
  const { square, from: [x0, z0], size: [wide], table, ground } = plan.sight, rows = view<Uint32Array>(data, table), floor = view<Float32Array>(data, ground), places: number[] = [], [low, high] = plan.within.eyes;
  rows.forEach((row, i) => { if (row) places.push(x0 + ((i % wide) + 0.5) * square, floor[row - 1] + (low + high) / 2, z0 + (Math.floor(i / wide) + 0.5) * square, row - 1); });
  const e = plan.world, half = [square / 2, (high - low) / 2, square / 2], away = new Float32Array(places.length / 4);
  return { row: (i: number) => places[4 * i + 3], from: (box: ArrayLike<number>) => {
    // The box in the world: its middle, and how far it reaches.
    const m = [0, 1, 2].map((a) => (box[a] + box[a + 3]) / 2), h = [0, 1, 2].map((a) => (box[a + 3] - box[a]) / 2);
    const at = [0, 1, 2].map((r) => e[r] * m[0] + e[4 + r] * m[1] + e[8 + r] * m[2] + e[12 + r]), far = [0, 1, 2].map((r) => Math.abs(e[r]) * h[0] + Math.abs(e[4 + r]) * h[1] + Math.abs(e[8 + r]) * h[2] + half[r]);
    for (let i = 0; i < away.length; i++) {
      const x = Math.max(0, Math.abs(places[4 * i] - at[0]) - far[0]), y = Math.max(0, Math.abs(places[4 * i + 1] - at[1]) - far[1]), z = Math.max(0, Math.abs(places[4 * i + 2] - at[2]) - far[2]);
      // No camera has a wall or the ground right before its lens.
      away[i] = Math.max(low, Math.hypot(x, y, z));
    }
    return away;
  } };
}

/** What a picture loses if a group is never drawn any finer, on average over the places a camera can be at: how much of
 *  the picture is of what the group made, times how often its error would have to be halved there before nobody saw it. */
function losses(plan: Plan, data: ArrayBufferLike, radians: number) {
  const stand = standing(plan, data), codes = view<Uint8Array>(data, plan.sight.codes), size = Float32Array.from({ length: 16 }, (_, c) => (c ? (SMALLEST * 2 ** ((c - 1) / 2)) ** 2 : 0));
  return (s: SurfaceRecord) => {
    const runs = view<Uint32Array>(data, s.runs), groups = view<Float32Array>(data, s.groups), made: number[][] = Array.from({ length: groups.length / GROUP }, () => []);
    for (let r = 0; r < runs.length / RUN; r++) if (runs[RUN * r + 2] !== NONE) made[runs[RUN * r + 2]].push(s.first + r);
    return Float64Array.from(made, (of, g) => {
      const away = stand.from(groups.subarray(GROUP * g, GROUP * g + 6)), error = groups[GROUP * g + 6] / radians;
      let sum = 0;
      for (let i = 0; i < away.length; i++) {
        if (error <= away[i]) continue;
        // Rays may have missed the little there is of it.
        let seen = 1e-9;
        for (const r of of) seen += size[codes[stand.row(i) * plan.runs + r] & 15];
        sum += seen * Math.log2(error / away[i]);
      }
      return sum / away.length / (4 * Math.PI);
    });
  };
}

/** No camera gets closer to a body than this, in metres. */
const CLOSE = 1;
/** Bytes that a vertex of a body takes for each of its poses, besides what is the same in all of them: its place and where it faces. */
const POSED = 12;
/** A body without the levels that are finer than this device can show from there, or have more triangles than it has time for.
 *  They are the first, and so are their vertices. */
function near({ parts, levels, shade, joints, ...body }: BodyRecord, data: ArrayBufferLike, { radians, body: most = Infinity }: Room) {
  const fits = levels.findIndex((_, l) => parts.reduce((s, { ranges }) => s + ranges[2 * l + 1], 0) <= 3 * most);
  const from = Math.max(0, levels.findLastIndex((error) => error <= radians * CLOSE), fits < 0 ? levels.length - 1 : fits), size = { vertices: 0, posed: 0, indices: 0 };
  const cut = parts.map(({ vertices, position, normal, color, uv, open, index, ranges, pictured, ...part }) => {
    const all = view<Uint32Array>(data, index).subarray(ranges[2 * from]), used = new Map<number, number>(), out = Array.from(all, (v) => { let n = used.get(v); if (n === undefined) used.set(v, (n = used.size)); return n; });
    size.vertices += used.size;
    if (body.poses > 1) size.posed += used.size * body.poses;
    size.indices += out.length;
    const some = <A extends Float32Array | Int16Array | Uint16Array | Uint8Array>(ref: Parameters<typeof view>[1], wide: number, poses = 1) => {
      const given = view<A>(data, ref), got = new (given.constructor as new (n: number) => A)(wide * used.size * poses);
      for (let p = 0, to = 0; p < poses; p++) for (const v of used.keys()) for (let a = 0; a < wide; a++) got[to++] = given[wide * (p * vertices + v) + a];
      return got;
    };
    return { ...part, pictured: Math.max(0, pictured - from), vertices: used.size, arrays: { position: some<Float32Array>(position, 3, body.poses), normal: some<Int16Array>(normal, 2, body.poses), color: some<Uint16Array>(color, 4), uv: some<Float32Array>(uv, 2), open: some<Uint8Array>(open, 1), index: Uint32Array.from(out) }, ranges: ranges.slice(2 * from).map((n, i) => (i % 2 ? n : n - ranges[2 * from])) };
  });
  return { size, add: (bytes: Bytes): BodyRecord => ({
    ...body, ...(joints && { joints: { ...joints, data: bytes.add(view<Float32Array>(data, joints.data).slice()) } }), levels: levels.slice(from).map((error, l) => (l ? error : 0)),
    parts: cut.map(({ arrays, ...part }) => ({ ...part, ...(Object.fromEntries(Object.entries(arrays).map(([k, a]) => [k, bytes.add(a)])) as { [K in keyof typeof arrays]: ReturnType<Bytes["add"]> }) })),
    shade: { ...shade, data: bytes.add(view<Uint8Array>(data, shade.data).slice()) },
  }) };
}
/** What bodies leave of the room. */
function left({ geometry, vertex, index }: Room, bodies: { size: { vertices: number; posed: number; indices: number } }[]): Room["geometry"] {
  const vertices = bodies.reduce((s, b) => s + vertex * b.size.vertices + POSED * b.size.posed, 0), indices = index * bodies.reduce((s, b) => s + b.size.indices, 0);
  return typeof geometry === "number" ? geometry - vertices - indices : { vertices: geometry.vertices - vertices, indices: geometry.indices - indices };
}

export function fit(plan: Plan, data: ArrayBufferLike, room: Room): Fitted {
  // It may come from a file that nobody checked.
  if (!(room.radians > 0 && room.vertex > 0 && room.index > 0 && room.light?.length)) throw new Error("fit: a room says its geometry, vertex, index, radians and light");
  const bodies = room.bodies === false ? undefined : plan.bodies?.map((b) => near(b, data, room)), geometry = left(room, bodies ?? []);
  const lost = losses(plan, data, room.radians), mark = plan.surfaces.map((s) => new Uint8Array(s.vertices)), surfaces = plan.surfaces.map((s, i) => {
    const runs = view<Uint32Array>(data, s.runs), index = view<Uint32Array>(data, s.index), links = linksOf(runs, s.groups.count / GROUP), loss = lost(s), into: number[][] = Array.from(loss, () => []), made: number[][] = Array.from(loss, () => []), seen = mark[i];
    for (let r = 0; r < runs.length; r += RUN) { if (runs[r + 2] !== NONE) made[runs[r + 2]].push(r); if (runs[r + 3] !== NONE) into[runs[r + 3]].push(r); }
    // For each vertex that is saved where only the coarser triangles stay.
    const worth = loss.map((all, g) => {
      let saved = 0;
      const each = (list: number[], f: (v: number) => void) => { for (const r of list) for (let k = runs[r]; k < runs[r] + runs[r + 1]; k++) f(index[k]); };
      each(made[g], (v) => { seen[v] = 1; });
      each(into[g], (v) => { if (!seen[v]) { seen[v] = 1; saved++; } });
      each(made[g], (v) => { seen[v] = 0; });
      each(into[g], (v) => { seen[v] = 0; });
      return all / Math.max(1, saved);
    });
    // A group goes after all that it stands on.
    for (let k = 0; k < links.length; k += 2) worth[links[k + 1]] = Math.max(worth[links[k + 1]], worth[links[k]]);
    const [from, to] = [2, 3].map((k) => Array.from({ length: runs.length / RUN }, (_, r) => runs[RUN * r + k]));
    return { runs, index, loss, worth, order: upward(loss.length, from, to), good: new Uint8Array(loss.length) };
  });
  // The groups in the order in which they go. With many levels all that stand on one another can be worth the same: there
  // they go one by one too, from below, so that no more of them go than have to.
  const queue = surfaces.flatMap(({ worth, order, good }) => Array.from(order, (g, rank) => ({ good, g, worth: worth[g], rank }))).sort((a, b) => a.worth - b.worth || a.rank - b.rank);
  /** Whether it fits without the first so many. */
  const fits = (gone: number) => {
    queue.forEach(({ good, g }, k) => { good[g] = Number(k < gone); });
    let vertices = 0, indices = 0;
    surfaces.forEach(({ runs, index, good }, i) => {
      const seen = mark[i].fill(0);
      for (let r = 0; r < runs.length; r += RUN) if (!good[runs[r + 3]]) {
        indices += runs[r + 1];
        for (let k = runs[r]; k < runs[r] + runs[r + 1]; k++) if (!seen[index[k]]) { seen[index[k]] = 1; vertices++; }
      }
    });
    vertices *= room.vertex; indices *= room.index;
    return typeof geometry === "number" ? vertices + indices <= geometry : vertices <= geometry.vertices && indices <= geometry.indices;
  };
  // What nobody would miss goes in any case.
  let low = queue.findIndex(({ worth }) => worth > 0), high = queue.length;
  if (low < 0) low = high;
  if (!fits(low)) {
    if (!fits(high)) throw new Error(`fit: ${JSON.stringify(geometry)} bytes are not enough for the coarsest level`);
    while (low < high) { const middle = (low + high) >> 1; if (fits(middle)) high = middle; else low = middle + 1; }
    fits(high);
  }
  // Of groups that are gone one above the other, the last is what is drawn.
  let loss = 0;
  for (const { runs, good, loss: each } of surfaces) {
    const last = Uint8Array.from(good);
    for (let r = 0; r < runs.length; r += RUN) if (runs[r + 2] !== NONE && good[runs[r + 3]]) last[runs[r + 2]] = 0;
    last.forEach((is, g) => { if (is) loss += each[g]; });
  }

  const bytes = new Bytes(), records: SurfaceRecord[] = [], from: number[] = [];
  const all = plan.channels.map((c, i) => ({ ...c, i })), C = all.length;
  // In the order that the device asks for them.
  const picked = room.light.flatMap((l) => (typeof l === "string" ? all.filter((c) => c.kind === l) : l.of.flatMap((name) => all.filter((c) => c.kind === l.kind && plan.groups[c.of] === name)))).map((c) => c.i);
  for (const c of picked) if (all[c].kind === "lamps-sent" && picked.some((o) => all[o].kind === "lamps" && all[o].of === all[c].of)) throw new Error(`fit: \`lamps\` of ${plan.groups[all[c].of]} have their \`lamps-sent\` in them already`);
  let total = 0;
  for (const [i, { runs, index, good }] of surfaces.entries()) {
    const s = plan.surfaces[i], groups = view<Float32Array>(data, s.groups), position = view<Float32Array>(data, s.position), normal = view<Int16Array>(data, s.normal), color = view<Uint16Array>(data, s.color), uv = view<Float32Array>(data, s.uv), light = view<Uint8Array>(data, s.light), boxes = view<Float32Array>(data, s.boxes), sizes = view<Uint8Array>(data, s.clusters), sides = view<Uint8Array>(data, s.sides), under = s.under && view<Uint8Array>(data, s.under);
    const map = new Int32Array(s.vertices).fill(-1), used: number[] = [], out: number[] = [], runs2: number[] = [], boxes2: number[] = [], groups2: number[] = [], sizes2: number[] = [], sides2: number[] = [], under2: number[] = [], names = new Map<number, number>();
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
      if (under) under2.push(under[r]);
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
      index: bytes.add(n < 65536 ? Uint16Array.from(out) : Uint32Array.from(out)), runs: bytes.add(Uint32Array.from(runs2)), boxes: bytes.add(Float32Array.from(boxes2)), groups: bytes.add(Float32Array.from(groups2)), clusters: bytes.add(Uint8Array.from(sizes2)), sides: bytes.add(Uint8Array.from(sides2)), ...(under && { under: bytes.add(Uint8Array.from(under2)) }),
    });
    total += runs2.length / RUN;
  }

  // The same rows of the table, for the runs that are left.
  const rows = view<Uint32Array>(data, plan.sight.table), codes = view<Uint8Array>(data, plan.sight.codes), squares = codes.length / plan.runs, codes2 = new Uint8Array(squares * total);
  for (let q = 0; q < squares; q++) for (let r = 0; r < total; r++) codes2[q * total + r] = codes[q * plan.runs + from[r]];
  const { air, ground, bodies: _, ...rest } = plan;
  const fitted = {
    ...rest, radians: room.radians, loss, channels: picked.map((c) => plan.channels[c]), surfaces: records, runs: total,
    sight: { ...plan.sight, table: bytes.add(rows.slice()), codes: bytes.add(codes2), ground: bytes.add(view<Float32Array>(data, plan.sight.ground).slice()), ...(plan.sight.eyes && { eyes: bytes.add(view<Float32Array>(data, plan.sight.eyes).slice()) }) }, air: air && { ...air, data: bytes.add(view<Uint8Array>(data, air.data).slice()) }, ...(ground && room.bodies !== false && { ground: { ...ground, data: bytes.add(view<Uint16Array>(data, ground.data).slice()) } }), ...(bodies && { bodies: bodies.map((b) => b.add(bytes)) }), bytes: 0,
  };
  fitted.bytes = bytes.size;
  return { plan: fitted, bytes };
}
