// Light that is worked out once: how much of the sky each place sees, how much of each lamp, whether the sun reaches it at
// some places of its path, and what the surfaces around send on of all that. Light adds up, so whatever can change stays a
// factor: the colour of the sky, the power of a group of lamps, where on its path the sun is. A renderer multiplies.
//
// All samples send their rays in the same directions: neighbours then differ by what stands around them, not by chance.
import { FACES } from "./file.ts";
import { tracer, type Tracer, type Tree } from "./trace.ts";

export const DIRECTIONS = 128, FRONT = DIRECTIONS / 2;
const MISS = 0xffffffff;
/** A sample is taken from a hand's breadth before the wall. The corners of a stone lie in its joints, where it is dark,
 *  and would darken all of its face. */
const LIFT = 0.08;
/** How thick may be what lies right over a surface for it to get the light of its cover. Nobody sees it there, but a coarser
 *  level of the cover is off by some of that, and what then shows through would be black. */
const COVER = 0.1;
/** A gap this wide is no pixel wide from where somebody stands, and what is right before it would be half of its light. So it
 *  gets that of its mouth, this far out of it. */
const GAP = 0.03, MOUTH = 0.05;
/** What stands this close to a lamp is its own frame and glass. */
const FRAME = 0.36;
/** Where to look for light if a corner lies inside of something else, as a wall that goes on behind a column: shares of the
 *  corner itself and of the two others of its triangle. */
const INWARDS = [[0.75, 0.125, 0.125], [0.5, 0.25, 0.25], [0.5, 0.5, 0], [0.5, 0, 0.5], [0.34, 0.33, 0.33], [0.1, 0.8, 0.1], [0.1, 0.1, 0.8], [0, 0.5, 0.5]];
/** How far towards what is seen of its triangle, if it lies on the hidden side of something: the sides of a stone go on under
 *  the mortar. */
const TOWARDS = [0.3, 0.6, 0.8, 0.9, 1];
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
  /** Of each triangle: its three samples, those of its back, whether that is seen (2, seen.ts), how much light it sends back,
   *  and what it sends of its own by group. */
  corners: SharedArrayBuffer; behind: SharedArrayBuffer; seen: SharedArrayBuffer; pale: SharedArrayBuffer; glow: SharedArrayBuffer; glows: SharedArrayBuffer;
  /** Of each sample: 1 if a camera sees it from where its normal points, 2 if from behind, 0 if none does, */
  ways: SharedArrayBuffer;
  /** a corner that it is at (scene.ts), and where all corners are, */
  homes: SharedArrayBuffer; solid: SharedArrayBuffer;
  /** the middle of what is seen of each triangle (seen.ts), */
  spots: SharedArrayBuffer;
  /** the side that was looked at, what its rays met, the light so far and what was sent on. */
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

/** Whether a ray met the inside of something: the side of a triangle that nobody sees, or its back if nobody sees any of it.
 *  Not all triangles go round the same way. */
const hidden = (seen: Uint8Array, { part, back }: { part: number; back: boolean }) => (seen[part] & 3 ? !(seen[part] & (back ? 2 : 1)) : back);

/** Whether anybody sees the side of a triangle that a ray met. */
const shown = (seen: Uint8Array, { part, back }: { part: number; back: boolean }) => part < 0 || !!(seen[part] & (back ? 2 : 1));

