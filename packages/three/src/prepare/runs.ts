// What renderers share about a prepared scene, whatever they draw with. No runtime import, so that it runs anywhere and
// can be read next to the C of a console.
import type { Channel, Plan, SurfaceRecord } from "./file.ts";

/** Numbers of a run and of a group, and no group. A group is the box around what it replaces, and its error in metres. */
export const RUN = 6, GROUP = 7, NONE = 0xffffffff;

/** Which groups stand on which: pairs of the one that made a run and the one that replaces it, in an order in which nothing
 *  is asked about before it is known. `base` is added to their numbers. */
export function linksOf(runs: Uint32Array, groups: number, base = 0) {
  const count = runs.length / RUN, made = new Uint32Array(count), into = new Uint32Array(count), found = new Set<number>();
  for (let r = 0; r < count; r++) {
    made[r] = runs[RUN * r + 2];
    into[r] = runs[RUN * r + 3];
    if (made[r] !== NONE && into[r] !== NONE) found.add(made[r] * groups + into[r]);
  }
  const place = new Uint32Array(groups);
  upward(groups, made, into).forEach((g, i) => { place[g] = i; });
  return Uint32Array.from([...found].sort((a, b) => place[Math.floor(a / groups)] - place[Math.floor(b / groups)] || a - b).flatMap((k) => [Math.floor(k / groups) + base, (k % groups) + base]));
}

/** Marks each group that is good enough from here: `coarse[g] = 1`. Then a run is drawn if the group that made it is and
 *  the one that replaces it is not. A group is good enough if its error cannot be seen from its distance, and if all are
 *  that it stands on: so neighbours never disagree, and each is asked about nothing but the place it covers. */
export function decide(groups: Float32Array, links: Uint32Array, x: number, y: number, z: number, radians: number, slack: number, coarse: Uint8Array) {
  for (let g = 0, o = 0; o < groups.length; g++, o += GROUP) {
    const dx = Math.max(groups[o] - x, x - groups[o + 3], 0), dy = Math.max(groups[o + 1] - y, y - groups[o + 4], 0), dz = Math.max(groups[o + 2] - z, z - groups[o + 5], 0), away = groups[o + 6] / radians + slack;
    coarse[g] = dx * dx + dy * dy + dz * dz >= away * away ? 1 : 0;
  }
  spread(links, coarse);
}
function spread(links: Uint32Array, coarse: Uint8Array) {
  for (let i = 0; i < links.length; i += 2) coarse[links[i + 1]] &= coarse[links[i]];
}

/** Which groups are good enough wherever a camera can be: on a device that never allows less than so many radians, and that
 *  has no room for less than an error of `finest` metres at one metre. Further away it can do without more, but not in
 *  proportion: a triangle there stands for a larger piece of the picture's detail than one that is close and seldom
 *  looked at. `nearest` is how close a camera can come to the group. What such a group replaces is never drawn, and it
 *  counts as the finest. */
export function always(groups: Float32Array, links: Uint32Array, radians: number, finest: number, nearest: (group: number) => number) {
  const out = new Uint8Array(groups.length / GROUP);
  for (let g = 0; g < out.length; g++) { const d = nearest(g); out[g] = groups[GROUP * g + 6] <= Math.max(radians * d, finest * Math.cbrt(d * d)) ? 1 : 0; }
  spread(links, out);
  return out;
}

/** The groups in an order in which each comes after all that made what it replaces. `made` and `into` are those of each run.
 *  Their errors do not tell: several can be nothing at all. */
export function upward(count: number, made: ArrayLike<number>, into: ArrayLike<number>) {
  const waits = new Uint32Array(count), next: number[][] = Array.from({ length: count }, () => []), out: number[] = [];
  for (let r = 0; r < made.length; r++) if (made[r] >= 0 && made[r] < count && into[r] >= 0 && into[r] < count) { next[made[r]].push(into[r]); waits[into[r]]++; }
  waits.forEach((n, g) => { if (!n) out.push(g); });
  for (let k = 0; k < out.length; k++) for (const g of next[out[k]]) if (!--waits[g]) out.push(g);
  if (out.length !== count) throw new Error("upward: a group stands for itself");
  return Uint32Array.from(out);
}

/** The channels of a kind, in order. */
export const channelsOf = (plan: Pick<Plan, "channels">, kind: Channel["kind"]) => plan.channels.flatMap((c, i) => (c.kind === kind ? [i] : []));
export const runsOf = (surface: SurfaceRecord) => surface.runs.count / RUN;
