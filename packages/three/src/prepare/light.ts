// Light that is worked out once: how much of the sky each place sees, how much of each lamp, whether the sun reaches it at
// some places of its path, and what the surfaces around send on of all that. Light adds up, so whatever can change stays a
// factor: the colour of the sky, the power of a group of lamps, where on its path the sun is. A renderer multiplies.
//
// All samples send their rays in the same directions: neighbours then differ by what stands around them, not by chance.
import { tracer, type Tracer, type Tree } from "./trace.ts";

export const DIRECTIONS = 128, FRONT = DIRECTIONS / 2;
const MISS = 0xffffffff;
/** A sample is taken from a hand's breadth before the wall. The corners of a stone lie in its joints, where it is dark,
 *  and would darken all of its face. */
const LIFT = 0.08;
/** What stands this close to a lamp is its own frame and glass. */
const FRAME = 0.36;
/** Where rays towards a lamp end: it is no point. */
const BULB = [[0.1, 0.1, 0.1], [-0.1, -0.1, 0.1], [-0.1, 0.1, -0.1], [0.1, -0.1, -0.1]] as const;

export const directions = Array.from({ length: DIRECTIONS }, (_, i) => {
  const up = 1 - (2 * i + 1) / DIRECTIONS, flat = Math.sqrt(1 - up * up), turn = i * Math.PI * (3 - Math.sqrt(5));
  return [flat * Math.cos(turn), up, flat * Math.sin(turn)] as const;
});

/** Place, candela, how far it reaches (0: no end) and the group it is switched with. As three.js's PointLight. */
export type Lamp = readonly [x: number, y: number, z: number, power: number, range: number, group: number];
export type LightWork = {
  tree: Tree;
  /** How much of each kind of sky comes from each of `directions`. */
  sky: Float32Array[];
  lamps: Lamp[]; groups: number; suns: (readonly [number, number, number])[];
  /** Place and normal of each sample, six numbers. */
  at: SharedArrayBuffer;
  /** Of each triangle: its three samples, how much light it sends back, and what it sends of its own by group. */
  corners: SharedArrayBuffer; pale: SharedArrayBuffer; glow: SharedArrayBuffer; glows: SharedArrayBuffer;
  /** Of each sample: the side that was looked at, what its rays met, the light so far and what was sent on. */
  side: SharedArrayBuffer; hits: SharedArrayBuffer; light: SharedArrayBuffer; sent: SharedArrayBuffer[];
  /** How much of each lamp it sees, over 255. */
  bulbs: SharedArrayBuffer;
  /** How open the place before it is: 0 in a joint between two stones, 1 with nothing near. */
  open: SharedArrayBuffer;
};
/** The channels of `light`: kinds of sky, groups of lamps, the sun itself at each of its places. What is sent on has the
 *  same without a change of order. */
export const kinds = ({ sky, groups, suns }: Pick<LightWork, "sky" | "groups" | "suns">) => sky.length + groups + suns.length;

/** What a lamp gives a place that it lights fully, `cos` being that to the normal: three.js's punctual light over pi. */
export function lampLight([, , , power, range]: Lamp, distance: number, cos: number) {
  const window = range > 0 ? Math.max(0, 1 - (distance / range) ** 4) ** 2 : 1;
  return (power * Math.max(0, cos)) / Math.PI / Math.max(distance * distance, 0.01) * window;
}

/** What reaches a sample straight from the sky, the sun and the lamps. */
export function straight(work: LightWork) {
  const trace = tracer(work.tree), { sky, lamps, groups, suns } = work, K = kinds(work), L = sky.length;
  const at = new Float32Array(work.at), side = new Int8Array(work.side), hits = new Uint32Array(work.hits), light = new Float32Array(work.light), open = new Float32Array(work.open), bulbs = new Uint8Array(work.bulbs);
  const found = new Uint32Array(FRONT), sees = new Float64Array(L);
  return (s: number) => {
    const x = at[6 * s], y = at[6 * s + 1], z = at[6 * s + 2], o = s * K;
    let best = -1;
    // Sheets are drawn from both sides, and not every normal points outwards. Backs all around mean that this side lies in
    // a wall.
    for (const way of [1, -1]) {
      const nx = way * at[6 * s + 3], ny = way * at[6 * s + 4], nz = way * at[6 * s + 5];
      let sum = 0, backs = 0, n = 0, reach = 0, room = 0, sky_ = 0;
      found.fill(MISS);
      sees.fill(0);
      const wall = trace(x + nx * 0.004, y + ny * 0.004, z + nz * 0.004, nx, ny, nz);
      const lift = Math.max(0.004, Math.min(LIFT, wall.part < 0 ? LIFT : wall.distance / 2)), px = x + nx * lift, py = y + ny * lift, pz = z + nz * lift;
      for (let d = 0; d < DIRECTIONS; d++) {
        const [dx, dy, dz] = directions[d], cos = nx * dx + ny * dy + nz * dz;
        if (cos <= 0 || n === FRONT) continue;
        const h = trace(px, py, pz, dx, dy, dz);
        sum += cos;
        reach += h.part < 0 ? 5 : Math.min(5, h.distance);
        if (!h.back) room += Math.min(1, h.distance / 0.5);
        if (h.part < 0) for (let l = 0; l < L; l++) { const got = cos * sky[l][d]; sees[l] += got; sky_ += got; }
        else if (h.back) backs++;
        else found[n] = h.part;
        n++;
      }
      // So does a hollow: some sheets look into the wall that they are the face of.
      const good = (1 - backs / Math.max(1, n)) * (sky_ === 0 ? Math.min(1, reach / n / 1.2) : 1);
      if (good <= best) break;
      best = good;
      side[s] = way;
      open[s] = room / Math.max(1, n);
      hits.set(found, s * FRONT);
      light.fill(0, o, o + K);
      for (let l = 0; l < L; l++) light[o + l] = sees[l] / sum;
      suns.forEach(([dx, dy, dz], k) => {
        const cos = nx * dx + ny * dy + nz * dz;
        light[o + L + groups + k] = cos > 0 && trace(px, py, pz, dx, dy, dz).part < 0 ? cos : 0;
      });
      lamps.forEach((lamp, i) => {
        const [lx, ly, lz, , range, group] = lamp;
        let seen = 0;
        bulbs[s * lamps.length + i] = 0;
        if (range && Math.hypot(lx - px, ly - py, lz - pz) > range) return;
        for (const [a, b, c] of BULB) {
          const dx = lx + a - px, dy = ly + b - py, dz = lz + c - pz, d = Math.hypot(dx, dy, dz), cos = (nx * dx + ny * dy + nz * dz) / d;
          if (cos > 0 && trace(px, py, pz, dx / d, dy / d, dz / d).distance >= d - FRAME) seen += 1 / BULB.length;
        }
        if (!seen) return;
        bulbs[s * lamps.length + i] = Math.round(255 * seen);
        const dx = lx - px, dy = ly - py, dz = lz - pz, d = Math.hypot(dx, dy, dz);
        light[o + L + group] += seen * lampLight(lamp, d, (nx * dx + ny * dy + nz * dz) / d);
      });
      if (good > 0.6) break;
    }
  };
}

