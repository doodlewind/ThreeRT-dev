// What a coarser level looks like. A level of a wall has few of its vertices left, and each brings the light of its own
// place: one of a corner that stands out, one of a dark joint. Where the stones are too small for the level, what is left
// can even be the mortar behind them, which no light ever reached. So a level takes its look from what one really sees
// there: from outside, as far as the level may be off, down to the first thing of all that stands there. That is what
// others call baking a high poly onto a low poly.
import { tracer, type Tree } from "./trace.ts";

/** Linear colour, and the channels of the light as bytes: square roots of a share. */
export type Look = { color: [number, number, number]; light: Uint8Array };

/** Where rays go down, in errors beside the vertex: a pixel shows about as much. */
const RAYS = [...[[4, 0.5, 0.4], [8, 1, 0]].flatMap(([n, r, turn]) => Array.from({ length: n }, (_, i) => [r * Math.cos(turn + (2 * Math.PI * i) / n), r * Math.sin(turn + (2 * Math.PI * i) / n)]))];
/** How far above it they start, in errors, and what is asked of them all together: a glimpse of something else is not it. */
const ABOVE = 1.25, LEAST = 0.15;
/** What has this much before it, in metres, is hidden. All others keep their colour: a line between two colours stays one.
 *  Light has no such lines that a picture with that error would show. */
const HIDDEN = 0.01;

/** `ids`: the sample at each corner of all triangles, `seen`: from which sides each is seen. The function gets a vertex with
 *  the error of its level, and changes the look it has by itself: the light is what arrives around it, and its colour is
 *  that of what hides it. `soup`: the corners of
 *  its own surface, whose triangles are numbered from `first` on. Of others it takes only the light. */
export function shown(tree: Tree, world: ArrayLike<number>, ids: Uint32Array, seen: Uint8Array, light: Uint8Array, channels: number) {
  const trace = tracer(tree), e = world, bright = new Float64Array(channels), color = new Float64Array(3), CORNER = 11;
  return (position: Float32Array, normal: Float32Array, o: number, error: number, to: Look, soup: Float32Array, first: number) => {
    const at = (r: number) => e[r] * position[o] + e[4 + r] * position[o + 1] + e[8 + r] * position[o + 2] + e[12 + r], along = (r: number) => e[r] * normal[o] + e[4 + r] * normal[o + 1] + e[8 + r] * normal[o + 2];
    const x = at(0), y = at(1), z = at(2);
    let nx = along(0), ny = along(1), nz = along(2);
    const long = Math.hypot(nx, ny, nz);
    if (!(long > 0)) return;
    nx /= long; ny /= long; nz /= long;
    // Two directions along the surface.
    const flat = Math.abs(ny) < 0.9 ? Math.hypot(nx, nz) : Math.hypot(ny, nz), ux = Math.abs(ny) < 0.9 ? nz / flat : 0, uy = Math.abs(ny) < 0.9 ? 0 : nz / flat, uz = Math.abs(ny) < 0.9 ? -nx / flat : -ny / flat;
    const vx = ny * uz - nz * uy, vy = nz * ux - nx * uz, vz = nx * uy - ny * ux, up = ABOVE * error;
    const above = trace(x + nx * up, y + ny * up, z + nz * up, -nx, -ny, -nz, up - HIDDEN), hidden = above.part >= 0 && (seen[above.part] & (above.back ? 2 : 1)) > 0;
    let all = 0, own = 0;
    bright.fill(0);
    color.fill(0);
    for (const [a, b] of RAYS) {
      const p = a * error, q = b * error, hit = trace(x + nx * up + ux * p + vx * q, y + ny * up + uy * p + vy * q, z + nz * up + uz * p + vz * q, -nx, -ny, -nz, 2 * up);
      if (hit.part < 0 || !(seen[hit.part] & (hit.back ? 2 : 1))) continue;
      // As much as it looks this way.
      const w = hit.x * nx + hit.y * ny + hit.z * nz, t = 3 * hit.part, share = [w * (1 - hit.u - hit.v), w * hit.u, w * hit.v];
      if (!(w > 0)) continue;
      all += w;
      for (let k = 0; k < 3; k++) for (let c = 0, s = channels * ids[t + k]; c < channels; c++) bright[c] += share[k] * light[s + c] * light[s + c];
      const mine = CORNER * (t - 3 * first);
      if (!hidden || mine < 0 || mine >= soup.length) continue;
      own += w;
      for (let k = 0; k < 3; k++) for (let c = 0; c < 3; c++) color[c] += share[k] * soup[mine + CORNER * k + 6 + c];
    }
    if (all > LEAST * RAYS.length) for (let c = 0; c < channels; c++) to.light[c] = Math.round(Math.sqrt(bright[c] / all));
    if (own > LEAST * RAYS.length) for (let c = 0; c < 3; c++) to.color[c] = color[c] / own;
  };
}
