// A line of text over the picture for what the player just did, as the game's notices.
import * as host from 'node:wasi'
// The letters are in one picture, 16 by 6 cells from the space on (cook.py), each as wide as `advance` says of its cell.
import letters from '@baked/letters.json'
const quads = new Float32Array(12 * 256)
let count = 0, text = '', left = 0
function write(line: string, x: number, y: number, size: number, alpha: number) {
  for (const c of line) {
    const i = c.charCodeAt(0) - 32
    if (i < 0 || i > 95 || count === 256) { x += size * 0.3; continue }
    const w = letters.advance[i]!, u = (i % 16) / 16, t = (i >> 4) / 8
    quads.set([x - size * 0.1, y, size, size, u, t, u + 1 / 16, t + 1 / 8, 0.95, 0.93, 0.88, alpha], count++ * 12)
    x += size * w
  }
}
const wide = (line: string, size: number) => [...line].reduce((n, c) => n + (letters.advance[c.charCodeAt(0) - 32] ?? 0.3), 0) * size
export function notice(line: string) {
  text = line
  left = 2.6
}
export function hud(dt: number, v: any, paused: boolean, dark: number, lacking: number) {
  count = 0
  // The last cell of the letters is all white (cook.py).
  if (dark > 0) quads.set([0, 0, 1280, 720, 15.4 / 16, 7.4 / 8, 15.6 / 16, 7.6 / 8, 0.012, 0.014, 0.018, dark], count++ * 12)
  if (lacking > 0) {
    write('Endless Road', 640 - wide('Endless Road', 54) / 2, 318, 54, 1)
    quads.set([640 - 110, 408, 220 * (1 - Math.min(1, lacking / 700)), 2, 15.4 / 16, 7.4 / 8, 15.6 / 16, 7.6 / 8, 0.9, 0.86, 0.78, 0.8], count++ * 12)
  }
  left = Math.max(0, left - dt)
  const line = paused ? 'Paused' : text, alpha = paused ? 1 : Math.min(1, left * 2)
  if (alpha > 0) write(line, 640 - wide(line, 34) / 2, 628, 34, alpha)
  host.submit(5, quads, count)
}