/** What the surfaces around a sample send on, of the light that `turn` turns before brought them. */
export function onward(work: LightWork, turn: number) {
  const at = new Float32Array(work.at), side = new Int8Array(work.side), hits = new Uint32Array(work.hits);
  const corners = new Uint32Array(work.corners), pale = new Float32Array(work.pale), glow = new Float32Array(work.glow), glows = new Uint8Array(work.glows);
  const K = kinds(work), L = work.sky.length, from = new Float32Array(turn ? work.sent[turn - 1] : work.light), after = new Float32Array(work.sent[turn]), total = new Float32Array(K);
  return (s: number) => {
    const way = side[s], nx = way * at[6 * s + 3], ny = way * at[6 * s + 4], nz = way * at[6 * s + 5];
    let sum = 0, n = 0;
    total.fill(0);
    for (const [dx, dy, dz] of directions) {
      const cos = nx * dx + ny * dy + nz * dz;
      if (cos <= 0 || n === FRONT) continue;
      sum += cos;
      const t = hits[s * FRONT + n++];
      if (t === MISS) continue;
      if (!turn && glow[t]) total[L + glows[t]] += cos * glow[t];
      const part = (cos * pale[t]) / 3;
      for (let c = 3 * t; c < 3 * t + 3; c++) for (let k = 0, o = corners[c] * K; k < K; k++) total[k] += part * from[o + k];
    }
    for (let k = 0; k < K; k++) after[s * K + k] = total[k] / sum;
  };
}

export type AirWork = Omit<LightWork, "at" | "side" | "hits" | "open" | "bulbs"> & { places: SharedArrayBuffer };
/** The light in the air of some places, for whoever comes there: what a surface that faces the sky gets of all that comes
 *  from the sky or is sent on, then one that faces the ground, and how much of each lamp can be seen. */
export function air(work: AirWork) {
  const trace = tracer(work.tree), { sky, lamps, groups, suns } = work, K = kinds(work), L = sky.length;
  const places = new Float32Array(work.places), corners = new Uint32Array(work.corners), pale = new Float32Array(work.pale), glow = new Float32Array(work.glow), glows = new Uint8Array(work.glows);
  // Everything a surface sends on: what arrived straight, and what was sent on to it.
  const light = [work.light, ...work.sent].map((b) => new Float32Array(b));
  return (i: number) => {
    const x = places[3 * i], y = places[3 * i + 1], z = places[3 * i + 2], out = new Float32Array(2 * K + lamps.length);
    if (!Number.isFinite(y)) return out;
    const weight = [0, 0];
    for (let d = 0; d < DIRECTIONS; d++) {
      const [dx, dy, dz] = directions[d], half = dy > 0 ? 0 : 1, cos = Math.abs(dy) + 0.25, h = trace(x, y, z, dx, dy, dz);
      weight[half] += cos;
      if (h.part < 0) for (let l = 0; l < L; l++) out[half * K + l] += cos * sky[l][d];
      else if (!h.back) {
        if (glow[h.part]) out[half * K + L + glows[h.part]] += cos * glow[h.part];
        const part = (cos * pale[h.part]) / 3;
        for (let c = 3 * h.part; c < 3 * h.part + 3; c++) for (let k = 0, o = corners[c] * K; k < K; k++) for (const got of light) out[half * K + k] += part * got[o + k];
      }
    }
    for (let k = 0; k < 2 * K; k++) out[k] /= weight[k < K ? 0 : 1];
    lamps.forEach(([lx, ly, lz, , range], n) => {
      const dx = lx - x, dy = ly - y, dz = lz - z, d = Math.hypot(dx, dy, dz);
      if ((range && d > range) || trace(x, y, z, dx / d, dy / d, dz / d).distance < d - FRAME) return;
      out[2 * K + n] = 1;
    });
    void suns; void groups;
    return out;
  };
}
