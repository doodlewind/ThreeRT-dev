// Which triangles a camera can see, from the front (1), from behind (2) or from both sides (3), and with 4 added those that
// have room on both sides as well: a flag, and not the inside of a chest. Of the rest there is a lot:
// the tops of ledges, the far sides of roofs, the backs of stones.
import { directions } from "./light.ts";
import { blocker, tracer, type Tree } from "./trace.ts";

/** The rays that look around from each place of a camera, and of those places how many of the nearest a triangle is looked
 *  at from. Then every sixteenth. */
const GLANCES = 200_000, NEAR = 100;
export type SeenWork = {
  tree: Tree; solid: SharedArrayBuffer; eyes: SharedArrayBuffer;
  /** Of each triangle: how many rays met its front and its back, and what that comes to. */
  looks: SharedArrayBuffer; seen: SharedArrayBuffer;
  /** Of each triangle, the middle of what was seen of it, as shares of its second and third corner: -1 if nothing was. Until
   *  `visible` they are sums, of whole numbers so that it does not matter which thread comes first. */
  spots: SharedArrayBuffer;
};
/** What a share of 1 is in those sums. */
const WHOLE = 31;
/** What rays from each place meet, */
export function looked(work: SeenWork) {
  const trace = tracer(work.tree), eyes = new Float32Array(work.eyes), looks = new Uint32Array(work.looks), spots = new Uint32Array(work.spots), p = new Float32Array(work.solid);
  return (e: number) => {
    let state = e + 1;
    const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
    for (let r = 0; r < GLANCES; r++) {
      // Two of three close to the horizon, where a street is long.
      const up = (r % 3 ? 0.4 : 1) * (2 * random() - 1), turn = 2 * Math.PI * ((r * 0.6180339887 + random() * 0.002) % 1), flat = Math.sqrt(1 - up * up);
      const dx = flat * Math.cos(turn), dz = flat * Math.sin(turn), { part, back, distance } = trace(eyes[3 * e], eyes[3 * e + 1], eyes[3 * e + 2], dx, up, dz);
      if (part < 0) continue;
      Atomics.add(looks, 2 * part + Number(back), 1);
      const o = 9 * part, x = eyes[3 * e] + dx * distance - p[o], y = eyes[3 * e + 1] + up * distance - p[o + 1], z = eyes[3 * e + 2] + dz * distance - p[o + 2];
      const ux = p[o + 3] - p[o], uy = p[o + 4] - p[o + 1], uz = p[o + 5] - p[o + 2], vx = p[o + 6] - p[o], vy = p[o + 7] - p[o + 1], vz = p[o + 8] - p[o + 2];
      const uu = ux * ux + uy * uy + uz * uz, uv = ux * vx + uy * vy + uz * vz, vv = vx * vx + vy * vy + vz * vz, u = x * ux + y * uy + z * uz, v = x * vx + y * vy + z * vz, area = uu * vv - uv * uv;
      if (!(area > 0)) continue;
      Atomics.add(spots, 2 * part, Math.round(WHOLE * Math.min(1, Math.max(0, (vv * u - uv * v) / area))));
      Atomics.add(spots, 2 * part + 1, Math.round(WHOLE * Math.min(1, Math.max(0, (uu * v - uv * u) / area))));
    }
  };
}
/** then, for what they missed, whether anything stands between it and the places. */
export function visible(work: SeenWork) {
  const solid = new Float32Array(work.solid), eyes = new Float32Array(work.eyes), looks = new Uint32Array(work.looks), seen = new Uint8Array(work.seen), sums = new Uint32Array(work.spots), spots = new Float32Array(work.spots);
  // From the same place, neighbours are hidden by the same thing.
  const many = eyes.length / 3, blocked = blocker(work.tree, many), trace = tracer(work.tree), orders = new Map<string, Uint32Array>();
  // The nearest first: what is visible at all mostly is from there. Nearest to the middle of a square of 8 m, and not to
  // whichever triangle in it comes first: that depends on which thread gets which triangles.
  const order = (x: number, z: number) => {
    const i = Math.round(x / 8), j = Math.round(z / 8), key = i + "," + j;
    let list = orders.get(key);
    if (!list) {
      const far = Float32Array.from({ length: many }, (_, e) => Math.hypot(eyes[3 * e] - 8 * i, eyes[3 * e + 2] - 8 * j));
      orders.set(key, (list = Uint32Array.from({ length: many }, (_, i) => i).sort((a, b) => far[a] - far[b]).filter((_, i) => i < NEAR || i % 16 === 0)));
    }
    return list;
  };
  /** Whether there is room on both sides of a place, and not the inside of something. */
  const free = ([x, y, z]: readonly number[], nx: number, ny: number, nz: number) => [1, -1].every((way) => {
    let n = 0, backs = 0;
    for (const [dx, dy, dz] of directions) if (way * (nx * dx + ny * dy + nz * dz) > 0.1) { n++; if (trace(x + 0.004 * way * nx, y + 0.004 * way * ny, z + 0.004 * way * nz, dx, dy, dz).back) backs++; }
    return backs < 0.1 * n;
  });
  return (t: number) => {
    const [front, back] = [looks[2 * t], looks[2 * t + 1]], rays = WHOLE * (front + back);
    spots.set(rays ? [sums[2 * t] / rays, sums[2 * t + 1] / rays] : [-1, -1], 2 * t);
    if (front + back && !(front && back)) { seen[t] = front ? 1 : 2; return; }
    const p = solid.subarray(9 * t, 9 * t + 9), middle = [0, 1, 2].map((a) => (p[a] + p[3 + a] + p[6 + a]) / 3) as [number, number, number];
    const ux = p[3] - p[0], uy = p[4] - p[1], uz = p[5] - p[2], vx = p[6] - p[0], vy = p[7] - p[1], vz = p[8] - p[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, twice = Math.hypot(nx, ny, nz);
    if (front + back) {
      // A few rays through a gap do not make a second side worth its cost.
      const few = Math.min(front, back) <= Math.max(1, 0.02 * (front + back));
      seen[t] = twice > 1e-9 && free(middle, nx / twice, ny / twice, nz / twice) ? 7 : !few ? 3 : front >= back ? 1 : 2;
      return;
    }
    if (!(twice > 1e-9)) return;
    const places = twice < 0.002 ? [middle] : [middle, ...[0, 3, 6].map((o) => middle.map((m, a) => p[o + a] * 0.85 + m * 0.15) as [number, number, number])];
    for (const e of order(middle[0], middle[2])) {
      const x = eyes[3 * e], y = eyes[3 * e + 1], z = eyes[3 * e + 2];
      const ahead = nx * (x - middle[0]) + ny * (y - middle[1]) + nz * (z - middle[2]);
      if (Math.abs(ahead) < 0.002 * twice) continue;
      for (const [spot, [a, b, c]] of places.entries()) {
        const d = Math.hypot(x - a, y - b, z - c), dx = (x - a) / d, dy = (y - b) / d, dz = (z - c) / d;
        if (blocked(a + 0.01 * dx, b + 0.01 * dy, c + 0.01 * dz, dx, dy, dz, d - 0.01, e)) continue;
        seen[t] = ahead > 0 ? 1 : 2;
        spots.set(spot === 0 ? [1 / 3, 1 / 3] : [1, 2].map((k) => (spot === k + 1 ? 0.9 : 0.05)), 2 * t);
        return;
      }
    }
  };
}
