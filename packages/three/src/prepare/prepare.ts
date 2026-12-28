// Prepares a scene for every device at once: from three.js objects and what the app says of them (facts.ts) to the file
// that all of them read (file.ts). It runs where the app is built, on all processors, and knows neither app nor device.
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Object3D } from "three/webgpu";
import type { BodyWork, Shaped } from "./body.ts";
import { Bytes, FACES, type BodyRecord, type Channel, type Plan, type SurfaceRecord } from "./file.ts";
import { directions, FRONT, kinds, type AirWork, type LightWork } from "./light.ts";
import type { Reduced, ReduceWork } from "./reduce.ts";
import { GROUP, NONE, RUN, upward } from "./runs.ts";
import { collect, CORNER, eyes, faced, samples, type Scene } from "./scene.ts";
import type { SeenWork } from "./seen.ts";
import { shares, UNDER_EYES, type UnderWork } from "./under.ts";
import { LEAST_EYES, MOST_EYES, SMALLEST, STANDS, type SightWork } from "./sight.ts";
import { all, share } from "./threads.ts";
import { tree } from "./trace.ts";

export { describe } from "./facts.ts";
export type { Facts } from "./facts.ts";

/** What a difference of the light counts for where a surface is made simpler, in metres for a whole sky or sun. An edge of
 *  light on a flat wall counts too. Lamps have no such measure: for them it is the brightest place that they light. */
const WEIGHT = { sky: 0.04, sun: 0.015, "sun-sent": 0.03 }, LAMPS = 0.01;
/** The squares of the table of what can be seen, and of the light in the air, in metres. */
const SQUARE = 3, AIR = 1, BREAST = 1.1;
const TURNS = 2;

export type Prepared = { plan: Plan; bytes: Bytes };
export type Options = {
  log?: (line: string) => void;
  /** A folder that keeps the light, which takes the longest, for the next time. It is worked out again when the scene, the
   *  facts or the code that does it have changed. */
  cache?: string;
  /** How much larger the error of a level is than that of the one before. The default of 1.3 suits a device that reads what it
   *  draws: it always has a level that just fits, and a step does not show. Whoever holds the whole scene at once pays for
   *  each level, and has room for finer ones with 2.2. */
  growth?: number;
};

