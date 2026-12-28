// What a console's pad says, as a game has it.
import { type Pad } from '../../../packages/three/src/prepare/play.ts'

/** Its bits (console/ps3/native/host.h) in the order of BUTTONS. */
const BITS = [0x4000, 0x2000, 0x8000, 0x1000, 0x400, 0x800, 0x100, 0x200, 1, 8, 2, 4, 0x10, 0x40, 0x80, 0x20]
/** The buttons that are held, as a standard pad counts them. */
export function buttons(bits: number): number {
  let held = 0
  for (let k = 0; k < BITS.length; k++) if (bits & BITS[k]!) held |= 1 << k
  return held
}
/** One that knows what was held before. */
export function hand() {
  const pad: Pad = { move: { x: 0, y: 0 }, look: { x: 0, y: 0 }, held: 0, pressed: 0 }
  return (held: number, lx: number, ly: number, rx: number, ry: number): Pad => {
    pad.pressed = held & ~pad.held
    pad.held = held
    pad.move.x = lx
    pad.move.y = ly
    pad.look.x = rx
    pad.look.y = ry
    return pad
  }
}
