// The air between the eye and everything, for ../shaders/air.cg: a haze of one colour that is brighter around the sun, and as
// thick as the game says for each height.
import { params, SUN, AIR, NEAR, VEIL } from './params.ts'

export interface Air {
  /** Of the haze, and how much brighter it is right before the sun. */
  colour: ArrayLike<number>
  glow: number
  /** How narrow the glow is: 0 for a wide one, 1 for one of a few degrees. */
  narrow: number
  /** How much of the light a metre takes on the way from the eye to a height `up` over it, as exp(-k * metres): everywhere,
   *  around the sun beside that, and what near things (../shaders/air.cg, AIR_CLEARS) have less of both. */
  thick(up: number): ArrayLike<number>
  /** The same right around the eye. */
  here: number
}
const unit = Math.LOG2E
export function air(a: Air, base: number) {
  params[AIR] = a.narrow
  for (let k = 0; k < 3; k++) params[AIR + 4 + k] = a.colour[k]!
  params[AIR + 7] = a.glow
  // A table for the vertices, by the height of what one looks at, in powers of two a metre.
  for (let i = 0; i < 17; i++) {
    const u = (i - 8) / 8, up = Math.abs(u) === 1 ? u * 1e5 : 300 * u / (1 - Math.abs(u)), k = a.thick(up)
    params[VEIL + i * 4] = -unit * k[0]!
    params[VEIL + i * 4 + 1] = -unit * k[1]!
    params[VEIL + i * 4 + 2] = unit * k[2]!
    params[VEIL + i * 4 + 3] = unit * k[3]!
  }
  for (let k = 0; k < 3; k++) params[NEAR + k] = a.colour[k]! * (base + a.glow * 0.05)
  params[NEAR + 3] = a.here
}