export async function prepare(root: Object3D, { log = () => {}, cache, growth }: Options = {}): Promise<Prepared> {
  let began = performance.now();
  const took = (what: string) => { const now = performance.now(); log(`${what} (${((now - began) / 1000).toFixed(1)} s)`); began = now; };
  const scene = collect(root), { surfaces, lamps, groups, suns } = scene;
  const sampled = samples(scene), { solid, pale, glow, group, thin } = sampled, triangles = pale.length;
  took(`${surfaces.length} surfaces, ${triangles} triangles, ${lamps.length} lamps in ${groups.length} groups, ${suns.length} places of the sun`);

  const sky = Object.values(scene.sky).map((bright) => Float32Array.from(directions, ([x, y, z]) => bright({ x, y, z })));
  const hash = createHash("sha256");
  for (const s of surfaces) hash.update(s.key).update(s.soup).update(s.glow);
  for (const a of [sampled.ids, sampled.places, pale]) hash.update(a);
  for (const s of sky) hash.update(s);
  hash.update(thin);
  const stands = eyes(scene);
  hash.update(stands).update(JSON.stringify([lamps, groups, suns, scene.within.area, scene.within.eyes, Object.keys(scene.sky)]));

  const every = Uint32Array.from({ length: triangles }, (_, i) => i), standing = every.filter((t) => !thin[t]), firm = new Float32Array(9 * standing.length);
  standing.forEach((t, i) => firm.set(solid.subarray(9 * t, 9 * t + 9), 9 * i));
  // It goes through glass, and that is lit like anything else.
  const whole = tree(firm, standing);
  // What a camera sees: all but what lies behind something that is no glass.
  const seenWork: SeenWork = { tree: whole, solid: share(solid), eyes: share(stands), looks: new SharedArrayBuffer(8 * triangles), seen: new SharedArrayBuffer(triangles), spots: new SharedArrayBuffer(8 * triangles) };
  await kept(cache, hash.copy(), ["seen.ts", "trace.ts"], [seenWork.seen, seenWork.spots], async () => {
    await all("looked", seenWork, stands.length / 3);
    await all("visible", seenWork, triangles, undefined, 2048);
  });
  // Light is kept where corners share it, and so is being seen: a stone does not lose half of a face.
  const seen = new Uint8Array(seenWork.seen), touched = new Uint8Array(sampled.places.length / 6);
  for (let t = 0; t < triangles; t++) if (seen[t]) for (let k = 0; k < 3; k++) touched[sampled.ids[3 * t + k]] |= seen[t];
  let shown = 0;
  for (let t = 0; t < triangles; t++) {
    // It is turned as what it hangs on to.
    const beside = seen[t] ? 0 : touched[sampled.ids[3 * t]] | touched[sampled.ids[3 * t + 1]] | touched[sampled.ids[3 * t + 2]];
    if (beside) seen[t] = beside & 1 || 2;
    shown += Number(seen[t] > 0);
  }
  took(`${Math.round((100 * shown) / triangles)} % of the triangles in sight from ${stands.length / 3} places`);

  // Light.
  const { ids, behind, places, ways, homes } = faced(sampled, seen, new Float32Array(seenWork.spots)), count = ways.length;
  const work: LightWork = {
    tree: whole, sky, lamps, groups: groups.length, suns: suns.map((s) => s.towards),
    at: share(places), corners: share(ids), behind: share(behind), seen: seenWork.seen, pale: share(pale), glow: share(glow), glows: share(group),
    ways: share(ways), homes: share(homes), solid: seenWork.solid, spots: seenWork.spots, side: new SharedArrayBuffer(count), hits: new SharedArrayBuffer(4 * FRONT * count), light: new SharedArrayBuffer(4 * kinds({ sky, groups: groups.length, suns: suns as never }) * count),
    sent: Array.from({ length: TURNS }, () => new SharedArrayBuffer(4 * kinds({ sky, groups: groups.length, suns: suns as never }) * count)),
    bulbs: new SharedArrayBuffer(lamps.length * count), open: new SharedArrayBuffer(4 * count),
  };
  await kept(cache, hash.copy().update(places).update(ways).update(homes).update(new Uint8Array(seenWork.spots)), ["light.ts", "trace.ts"], [work.light, ...work.sent, work.bulbs, work.open], async () => {
    await all("straight", work, count, undefined, 2048);
    for (let turn = 0; turn < TURNS; turn++) await all("onward", { work, turn }, count, undefined, 4096);
  });
  took(`light in ${count} places`);

  const { channels, light, weights } = coded(scene, work, ways), sent = colours(scene, work, seen, ways);
  log(`  what surfaces send on is ${sent.colour.join(", ")}, and of the light of the sky ${sent.sky[0]} - ${sent.sky[1]} × how much of it there is`);

  // Shape. What is seen from both sides is a surface of its own, but for the parts of a crowd: light comes to those from
  // everywhere. The largest first, so that no thread is left with one at the end.
  const corner: number[] = [];
  surfaces.reduce((at, s, i) => { corner[i] = at; return at + s.soup.length / CORNER; }, 0);
  const parts = surfaces.flatMap((s, i) => {
    const sheets = !s.crowd && seen.subarray(corner[i] / 3, (corner[i] + s.soup.length / CORNER) / 3).some((s) => s > 3);
    return [{ s, i, part: s.crowd ? undefined : ("solid" as const) }, ...(sheets ? [{ s, i, part: "sheets" as const }] : [])];
  });
  const order = parts.map((_, i) => i).sort((a, b) => parts[b].s.soup.length - parts[a].s.soup.length), soups = surfaces.map((s) => share(s.soup));
  const reduced: Reduced[] = [], reduceWork: ReduceWork = {
    growth, surfaces: order.map((p) => { const { s, i, part } = parts[p]; return { soup: soups[i], corner: corner[i], importance: s.importance, crowd: s.crowd, thin: s.thin, part }; }),
    ids: share(ids), behind: share(behind), seen: seenWork.seen, open: work.open, light: share(light), channels: channels.length, weights, tree: whole, world: [...scene.world.elements], eye: (scene.within.eyes[0] + scene.within.eyes[1]) / 2,
  };
  await all<Reduced>("reduce", reduceWork, order.length, (job, r) => {
    reduced[order[job]] = r;
    const { s, part } = parts[order[job]];
    log(`  ${s.key}${part === "sheets" ? ", its sheets" : ""}: ${r.before} triangles, ${finest(r)} seen, ${r.index.length / 3} on all levels, ${r.runs.length / RUN} runs, ${((performance.now() - began) / 1000).toFixed(0)} s`);
  });
  took("shape");

  const bytes = new Bytes(), records: SurfaceRecord[] = [];
  let runs = 0;
  for (const [p, { s, part }] of parts.entries()) {
    const r = reduced[p];
    if (!r.runs.length) continue;
    records.push({
      key: s.key, ...(part === "sheets" && { sheets: true as const }), look: s.look, ...(s.lamps !== undefined && { lamps: s.lamps }), thin: s.thin, textured: s.textured, meshes: [...new Set(s.meshes)], before: r.before, triangles: finest(r), vertices: r.position.length / 3,
      position: bytes.add(r.position), normal: bytes.add(r.normal), color: bytes.add(r.color), uv: bytes.add(r.uv), light: bytes.add(r.light), index: bytes.add(r.index),
      runs: bytes.add(r.runs), boxes: bytes.add(r.boxes), groups: bytes.add(r.groups), clusters: bytes.add(r.clusters), sides: bytes.add(r.sides), first: runs,
    });
    runs += r.runs.length / RUN;
  }

  const sight = await seenFrom(scene, parts.flatMap(({ s }, p) => (reduced[p].runs.length ? [{ ...reduced[p], thin: s.thin }] : [])), runs, bytes);
  took(`what can be seen from ${sight.squares} squares: ${sight.views} of ${runs} runs from one on average, shadows of ${sight.shades}`);
  for (const r of records) r.under = bytes.add(sight.under.slice(r.first, r.first + r.runs.count / RUN));
  const over = await breath(scene, work, channels, bytes);
  took("light in the air");
  const ground = groundOf(scene);
  if (ground) hash.update(ground.data);
  const moving = await bodies(scene, bytes, log);
  if (moving.length) took(`${moving.length} bodies`);

  const { area, eyes: heights } = scene.within;
  const plan: Plan = {
    version: 1, source: hash.digest("hex"), bytes: bytes.size, world: [...scene.world.elements], sky: Object.keys(scene.sky), groups, suns, lamps: lamps.map((l) => [...l]), channels, sent, surfaces: records, runs,
    within: { area: [...area], eyes: [...heights] }, sight: sight.plan, air: over, ...(ground && { ground: { ...ground, data: bytes.add(ground.data) } }), ...(moving.length && { bodies: moving }),
  };
  return { plan, bytes };
}

