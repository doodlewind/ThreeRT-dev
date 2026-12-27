// Which runs can be seen from where a camera can be, and which throw a shadow on those. Most of a street stands behind the
// rest of it, and a weak GPU spends as long on it as on the picture. Rays from random eyes in each square of the ground
// find the runs of the finest level, until more eyes find no more. From what a ray hits another one goes to the sun, at any
// place it can be at. A coarser run is in sight where anything is that it stands for. How large each is at most in the
// picture is kept, so that a coarse picture can do without the slivers.
import { tracer, type Tree } from "./trace.ts";

const RAYS = 20_000;
export const LEAST_EYES = 6, MOST_EYES = 28;
/** So many eyes of each square are kept in the file, for tools that look closer on behalf of one device. */
export const STANDS = 16;
/** Four bits for a size in the picture, the side of a square in radians: 0 for nothing, then steps of √2 from this. */
export const SMALLEST = 0.004;
const coded = (steradians: number) => (steradians ? Math.max(1, Math.min(15, Math.round(1 + 2 * Math.log2(Math.sqrt(steradians) / SMALLEST)))) : 0);
/** The directions of an eye: two of three close to the horizon, where a street is long, the others anywhere. What each
 *  stands for, in steradians. */
const BAND = 0.36, WIDE = 1 / (RAYS * (1 / 3 / (4 * Math.PI))), NARROW = 1 / (RAYS * (1 / 3 / (4 * Math.PI) + 2 / 3 / (4 * Math.PI * BAND)));

export type SightWork = {
  /** The finest level alone; a hit is the number of its run. */
  tree: Tree;
  suns: (readonly [number, number, number])[];
  /** Of each run: whether it can be seen through, the groups that made and replace it (-1: none). */
  thin: Uint8Array; from: Int32Array; into: Int32Array;
  /** The groups, each after all whose clusters it replaces. */
  order: Uint32Array;
  /** The eyes of each square. */
  jobs: Float32Array[];
};

export function look({ tree, suns, thin, from, into, order, jobs }: SightWork) {
  const trace = tracer(tree), runs = thin.length, most = new Float32Array(2 * runs), now = new Float32Array(2 * runs), sums = new Float32Array(2 * order.length);
  // The runs of each group: those it replaces, and those it made.
  const made: number[][] = Array.from({ length: order.length }, () => []);
  for (let r = 0; r < runs; r++) if (from[r] >= 0) made[from[r]].push(r);
  return (job: number) => {
    const eyes = jobs[job];
    let state = job + 1, quiet = 0;
    const random = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    most.fill(0);
    for (let e = 0; e < eyes.length / 3 && !(e >= LEAST_EYES && quiet >= 3); e++) {
      const x = eyes[3 * e], y = eyes[3 * e + 1], z = eyes[3 * e + 2];
      let fresh = 0;
      now.fill(0);
      for (let r = 0; r < RAYS; r++) {
        // The angles are spread evenly, not thrown.
        const turn = 2 * Math.PI * ((r * 0.6180339887 + random() * 0.002) % 1);
        const up = (r % 3 ? BAND : 1) * (2 * random() - 1), share = Math.abs(up) < BAND ? NARROW : WIDE, flat = Math.sqrt(1 - up * up), dx = flat * Math.cos(turn), dz = flat * Math.sin(turn);
        // The back of a triangle may be drawn or not: it counts, and so does what lies behind it. So with glass.
        let h = trace(x, y, z, dx, up, dz), far = 0;
        for (let backs = 0; h.part >= 0; backs++) {
          now[h.part] += share;
          far += h.distance;
          if (!(h.back || thin[h.part]) || backs === 5) break;
          far += 1e-3;
          h = trace(x + dx * far, y + up * far, z + dz * far, dx, up, dz);
        }
        if (h.part < 0 || !suns.length) continue;
        const [sx, sy, sz] = suns[(random() * suns.length) | 0];
        if (h.x * sx + h.y * sy + h.z * sz <= 0) continue;
        const c = trace(x + dx * far + h.x * 0.03, y + up * far + h.y * 0.03, z + dz * far + h.z * 0.03, sx, sy, sz).part;
        if (c >= 0) now[runs + c] += share;
      }
      for (let i = 0; i < now.length; i++) if (now[i] > most[i]) {
        if (i < runs && !most[i]) fresh++;
        most[i] = now[i];
      }
      // A run is small, and a few more are always found.
      quiet = fresh > runs / 4000 ? 0 : quiet + 1;
    }
    sums.fill(0);
    for (let r = 0; r < runs; r++) if (from[r] < 0 && into[r] >= 0) { sums[2 * into[r]] += most[r]; sums[2 * into[r] + 1] += most[runs + r]; }
    // What a group made may be all there is to see of it. Further up each counts for its part, or it would count twice.
    for (const g of order) for (const r of made[g]) for (const k of [0, 1]) {
      const all = sums[2 * g + k];
      most[k * runs + r] = all;
      if (into[r] >= 0) sums[2 * into[r] + k] += all / made[g].length;
    }
    const codes = new Uint8Array(runs);
    for (let i = 0; i < runs; i++) codes[i] = coded(most[i]) | (coded(most[runs + i]) << 4);
    return codes;
  };
}
