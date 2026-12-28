// The words over the picture: words.py has laid them out for the display and for this device's buttons, and here is when they
// show. A line at first, and behind a button of its own a page that has a plan and what the game says too. A renderer gets them
// as quads (console/ps3/native/scene.h).
import type { Picture } from '../../../packages/three/src/prepare/play.ts'

/** Numbers of a quad: its place and size in a space of 1280 by 720, two corners in the picture of the letters, and red, green,
 *  blue and how much of it. */
const QUAD = 12
/** Quads at a time, and letters of what a game says: words.py. */
const MOST = 480, SAID = 64
/** Seconds of the first line, and in which it comes and goes. */
const LINE = 12, COMES = 0.8, GOES = 1.5
/** The first of the letters, how many there are, and numbers of one: its box from where it stands, its corners in the picture, and
 *  how far it is to the next. */
const FIRST = 32, LETTERS = 95, LETTER = 9

/** `next` gives the next numbers of words.bin. `draw` gets the quads. */
export function written(next: (n: number) => Float32Array, draw: (quads: Float32Array) => void) {
  const [line, page, sayX, sayY, alongX, alongZ, zeroX, zeroZ, left, top, right, bottom] = next(12) as unknown as number[]
  const dot = next(4), inks = next(9), letters = next(LETTER * LETTERS), first = next(QUAD * line!), all = next(QUAD * page!)
  const quads = new Float32Array(QUAD * MOST)
  let shown = 0, open = false, count = 0
  function put(x: number, y: number, w: number, h: number, from: Float32Array, at: number, ink: number, much: number) {
    const q = QUAD * count++
    quads[q] = x; quads[q + 1] = y; quads[q + 2] = w; quads[q + 3] = h
    for (let k = 0; k < 4; k++) quads[q + 4 + k] = from[at + k]!
    for (let k = 0; k < 3; k++) quads[q + 8 + k] = inks[3 * ink + k]!
    quads[q + 11] = much
  }
  function say(text: string) {
    let x = sayX!
    for (let i = 0; i < text.length && i < SAID; i++) {
      const code = text.charCodeAt(i) - FIRST
      if (code < 0 || code >= LETTERS) continue
      const l = LETTER * code
      if (code > 0) put(x + letters[l]!, sayY! + letters[l + 1]!, letters[l + 2]!, letters[l + 3]!, letters, l + 4, 0, 1)
      x += letters[l + 8]!
    }
  }
  /** Where the eye is on the plan, and where it looks. */
  function mark({ eye, yaw }: Picture) {
    const x = zeroX! + eye.x * alongX!, y = zeroZ! + eye.z * alongZ!, spot = (r: number, ahead: number, ink: number, much: number) => put(x + ahead * Math.cos(yaw) - r, y + ahead * Math.sin(yaw) - r, 2 * r, 2 * r, dot, 0, ink, much)
    if (x < left! || y < top! || x > right! || y > bottom!) return
    for (let k = 1; k < 7; k++) spot(3.4 - 0.4 * k, 5 * k, 1, 1 - 0.12 * k)
    spot(8, 0, 2, 1)
    spot(6, 0, 1, 1)
  }
  return {
    /** The page comes, or goes. Whoever has seen it needs no line. */
    turn() {
      open = !open
      shown = LINE
    },
    show(picture: Picture, dt: number) {
      count = 0
      if (open) {
        quads.set(all)
        count = page!
        mark(picture)
        if (picture.says !== undefined) say(picture.says)
      } else if (shown < LINE) {
        const much = Math.max(0, Math.min(1, shown / COMES, (LINE - shown) / GOES))
        quads.set(first)
        count = line!
        for (let i = 0; i < count; i++) quads[QUAD * i + 11] = much * first[QUAD * i + 11]!
        shown += dt
      }
      draw(quads.subarray(0, QUAD * count))
    },
  }
}
