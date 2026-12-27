// How much of each run something right over it hides: the bed below paving stones, a wall behind its cladding. A GPU that
// knows only tiles of its depth shades all of that and throws it away, joint by joint. So a renderer may draw a run that is
// mostly hidden after the others and with less effort: little of it shows, and that is dark and thin.
import { tracer, type Tree } from "./trace.ts";

const RAYS = 20_000;
/** Something is right over a surface up to this distance, in metres, and there may be so many layers. */
const CLOSE = 0.1, LAYERS = 3;
/** So many eyes are enough: a run is in sight of many. */
export const UNDER_EYES = 400;

export type UnderWork = { /** The finest level alone; a hit is the number of its run. */ tree: Tree; runs: number; /** An eye for each job. */ eyes: Float32Array };

/** Two numbers for each run: rays that end on it, and rays that would have if nothing lay over it. */
export function under({ tree, runs, eyes }: UnderWork) {
  const trace = tracer(tree);
  return (job: number) => {
    const out = new Uint32Array(2 * runs), x = eyes[3 * job], y = eyes[3 * job + 1], z = eyes[3 * job + 2];
    let state = job + 1;
    const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
    for (let r = 0; r < RAYS; r++) {
      const turn = 2 * Math.PI * ((r * 0.6180339887 + random() * 0.002) % 1), up = (r % 3 ? 0.4 : 1) * (2 * random() - 1), flat = Math.sqrt(1 - up * up), dx = flat * Math.cos(turn), dz = flat * Math.sin(turn);
      let h = trace(x, y, z, dx, up, dz), far = h.distance;
      if (h.part < 0) continue;
      out[2 * h.part]++;
      for (let layer = 0; layer < LAYERS; layer++) {
        far += 1e-3;
        h = trace(x + dx * far, y + up * far, z + dz * far, dx, up, dz);
        // How far apart they are, not how long the ray is between them.
        if (h.part < 0 || h.distance * Math.abs(h.x * dx + h.y * up + h.z * dz) > CLOSE) break;
        if (!h.back) out[2 * h.part + 1]++;
        far += h.distance;
      }
    }
    return out;
  };
}

/** What that comes to, 255 for all of it. Coarser runs have the share of what they stand for. `from` and `into` are the
 *  groups that made and replace each run (-1: none), `order` has the groups each after all whose runs it replaces. */
export function shares(counts: Float64Array, from: Int32Array, into: Int32Array, order: Uint32Array) {
  const runs = from.length, sums = new Float64Array(2 * order.length), made: number[][] = Array.from({ length: order.length }, () => []), out = new Uint8Array(runs);
  const give = (r: number, seen: number, hidden: number) => {
    // A few rays say nothing.
    if (seen + hidden >= 8) out[r] = Math.round((255 * hidden) / (seen + hidden));
    if (into[r] >= 0) { sums[2 * into[r]] += seen; sums[2 * into[r] + 1] += hidden; }
  };
  for (let r = 0; r < runs; r++) if (from[r] >= 0) made[from[r]].push(r); else give(r, counts[2 * r], counts[2 * r + 1]);
  for (const g of order) for (const r of made[g]) give(r, sums[2 * g] / made[g].length, sums[2 * g + 1] / made[g].length);
  return out;
}