/** Fills some memory, or reads what it was filled with the last time. */
async function kept(folder: string | undefined, key: ReturnType<typeof createHash>, code: string[], memory: SharedArrayBuffer[], fill: () => Promise<void>) {
  if (!folder) return fill();
  for (const file of code) key.update(readFileSync(new URL(file, import.meta.url)));
  const name = join(folder, key.digest("hex").slice(0, 24)), parts = memory.map((m) => new Uint8Array(m)), BLOCK = 1 << 28;
  if (existsSync(name)) {
    const file = openSync(name, "r");
    for (const part of parts) for (let at = 0; at < part.length; ) at += readSync(file, part, at, Math.min(part.length - at, BLOCK), null);
    return closeSync(file);
  }
  await fill();
  mkdirSync(folder, { recursive: true });
  const file = openSync(name + ".new", "w");
  for (const part of parts) for (let at = 0; at < part.length; ) at += writeSync(file, part, at, Math.min(part.length - at, BLOCK));
  closeSync(file);
  renameSync(name + ".new", name);
}

const finest = ({ runs }: Reduced) => { let n = 0; for (let o = 0; o < runs.length; o += RUN) if (runs[o + 2] === NONE) n += runs[o + 1] / 3; return n; };

/** Writes `name`.json and `name`.bin. */
export function save({ plan, bytes }: Prepared, name: string) {
  const file = openSync(name + ".bin", "w");
  for (const part of bytes.parts) for (let at = 0; at < part.length; ) at += writeSync(file, part, at, Math.min(part.length - at, 1 << 28));
  closeSync(file);
  writeFileSync(name + ".json", JSON.stringify(plan));
}

