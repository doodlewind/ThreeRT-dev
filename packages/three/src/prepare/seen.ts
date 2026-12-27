// Which triangles a camera can see, from the front (1), from behind (2) or from both sides (3). Of the rest there is a lot:
// the tops of ledges, the far sides of roofs, the backs of stones.
import { blocker, tracer, type Tree } from "./trace.ts";

/** The rays that look around from each place of a camera, and of those places how many of the nearest a triangle is looked
 *  at from. Then every sixteenth. */
const GLANCES = 200_000, NEAR = 100;
export type SeenWork = {
  tree: Tree; solid: SharedArrayBuffer; eyes: SharedArrayBuffer;
  /** Of each triangle: how many rays met its front and its back, and what that comes to. */
  looks: SharedArrayBuffer; seen: SharedArrayBuffer;
};
/** What rays from each place meet, */
export function looked(work: SeenWork) {
  const trace = tracer(work.tree), eyes = new Float32Array(work.eyes), looks = new Uint32Array(work.looks);
  return (e: number) => {
    let state = e + 1;
    const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
    for (let r = 0; r < GLANCES; r++) {
      // Two of three close to the horizon, where a street is long.
      const up = (r % 3 ? 0.4 : 1) * (2 * random() - 1), turn = 2 * Math.PI * ((r * 0.6180339887 + random() * 0.002) % 1), flat = Math.sqrt(1 - up * up);
      const { part, back } = trace(eyes[3 * e], eyes[3 * e + 1], eyes[3 * e + 2], flat * Math.cos(turn), up, flat * Math.sin(turn));
      if (part >= 0) Atomics.add(looks, 2 * part + Number(back), 1);
    }
  };
}
/** then, for what they missed, whether anything stands between it and the places. */
export function visible(work: SeenWork) {
  const solid = new Float32Array(work.solid), eyes = new Float32Array(work.eyes), looks = new Uint32Array(work.looks), seen = new Uint8Array(work.seen);
  // From the same place, neighbours are hidden by the same thing.
  const many = eyes.length / 3, blocked = blocker(work.tree, many), orders = new Map<string, Uint32Array>();
  // The nearest first: what is visible at all mostly is from there.
  const order = (x: number, z: number) => {
    const key = Math.round(x / 8) + "," + Math.round(z / 8);
    let list = orders.get(key);
    if (!list) {
      const far = Float32Array.from({ length: many }, (_, i) => Math.hypot(eyes[3 * i] - x, eyes[3 * i + 2] - z));
      orders.set(key, (list = Uint32Array.from({ length: many }, (_, i) => i).sort((a, b) => far[a] - far[b]).filter((_, i) => i < NEAR || i % 16 === 0)));
    }
    return list;
  };
  return (t: number) => {
    const [front, back] = [looks[2 * t], looks[2 * t + 1]];
    if (front + back) {
      // A few rays through a gap do not make a second side worth its cost.
      seen[t] = Math.min(front, back) > Math.max(1, 0.02 * (front + back)) ? 3 : front >= back ? 1 : 2;
      return;
    }
    const p = solid.subarray(9 * t, 9 * t + 9), middle = [0, 1, 2].map((a) => (p[a] + p[3 + a] + p[6 + a]) / 3) as [number, number, number];
    const ux = p[3] - p[0], uy = p[4] - p[1], uz = p[5] - p[2], vx = p[6] - p[0], vy = p[7] - p[1], vz = p[8] - p[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, twice = Math.hypot(nx, ny, nz);
    if (!(twice > 1e-9)) return;
    const places = twice < 0.002 ? [middle] : [middle, ...[0, 3, 6].map((o) => middle.map((m, a) => p[o + a] * 0.85 + m * 0.15) as [number, number, number])];
    for (const e of order(middle[0], middle[2])) {
      const x = eyes[3 * e], y = eyes[3 * e + 1], z = eyes[3 * e + 2];
      const ahead = nx * (x - middle[0]) + ny * (y - middle[1]) + nz * (z - middle[2]);
      if (Math.abs(ahead) < 0.002 * twice) continue;
      for (const [a, b, c] of places) {
        const d = Math.hypot(x - a, y - b, z - c), dx = (x - a) / d, dy = (y - b) / d, dz = (z - c) / d;
        if (blocked(a + 0.01 * dx, b + 0.01 * dy, c + 0.01 * dz, dx, dy, dz, d - 0.01, e)) continue;
        seen[t] = ahead > 0 ? 1 : 2;
        return;
      }
    }
  };
}
