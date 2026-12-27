// How far a triangle is from what it faces. The sides of two stones look at each other across the joint between them: once
// that is narrower than what a picture shows, nobody sees them, and they are most of a wall's triangles. What is left of
// such a joint is a dark line of less than two pixels, which comes and goes with every step.
import { tracer, type Tree } from "./trace.ts";

/** The least error that a picture shows, in radians: a pixel of 720 lines. At what distance an error is good enough goes by
 *  it, and with that how flat one looks along the ground there. */
const PIXEL = 0.00127;
/** The most that a joint in the ground counts as narrower than it is. */
const FLAT = 3;

/** Metres of a triangle's side that one place on it stands for, and the most places that are asked. */
const APART = 0.12, MOST = 36;
/** The least that two surfaces look towards each other. A stone's bevel looks at the side of the next as well, and stays. */
const FACING = -0.85;
const AFTER = 2e-5;

/** `world` places what is asked about among the triangles of `tree`: a turn and a move. The function gets the corners of a
 *  triangle and gives the most that any place of it is away from what it faces, or Infinity if a picture with that `error`
 *  shows the gap: if it is wider than two of them. One that is open to the sky is seen from `eye` metres above it, the
 *  flatter the further away. The triangle may be a simpler one that lies up to `error` off the surface it stands for. */
export function gaps(tree: Tree, world: ArrayLike<number>, eye: number) {
  const trace = tracer(tree), e = world, P = new Float64Array(9);
  /** From one place along the normal. */
  const across = (x: number, y: number, z: number, nx: number, ny: number, nz: number, near: number, off: number) => {
    const slack = off;
    // Its own surface is met from behind, close by. A thin board's other side may come before it.
    let at = -slack, own = 0, met = Infinity;
    for (let i = 0; i < 12; i++) {
      const hit = trace(x + nx * at, y + ny * at, z + nz * at, nx, ny, nz, Math.max(slack, own + near) - at + AFTER);
      if (hit.part < 0) break;
      const s = at + hit.distance;
      if (hit.back) {
        // The back of something else: that is not seen from here, and what is behind it is.
        if (s > slack) { if (met < Infinity) break; } else { own = s; met = Infinity; }
      } else if (met === Infinity && hit.x * nx + hit.y * ny + hit.z * nz < FACING) met = s;
      if (s > slack && met < Infinity) break;
      at = s + AFTER;
    }
    const gap = Math.max(0, met - own);
    return gap <= near ? gap : Infinity;
  };
  return (corners: ArrayLike<number>, error: number) => {
    for (let k = 0; k < 9; k += 3) for (let a = 0; a < 3; a++) P[k + a] = e[a] * corners[k] + e[4 + a] * corners[k + 1] + e[8 + a] * corners[k + 2] + e[12 + a];
    const ux = P[3] - P[0], uy = P[4] - P[1], uz = P[5] - P[2], vx = P[6] - P[0], vy = P[7] - P[1], vz = P[8] - P[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const twice = Math.hypot(nx, ny, nz);
    if (!(twice > 0)) return Infinity;
    nx /= twice; ny /= twice; nz /= twice;
    const flat = Math.hypot(ux, uy, uz), ax = ux / flat, ay = uy / flat, az = uz / flat, bx = ny * az - nz * ay, by = nz * ax - nx * az, bz = nx * ay - ny * ax;
    const longest = Math.max(flat, Math.hypot(vx, vy, vz), Math.hypot(ux - vx, uy - vy, uz - vz));
    let middle = 0;
    /** Whether all of it looks into gaps that are no wider than `wide`. */
    const closed = (wide: number) => {
      // A place may look out through the joint between two others. That has a side no farther than half of its width. A window
      // is no joint: what stands behind it is seen from its middle.
      const beside = wide / 2;
      const place = (s: number, t: number) => {
        const x = P[0] + ux * s + vx * t, y = P[1] + uy * s + vy * t, z = P[2] + uz * s + vz * t;
        let gap = across(x, y, z, nx, ny, nz, wide, error);
        for (let k = 0; k < 4 && gap === Infinity; k++) { const i = k < 2 ? (k ? -beside : beside) : 0, j = k < 2 ? 0 : k === 2 ? beside : -beside; gap = across(x + ax * i + bx * j, y + ay * i + by * j, z + az * i + bz * j, nx, ny, nz, wide, error); }
        return gap;
      };
      // In the middle, then all over it: so many rows of places, none right on an edge.
      let most = (middle = place(1 / 3, 1 / 3)), rows = Math.max(2, Math.ceil(longest / APART));
      while (rows * (rows + 1) / 2 > MOST) rows--;
      for (let i = 0; most < Infinity && i < rows; i++) for (let j = 0; most < Infinity && i + j < rows; j++) most = Math.max(most, place((i + 0.2) / (rows - 0.4), (j + 0.2) / (rows - 0.4)));
      return most;
    };
    const plain = 2 * error, near = plain * Math.min(FLAT, error / PIXEL / eye), most = closed(plain);
    if (most < Infinity || near <= plain) return most;
    const wider = closed(near);
    if (wider === Infinity) return Infinity;
    // From the middle of the gap.
    const s = (ux + vx) / 3 + nx * middle / 2, t = (uy + vy) / 3 + ny * middle / 2, r = (uz + vz) / 3 + nz * middle / 2;
    return trace(P[0] + s, P[1] + t, P[2] + r, 1e-6, 1, 1e-6, 2).part < 0 ? wider : Infinity;
  };
}