/** All light as bytes: more steps where it is dark. The most that a byte stands for is what all but a few places get. */
function coded(scene: Scene, work: LightWork, used: Uint8Array) {
  const { sky, groups, suns } = work, L = sky.length, G = groups, S = suns.length, N = scene.lamps.length, K = L + G + S, count = used.length;
  const straight = new Float32Array(work.light), sent = work.sent.map((b) => new Float32Array(b)), bulbs = new Uint8Array(work.bulbs);
  const list = (n: number, kind: Channel["kind"]) => Array.from({ length: n }, (_, of): Channel => ({ kind, of, full: 1 }));
  const channels = [...list(L, "sky"), ...list(G, "lamps"), ...list(S, "sun"), ...list(S, "sun-sent"), ...list(G, "lamps-sent"), ...list(N, "lamp")];
  const later = (s: number, k: number) => { let sum = 0; for (const b of sent) sum += b[s * K + k]; return sum; };
  const value = (s: number, c: number) => {
    const { kind, of } = channels[c];
    if (kind === "sky") return straight[s * K + of] + later(s, of);
    if (kind === "lamps") return straight[s * K + L + of] + later(s, L + of);
    if (kind === "sun") return straight[s * K + L + G + of];
    if (kind === "sun-sent") return later(s, L + G + of);
    if (kind === "lamps-sent") return later(s, L + of);
    return bulbs[s * N + of] / 255;
  };
  channels.forEach((channel, c) => {
    if (channel.kind === "sun" || channel.kind === "lamp") return;
    const some: number[] = [], lamps = channel.kind === "lamps" || channel.kind === "lamps-sent";
    for (let s = 0; s < count; s += 7) { const got = used[s] ? value(s, c) : 0; if (got > (lamps ? 1e-3 : 0)) some.push(got); }
    some.sort((a, b) => a - b);
    // Of the places that it lights at all. Two digits: files of two builds stay comparable.
    channel.full = Number(Math.max(channel.kind === "sky" ? 1 : 0.05, (some[Math.floor(some.length * 0.998)] ?? 0) * 1.1).toPrecision(2));
  });
  // The sun is one light: what it sends on has one measure at all its places.
  const one = Math.max(0, ...channels.filter((c) => c.kind === "sun-sent").map((c) => c.full));
  for (const c of channels) if (c.kind === "sun-sent") c.full = one;
  const light = new Uint8Array(channels.length * count);
  for (let s = 0; s < count; s++) for (let c = 0; c < channels.length; c++) light[s * channels.length + c] = Math.round(255 * Math.sqrt(Math.min(1, Math.max(0, value(s, c) / channels[c].full))));
  // What single lamps show is in the light of their group already.
  const weights = channels.flatMap(({ kind, full }) => (kind === "lamps" ? [LAMPS] : kind in WEIGHT ? [WEIGHT[kind as keyof typeof WEIGHT] * Math.sqrt(full)] : []));
  return { channels, light, weights };
}

/** What the surfaces do to the colour of the light that they send on, all together. */
function colours({ surfaces }: Scene, work: LightWork, seen: Uint8Array, used: Uint8Array): NonNullable<Plan["sent"]> {
  const K = kinds(work), L = work.sky.length, straight = new Float32Array(work.light), solid = new Float32Array(work.solid), corners = new Uint32Array(work.corners), sum = [0, 0, 0];
  let t = 0;
  for (const { soup, look, thin, mapped } of surfaces) for (let o = 0; o < soup.length; o += 3 * CORNER, t++) {
    if (!seen[t] || thin) continue;
    const p = 9 * t, u = [0, 1, 2].map((a) => solid[p + 3 + a] - solid[p + a]), v = [0, 1, 2].map((a) => solid[p + 6 + a] - solid[p + a]);
    let light = 0;
    for (let k = 0; k < 3; k++) for (let c = 0, s = corners[3 * t + k] * K; c < K; c++) light += straight[s + c];
    light *= Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
    for (let k = 0; k < 3; k++) for (let a = 0; a < 3; a++) sum[a] += light * soup[o + CORNER * k + 6 + a] * look.color[a] * mapped;
  }
  const bright = 0.2126 * sum[0] + 0.7152 * sum[1] + 0.0722 * sum[2] || 1, short = (x: number) => Number(x.toPrecision(3));
  // A line through the share of what is sent on, over all that a place gets of the sky.
  const later = work.sent.map((b) => new Float32Array(b));
  let n = 0, x = 0, y = 0, xx = 0, xy = 0;
  for (let s = 0; s < used.length; s += 7) if (used[s]) {
    let all = 0, on = 0;
    for (let l = 0; l < L; l++) { all += straight[s * K + l]; for (const b of later) on += b[s * K + l]; }
    all += on;
    if (all > 1e-3) { n++; x += all; y += on / all; xx += all * all; xy += on; }
  }
  const slope = n * xx - x * x > 1e-9 ? (n * xy - x * y) / (n * xx - x * x) : 0;
  return { colour: sum.map((c) => short(c / bright || 1)) as [number, number, number], sky: [short(n ? (y - slope * x) / n : 0), short(-slope)] };
}