/** What reaches a sample straight from the sky, the sun and the lamps. */
export function straight(work: LightWork) {
  const trace = tracer(work.tree), { sky, lamps, groups, suns } = work, K = kinds(work), L = sky.length;
  const at = new Float32Array(work.at), side = new Int8Array(work.side), hits = new Uint32Array(work.hits), light = new Float32Array(work.light), open = new Float32Array(work.open), bulbs = new Uint8Array(work.bulbs);
  const seen = new Uint8Array(work.seen), ways = new Uint8Array(work.ways), found = new Uint32Array(FRONT), sees = new Float64Array(L);
  const homes = new Uint32Array(work.homes), solid = new Float32Array(work.solid), spots = new Float32Array(work.spots);
  let best = -1, sum = 0, backs = 0, n = 0, reach = 0, room = 0, bright = 0, outX = 0, outY = 0, outZ = 0;
  return (s: number) => {
    best = -1;
    if (from(s, ...unburied(s)) || !ways[s] || homes[s] === MISS) return;
    const t = Math.floor(homes[s] / 3), corners = [0, 1, 2].map((k) => 9 * t + 3 * ((homes[s] + k) % 3));
    for (const share of INWARDS) if (from(s, ...([0, 1, 2].map((a) => share.reduce((sum, w, k) => sum + w * solid[corners[k] + a], 0)) as [number, number, number]))) return;
  };
  /** The place of a sample, or the first on the way to what is seen of its triangle that is not on the hidden side of
   *  something. */
  function unburied(s: number): [number, number, number] {
    const place: [number, number, number] = [at[6 * s], at[6 * s + 1], at[6 * s + 2]], t = homes[s] === MISS ? 0 : Math.floor(homes[s] / 3), [u, v] = [spots[2 * t], spots[2 * t + 1]];
    if (!ways[s] || homes[s] === MISS || u < 0) return place;
    const out = (ways[s] === 2 ? -1 : 1) * 0.004, lift = [0, 1, 2].map((a) => out * at[6 * s + 3 + a]), spot = [0, 1, 2].map((a) => solid[9 * t + a] * (1 - u - v) + solid[9 * t + 3 + a] * u + solid[9 * t + 6 + a] * v);
    let [x, y, z] = place;
    for (const share of [0, ...TOWARDS]) {
      [x, y, z] = place.map((p, a) => p + (spot[a] - p) * share);
      const way = spot.map((p, a) => p - [x, y, z][a]), long = Math.hypot(...way);
      if (long < 0.001) break;
      const h = trace(x + lift[0], y + lift[1], z + lift[2], way[0] / long, way[1] / long, way[2] / long);
      // Once it was, only what lies open before the seen part will do.
      if (h.part < 0 || h.distance >= long || (share === 0 && !hidden(seen, h))) break;
    }
    return [x, y, z];
  }
  /** What the rays of the half before a place meet, how much light of the sky they bring, and where most of them get away. */
  function around(x: number, y: number, z: number, nx: number, ny: number, nz: number) {
    sum = backs = n = reach = room = bright = outX = outY = outZ = 0;
    found.fill(MISS);
    sees.fill(0);
    for (let d = 0; d < DIRECTIONS; d++) {
      const [dx, dy, dz] = directions[d], cos = nx * dx + ny * dy + nz * dz;
      if (cos <= 0 || n === FRONT) continue;
      const h = trace(x, y, z, dx, dy, dz), inside = h.part >= 0 && hidden(seen, h);
      sum += cos;
      reach += h.part < 0 ? 5 : Math.min(5, h.distance);
      if (!inside) room += Math.min(1, h.distance / 0.5);
      if (h.part < 0 || (!inside && h.distance > 10 * GAP)) { outX += dx; outY += dy; outZ += dz; }
      if (h.part < 0) for (let l = 0; l < L; l++) { const got = cos * sky[l][d]; sees[l] += got; bright += got; }
      else if (inside) backs++;
      else found[n] = 2 * h.part + Number(h.back);
      n++;
    }
  }
  /** Looks around at a place, and keeps what it finds if it is better than what there was. False: the place is inside of something. */
  function from(s: number, x: number, y: number, z: number) {
    const o = s * K;
    let out = false;
    // The side that is seen. Of what nobody sees it is not known: not every normal points outwards, and backs all around mean
    // that this side lies in a wall.
    for (const way of ways[s] ? [ways[s] === 2 ? -1 : 1] : [1, -1]) {
      const nx = way * at[6 * s + 3], ny = way * at[6 * s + 4], nz = way * at[6 * s + 5];
      // The tracer has one answer, and writes the next into it.
      const wall = trace(x + nx * 0.004, y + ny * 0.004, z + nz * 0.004, nx, ny, nz), near = wall.part < 0 ? Infinity : wall.distance;
      let under = 0.004, before = near;
      while (!shown(seen, wall) && under + wall.distance < COVER) { under += wall.distance + 0.002; before = trace(x + nx * under, y + ny * under, z + nz * under, nx, ny, nz).part < 0 ? Infinity : wall.distance; }
      // No end to it, or not in the open there.
      if (under > 0.004 && !shown(seen, wall)) { under = 0.004; before = near; }
      const lift = under - 0.004 + Math.max(0.004, Math.min(LIFT, before / 2)), px = x + nx * lift, py = y + ny * lift, pz = z + nz * lift;
      around(px, py, pz, nx, ny, nz);
      const space = room / Math.max(1, n), long = Math.hypot(outX, outY, outZ);
      if (before < GAP && long > 0) {
        const [dx, dy, dz] = [outX / long, outY / long, outZ / long], h = trace(px, py, pz, dx, dy, dz), go = h.part < 0 ? MOUTH : Math.min(MOUTH, h.distance / 2);
        around(px + dx * go, py + dy * go, pz + dz * go, nx, ny, nz);
      }
      // So does a hollow: some sheets look into the wall that they are the face of.
      const good = (1 - backs / Math.max(1, n)) * (bright === 0 ? Math.min(1, reach / n / 1.2) : 1);
      if (backs < 0.4 * n) out = true;
      if (good <= best) continue;
      best = good;
      side[s] = way;
      open[s] = space;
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
    return out;
  }
}

/** What the surfaces around a sample send on, of the light that `turn` turns before brought them. */
export function onward(work: LightWork, turn: number) {
  const at = new Float32Array(work.at), side = new Int8Array(work.side), hits = new Uint32Array(work.hits);
  const sides = [new Uint32Array(work.corners), new Uint32Array(work.behind)], pale = new Float32Array(work.pale), glow = new Float32Array(work.glow), glows = new Uint8Array(work.glows);
  const K = kinds(work), L = work.sky.length, from = new Float32Array(turn ? work.sent[turn - 1] : work.light), after = new Float32Array(work.sent[turn]), total = new Float32Array(K);
  return (s: number) => {
    const way = side[s], nx = way * at[6 * s + 3], ny = way * at[6 * s + 4], nz = way * at[6 * s + 5];
    let sum = 0, n = 0;
    total.fill(0);
    for (const [dx, dy, dz] of directions) {
      const cos = nx * dx + ny * dy + nz * dz;
      if (cos <= 0 || n === FRONT) continue;
      sum += cos;
      const hit = hits[s * FRONT + n++], t = hit >>> 1, corners = sides[hit & 1];
      if (hit === MISS) continue;
      if (!turn && glow[t]) total[L + glows[t]] += cos * glow[t];
      const part = (cos * pale[t]) / 3;
      for (let c = 3 * t; c < 3 * t + 3; c++) for (let k = 0, o = corners[c] * K; k < K; k++) total[k] += part * from[o + k];
    }
    for (let k = 0; k < K; k++) after[s * K + k] = total[k] / sum;
  };
}

/** Around breast height, where rays towards the sun begin. */
const BODY = [[0, 0, 0], [0.4, 0, 0.1], [-0.4, 0, -0.1], [0.1, 0, -0.4], [-0.1, 0, 0.4], [0, 0.5, 0], [0, -0.6, 0]] as const;
export type AirWork = Omit<LightWork, "at" | "ways" | "homes" | "side" | "hits" | "open" | "bulbs"> & { places: SharedArrayBuffer };
/** The light in the air of some places, for whoever comes there: what a surface gets of all that comes from the sky or is
 *  sent on if it faces +x, then for -x, +y, -y, +z and -z, how much of each lamp can be seen, and of the sun at each place of
 *  its path. */
export function air(work: AirWork) {
  const trace = tracer(work.tree), { sky, lamps, suns } = work, K = kinds(work), L = sky.length;
  const places = new Float32Array(work.places), seen = new Uint8Array(work.seen), sides = [new Uint32Array(work.corners), new Uint32Array(work.behind)], pale = new Float32Array(work.pale), glow = new Float32Array(work.glow), glows = new Uint8Array(work.glows);
  // Everything a surface sends on: what arrived straight, and what was sent on to it.
  const light = [work.light, ...work.sent].map((b) => new Float32Array(b));
  return (i: number) => {
    const x = places[3 * i], y = places[3 * i + 1], z = places[3 * i + 2], out = new Float32Array(FACES * K + lamps.length + suns.length);
    if (!Number.isFinite(y)) return out;
    const weight = new Float32Array(FACES), one = new Float32Array(K);
    for (let d = 0; d < DIRECTIONS; d++) {
      const way = directions[d], h = trace(x, y, z, way[0], way[1], way[2]);
      one.fill(0);
      if (h.part < 0) for (let l = 0; l < L; l++) one[l] = sky[l][d];
      else if (!hidden(seen, h)) {
        const corners = sides[Number(h.back)];
        if (glow[h.part]) one[L + glows[h.part]] = glow[h.part];
        for (let c = 3 * h.part; c < 3 * h.part + 3; c++) for (let k = 0, o = corners[c] * K; k < K; k++) for (const got of light) one[k] += (pale[h.part] / 3) * got[o + k];
      }
      for (let a = 0; a < 3; a++) {
        const cos = Math.abs(way[a]), face = 2 * a + Number(way[a] < 0);
        weight[face] += cos;
        for (let k = 0; k < K; k++) out[face * K + k] += cos * one[k];
      }
    }
    for (let k = 0; k < FACES * K; k++) out[k] /= weight[Math.floor(k / K)];
    lamps.forEach(([lx, ly, lz, , range], n) => {
      const dx = lx - x, dy = ly - y, dz = lz - z, d = Math.hypot(dx, dy, dz);
      if ((range && d > range) || trace(x, y, z, dx / d, dy / d, dz / d).distance < d - FRAME) return;
      out[FACES * K + n] = 1;
    });
    // Something as large as a person or a car goes from the sun into the shade bit by bit.
    suns.forEach(([dx, dy, dz], n) => {
      let free = 0;
      if (dy > 0) for (const [ox, oy, oz] of BODY) if (trace(x + ox, y + oy, z + oz, dx, dy, dz).part < 0) free++;
      out[FACES * K + lamps.length + n] = free / BODY.length;
    });
    return out;
  };
}
