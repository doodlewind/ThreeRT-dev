// How far the eye opens for a picture: what ThreeRT's exposure meter does in a browser (packages/three/src/hybrid/scene/exposure.ts), for
// a renderer whose light is gone once a picture is on the film. From that it hands back a few pixels, and says which picture
// they are of, since a GPU is always some pictures behind.
import * as host from 'node:wasi'
import { filmed } from '../../../packages/three/src/prepare/film.ts'

/** `SCENE_GLANCE` and `SCENE_GLANCED` of console/ps3/native/scene.h. */
const GLANCE = 0, GLANCED = 1, WIDE = 32, HIGH = 18
/** So many pictures are known by what they were shown with: more than any GPU is behind. */
const LATE = 16
/** They are numbered from 1 to this, over and over. */
const ROUND = 4096
/** Pictures after a cut that find their light at once. */
const AT_ONCE = 3

/** `like`: the mean that a picture should have, the least and the most that its light is multiplied with, all three as logarithms, and
 *  the seconds for half of the way to a brighter picture and to a darker one. */
export function eye(like: Float32Array) {
  const cells = new Uint8Array(4 * WIDE * HIGH), of = new Float32Array(1), weights = new Float32Array(WIDE * HIGH), opened = new Float32Array(LATE)
  let all = 0, stops = 0, number = 0, known = 0
  for (let i = 0; i < weights.length; i++) {
    const x = ((i % WIDE) + 0.5) / WIDE - 0.5, y = (Math.floor(i / WIDE) + 0.5) / HIGH - 0.5
    // The middle counts most.
    weights[i] = Math.exp(-9 * (x * x + y * y)) + 0.17
    all += weights[i]!
  }
  /** The logarithm of the light behind each grey of the display. */
  const behind = new Float32Array(256)
  for (let n = 0; n < 256; n++) {
    let low = -20, high = 8
    for (let k = 0; k < 24; k++) {
      const middle = (low + high) / 2, light = 2 ** middle
      if (filmed([light, light, light])[1] < Math.min(0.995, n / 255)) low = middle
      else high = middle
    }
    behind[n] = low
  }
  return {
    /** The number of the picture that comes next, for its renderer. */
    get number() { return number },
    /** Once for each picture, `dt` seconds after the last one: what its light is multiplied with. `cut`: it shows another place.
     *  A picture that no time leads to finds its light at once too. */
    open(dt: number, cut: boolean): number {
      number = number % ROUND + 1
      known = cut ? 1 : Math.min(known + 1, ROUND)
      if (host.receive(GLANCE, cells) > 0 && host.receive(GLANCED, of) > 0) {
        const shown = of[0]!, late = (number - shown + ROUND) % ROUND
        // What is before the cut is of no use, and neither is a picture that nobody remembers. 0 is none at all.
        if (shown > 0 && late < Math.min(LATE, known)) {
          const having = opened[shown % LATE]!
          let sum = 0
          for (let i = 0; i < weights.length; i++) {
            const grey = 0.2126 * cells[4 * i + 1]! + 0.7152 * cells[4 * i + 2]! + 0.0722 * cells[4 * i + 3]!
            // A lamp is far brighter than what it lights, and the sky than a street: neither decides alone.
            sum += weights[i]! * Math.min(3, Math.max(-10, behind[Math.floor(grey + 0.5)]! - having))
          }
          const goal = Math.min(like[2]!, Math.max(like[1]!, like[0]! - sum / all))
          stops = dt === 0 || known - late <= AT_ONCE ? goal : stops + (goal - stops) * (1 - 2 ** (-dt / (goal > stops ? like[3]! : like[4]!)))
        }
      }
      opened[number % LATE] = stops
      return 2 ** stops
    },
  }
}