/** The table of what can be seen from each square of the ground. */
async function seenFrom({ within: { area: [x0, z0, x1, z1], floor, eyes: [low, high] }, world, suns }: Scene, parts: (Reduced & { thin: boolean })[], runs: number, bytes: Bytes) {
  let corners = 0, groupsBefore = 0, run = 0;
  for (const p of parts) corners += 3 * finest(p);
  const solid = new Float32Array(3 * corners), owner = new Uint32Array(corners / 3), thin = new Uint8Array(runs), from = new Int32Array(runs).fill(-1), into = new Int32Array(runs).fill(-1), e = world.elements;
  let at = 0;
  for (const { runs: r, position: p, index, groups, thin: clear } of parts) {
    for (let o = 0; o < r.length; o += RUN, run++) {
      thin[run] = Number(clear);
      if (r[o + 2] !== NONE) from[run] = groupsBefore + r[o + 2];
      if (r[o + 3] !== NONE) into[run] = groupsBefore + r[o + 3];
      if (r[o + 2] !== NONE) continue;
      for (let i = r[o]; i < r[o] + r[o + 1]; i++, at++) {
        const v = 3 * index[i], x = p[v], y = p[v + 1], z = p[v + 2];
        for (let a = 0; a < 3; a++) solid[3 * at + a] = e[a] * x + e[4 + a] * y + e[8 + a] * z + e[12 + a];
        if (at % 3 === 0) owner[at / 3] = run;
      }
    }
    groupsBefore += groups.length / GROUP;
  }
  const order = upward(groupsBefore, from, into);
  const wide = Math.ceil((x1 - x0) / SQUARE), deep = Math.ceil((z1 - z0) / SQUARE), table = new Uint32Array(wide * deep), jobs: Float32Array[] = [], ground: number[] = [];
  let state = 7;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  for (let j = 0; j < deep; j++) for (let i = 0; i < wide; i++) {
    const found: number[] = [];
    let lowest = Infinity;
    for (let n = 0; n < 200 && found.length < 3 * MOST_EYES; n++) {
      const x = x0 + (i + random()) * SQUARE, z = z0 + (j + random()) * SQUARE, y = floor(x, z);
      if (y === undefined) continue;
      lowest = Math.min(lowest, y);
      found.push(x, y + low + (high - low) * random(), z);
    }
    if (found.length < 3 * LEAST_EYES) continue;
    table[i + j * wide] = jobs.length + 1;
    jobs.push(Float32Array.from(found));
    ground.push(lowest);
  }
  const codes = new Uint8Array(jobs.length * runs), work: SightWork = { tree: tree(solid, owner), suns: suns.map((s) => s.towards), thin, from, into, order, jobs };
  await all<Uint8Array>("look", work, jobs.length, (job, row) => codes.set(row, job * runs));
  // Eyes from squares all over the ground.
  const many = Math.min(jobs.length, UNDER_EYES), eyes = new Float32Array(3 * many), counts = new Float64Array(2 * runs);
  for (let k = 0; k < many; k++) eyes.set(jobs[Math.floor((k * jobs.length) / many)].subarray(0, 3), 3 * k);
  await all<Uint32Array>("under", { tree: work.tree, runs, eyes } satisfies UnderWork, many, (_, got) => got.forEach((n, i) => { counts[i] += n; }));
  let views = 0, shades = 0;
  for (const c of codes) { if (c & 15) views++; if (c >> 4) shades++; }
  return {
    under: shares(counts, from, into, order), squares: jobs.length, views: Math.round(views / jobs.length), shades: Math.round(shades / jobs.length),
    plan: { square: SQUARE, from: [x0, z0] as [number, number], size: [wide, deep] as [number, number], smallest: SMALLEST, table: bytes.add(table), codes: bytes.add(codes), ground: bytes.add(Float32Array.from(ground)), eyes: bytes.add(stands(jobs)) },
  };
}

/** How high the ground is, and where somebody can stand, at each place that the app has asked for. */
function groundOf({ within: { area, floor, ground } }: Scene) {
  if (!ground) return;
  const { step, height = floor, area: [x0, z0, x1, z1] = area } = ground, wide = Math.round((x1 - x0) / step) + 1, deep = Math.round((z1 - z0) / step) + 1, high = new Float64Array(wide * deep), data = new Uint16Array(wide * deep);
  let low = Infinity, top = -Infinity;
  for (let i = 0; i < high.length; i++) {
    const x = x0 + (i % wide) * step, z = z0 + Math.floor(i / wide) * step, stands = floor(x, z), h = height(x, z) ?? stands;
    high[i] = h ?? NaN;
    data[i] = Number(stands !== undefined);
    if (h !== undefined) { low = Math.min(low, h); top = Math.max(top, h); }
  }
  // Fifteen bits, and no finer than a tenth of a millimetre.
  const unit = Math.max(1e-4, (top - low) / 32766);
  for (let i = 0; i < high.length; i++) data[i] = Number.isNaN(high[i]) ? 0 : data[i] + 2 * (1 + Math.round((high[i] - low) / unit));
  return { step, from: [x0, z0] as [number, number], size: [wide, deep] as [number, number], low, unit, data };
}

