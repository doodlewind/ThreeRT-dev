// What a world in pieces (../world) is on this console: see ../ps3/world.mjs. Its screen is half as fine, and it draws a
// fifth of the triangles.
import { forGxm } from './tools/texels.mjs'

export default {
  name: 'vita',
  order: 'little',
  cube: 2048,
  texels: forGxm,
  pixel: 0.0012,
  ground: [{ mip: 1, off: 3 }, { mip: 2, off: 8 }, { mip: 4, off: 9, free: true }],
  ranges: { off: 2.6, lock: (level) => level < 1, skirt: 6 },
  /** One level coarser than they were baked, and no more triangles in a piece than this for each. */
  things: { solid: [9000, 3000, 1100], sheet: [2500, 900, 300], leaves: [17000, 5000, 0], cards: [9000, 4500, 1800], grass: [5200] },
  bodies: 0.003,
  reach: { ground: [2, 6, 22], things: [1, 3, 16], water: 20, dense: { ground: [2, 4, 18], things: [1, 2, 12], late: 1 } },
}
