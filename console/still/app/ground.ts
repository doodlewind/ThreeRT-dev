// The ground of a prepared scene, as a game asks for it (`World`, packages/three/src/prepare/play.ts) and the player too.
import * as host from 'node:wasi'
import { NOWHERE, type World } from '../../../packages/three/src/prepare/play.ts'
import { reader } from './files.ts'

// dress.py, `place`.
const place = reader('place.bin')
const [square, x0, z0, wide, deep, low, unit] = place(7) as unknown as number[]
/** From the world to the coordinates of the file, by columns. */
export const inside = place(12)
/** At each place of the ground twice its height over `low`, counted from 1, and one more where somebody can stand. Or 0. */
const ground = new Uint16Array(wide! * deep!)
host.load('ground.bin', ground)

/** Between four places of the ground. Those that nobody knows anything of count as high as the others. */
export function floor(x: number, z: number): number {
  const u = (x - x0!) / square!, v = (z - z0!) / square!, i = Math.floor(u), j = Math.floor(v), s = u - i, t = v - j
  if (at(Math.floor(u + 0.5), Math.floor(v + 0.5)) === 0) return NOWHERE
  let sum = 0, all = 0
  for (let k = 0; k < 4; k++) {
    const h = at(i + (k & 1), j + (k >> 1)), w = (k & 1 ? s : 1 - s) * (k >> 1 ? t : 1 - t)
    if (h > 0) { sum += ((h >> 1) - 1) * w; all += w }
  }
  return low! + (unit! * sum) / all
}
const at = (i: number, j: number) => (i < 0 || j < 0 || i >= wide! || j >= deep! ? 0 : ground[j * wide! + i]!)
const clear = (x: number, z: number) => (at(Math.floor((x - x0!) / square! + 0.5), Math.floor((z - z0!) / square! + 0.5)) & 1) === 1
export const world: World = {
  floor,
  inside: (x, z, r) => clear(x, z) && clear(x - r, z) && clear(x + r, z) && clear(x, z - r) && clear(x, z + r),
}