/** The first eyes of each square, over again where there are fewer. */
const stands = (jobs: Float32Array[]) => Float32Array.from(jobs.flatMap((eyes) => Array.from({ length: 3 * STANDS }, (_, i) => eyes[i % eyes.length])));

/** The light over the ground, for whoever comes there. */
async function breath({ within: { area: [x0, z0, x1, z1], floor }, lamps }: Scene, work: LightWork, channels: Channel[], bytes: Bytes): Promise<Plan["air"]> {
  const wide = Math.ceil((x1 - x0) / AIR), deep = Math.ceil((z1 - z0) / AIR), places = new Float32Array(3 * wide * deep);
  for (let j = 0; j < deep; j++) for (let i = 0; i < wide; i++) {
    const x = x0 + (i + 0.5) * AIR, z = z0 + (j + 0.5) * AIR;
    places.set([x, (floor(x, z) ?? NaN) + BREAST, z], 3 * (i + j * wide));
  }
  const L = work.sky.length, G = work.groups, S = work.suns.length, K = L + G + S;
  // As the surfaces have it, but without what comes straight from a lamp or the sun: that has a direction.
  const kept = [...channels.filter((c) => c.kind === "sky"), ...channels.filter((c) => c.kind === "lamps-sent"), ...channels.filter((c) => c.kind === "sun-sent")];
  const size = FACES * K + lamps.length + S, data = new Uint8Array(size * wide * deep), { at: _, ways: ______, homes: _______, side: __, hits: ___, open: ____, bulbs: _____, ...rest } = work;
  await all<Float32Array>("air", { ...rest, places: share(places) } satisfies AirWork, wide * deep, (job, got) => {
    for (let k = 0; k < FACES * K; k++) data[job * size + k] = Math.round(255 * Math.sqrt(Math.min(1, got[k] / kept[k % K].full)));
    for (let k = FACES * K; k < size; k++) data[job * size + k] = Math.round(255 * got[k]);
  }, 256);
  return { square: AIR, from: [x0, z0], size: [wide, deep], height: BREAST, channels: kept, suns: S, data: bytes.add(data) };
}

/** What moves about in it. */
async function bodies({ bodies }: Scene, bytes: Bytes, log: (line: string) => void): Promise<BodyRecord[]> {
  const work: BodyWork = { bodies: bodies.map(({ surfaces, soups }) => ({ surfaces: surfaces.map(({ importance, thin, both, look }) => ({ importance, thin, both, pictured: look.map !== undefined })), soups: soups.map((pose) => pose.map(share)) })) }, out: BodyRecord[] = [];
  await all<Shaped>("body", work, bodies.length, (job, { box, levels, parts, shade }) => {
    const { name, seconds, soups, surfaces, clips, joints } = bodies[job];
    out[job] = {
      name, box, poses: soups.length, seconds, ...(clips && { clips }), ...(joints && { joints: { names: joints.names, data: bytes.add(joints.places) } }), levels,
      parts: parts.flatMap(({ position, normal, color, uv, open, index, ranges, pictured }, i) => {
        const { key, look, lamps, thin, textured } = surfaces[i];
        return !index.length ? [] : { key, look, ...(lamps !== undefined && { lamps }), thin, textured, pictured, vertices: open.length, position: bytes.add(position), normal: bytes.add(normal), color: bytes.add(color), uv: bytes.add(uv), open: bytes.add(open), index: bytes.add(index), ranges };
      }),
      shade: { ...shade, data: bytes.add(shade.data) },
    };
    log(`  ${name}: ${levels.map((error, l) => `${parts.reduce((s, p) => s + p.ranges[2 * l + 1] / 3, 0)} triangles${error ? ` at ${(1000 * error).toFixed(0)} mm` : ""}`).join(", ")}${soups.length > 1 ? `, in ${soups.length} poses` : ""}`);
  });
  return out;
}
