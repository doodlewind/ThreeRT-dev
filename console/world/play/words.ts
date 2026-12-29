// Text and plain rectangles over the picture, 1280 by 720 of them whatever the screen has.
import letters from '@baked/letters.json'
import * as host from './host.ts'
// The letters are in one picture, 16 by 8 cells from the space on (../pack/scene.py), each as wide as `advance` says of its cell.
const quads = new Float32Array(12 * 256)
let count = 0
export function write(line: string, x: number, y: number, size: number, alpha: number) {
  for (const c of line) {
    const i = c.charCodeAt(0) - 32
    if (i < 0 || i > 95 || count === 256) { x += size * 0.3; continue }
    const u = (i % 16) / 16, t = (i >> 4) / 8
    quads.set([x - size * 0.1, y, size, size, u, t, u + 1 / 16, t + 1 / 8, 0.95, 0.93, 0.88, alpha], count++ * 12)
    x += size * letters.advance[i]!
  }
}
export const wide = (line: string, size: number) => [...line].reduce((n, c) => n + (letters.advance[c.charCodeAt(0) - 32] ?? 0.3), 0) * size
/** The last cell of the letters is all white. */
export function fill(x: number, y: number, w: number, h: number, r: number, g: number, b: number, alpha: number) {
  if (count < 256) quads.set([x, y, w, h, 15.4 / 16, 7.4 / 8, 15.6 / 16, 7.6 / 8, r, g, b, alpha], count++ * 12)
}
export const centred = (line: string, y: number, size: number, alpha: number) => write(line, 640 - wide(line, size) / 2, y, size, alpha)
export function send() {
  host.submit(host.QUADS, quads, count)
  count = 0
}
