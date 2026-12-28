// The page behind Select, and a line of help when the walk starts. Quads of the
// atlas cook/hud.py made, in a space of 1280 by 720.
import * as host from 'node:wasi'
import type { Moment } from '../walk/relight.ts'

const MOST = 480, SIZE = 512, SCALE = 1 / 1.5
const quads = new Float32Array(MOST * 12)
const table = new Float32Array(3 * 95 * 7)
host.load('hud.bin', table)
let count = 0, help = 12, wasOpen = false

type Ink = [number, number, number]
const INK: Ink = [0.05, 0.053, 0.06], STONE: Ink = [0.95, 0.925, 0.88], MUTED: Ink = [0.6, 0.59, 0.56], LAMP: Ink = [0.92, 0.72, 0.46], LINE: Ink = [0.24, 0.24, 0.25]
const PLAIN = 0, BOLD = 1, TITLE = 2

function quad(x: number, y: number, w: number, h: number, u: number, v: number, uw: number, vh: number, ink: Ink, a: number) {
  if (count === MOST) return
  const at = count++ * 12
  quads[at] = x
  quads[at + 1] = y
  quads[at + 2] = w
  quads[at + 3] = h
  quads[at + 4] = u / SIZE
  quads[at + 5] = v / SIZE
  quads[at + 6] = (u + uw) / SIZE
  quads[at + 7] = (v + vh) / SIZE
  quads[at + 8] = ink[0]
  quads[at + 9] = ink[1]
  quads[at + 10] = ink[2]
  quads[at + 11] = a
}
const box = (x: number, y: number, w: number, h: number, ink: Ink, a: number) => quad(x, y, w, h, SIZE - 30, SIZE - 46, 3, 3, ink, a)
const dot = (x: number, y: number, r: number, ink: Ink, a: number) => quad(x - r, y - r, 2 * r, 2 * r, SIZE - 32, SIZE - 32, 32, 32, ink, a)
/** Returns where the next letter would stand. */
function text(s: string, x: number, y: number, ink: Ink, a: number, font = PLAIN) {
  for (let i = 0; i < s.length; i++) {
    const k = (font * 95 + s.charCodeAt(i) - 32) * 7
    if (table[k + 2]! > 2) quad(x + table[k + 4]! * SCALE, y + table[k + 5]! * SCALE, table[k + 2]! * SCALE, table[k + 3]! * SCALE,
      table[k]!, table[k + 1]!, table[k + 2]!, table[k + 3]!, ink, a)
    x += table[k + 6]! * SCALE
  }
  return x
}

const keys: [string, string][] = [
  ['Left stick', 'Walk'], ['R2', 'Run'], ['Right stick', 'Look around'], ['Up / Down', 'Zoom'],
  ['Left / Right', 'Previous or next place'], ['Cross', 'Guided walk'], ['Circle', 'Turn the camera forward'], ['Square', 'Change the weather'],
  ['Triangle', 'Day or night'], ['L1', 'Street lamps'], ['Start', 'Stop the clock'], ['R1 + Triangle', 'Six moods'], ['R1 + Circle', 'Call a car'],
]
const stops = [[-43.58, 316.18], [-32.64, 302.67], [-21.17, 308.19], [-30.52, 323.37], [51.88, 333.01], [-42.4, 315.97], [44.91, 311.2], [-45.26, 326.58]]
const two = (n: number) => (n < 10 ? '0' : '') + n

export function draw(open: boolean, s: Moment, body: { x: number; y: number; yaw: number }, view: { yaw: number }, tour: number, paused: boolean, dt: number) {
  count = 0
  if (open) page(s, body, view, tour, paused)
  else if (help > 0) {
    const a = Math.min(1, help / 1.5, (12 - help) / 0.8)
    if (wasOpen) help = 0
    help -= dt
    let x = text('Cross', 48, 676, LAMP, a, BOLD)
    x = text('Guided walk', x + 8, 676, STONE, a)
    x = text('Select', x + 28, 676, LAMP, a, BOLD)
    text('Controls and map', x + 8, 676, STONE, a)
  }
  wasOpen = open
  host.submit(5, quads, count)
}
function page(s: Moment, body: { x: number; y: number; yaw: number }, view: { yaw: number }, tour: number, paused: boolean) {
  box(0, 0, 1280, 720, INK, 0.86)
  text('EdinburghRT', 88, 112, STONE, 1, TITLE)
  text('After the Rain', 88, 142, LAMP, 1)
  box(88, 166, 1104, 1, LINE, 1)
  for (let i = 0; i < keys.length; i++) {
    const y = 206 + i * 33
    text(keys[i]![0], 88, y, LAMP, 1, BOLD)
    text(keys[i]![1], 236, y, STONE, 1)
  }
  // The plan: three atlas pixels a metre, north up.
  const X = 610, Y = 190, K = 582 / 372
  quad(X, Y, 372 * K, 210 * K, 0, SIZE - 210, 372, 210, [1, 1, 1], 1)
  const px = (x: number) => X + (x + 64) * 3 * K, py = (y: number) => Y + (365 - y) * 3 * K
  for (let i = 0; i < stops.length; i++) dot(px(stops[i]![0]!), py(stops[i]![1]!), 4, STONE, 0.9)
  const x = px(body.x), y = py(body.y)
  if (x > X && y > Y && x < X + 372 * K && y < Y + 210 * K) {
    for (let k = 1; k < 7; k++) dot(x + Math.cos(view.yaw) * k * 5, y - Math.sin(view.yaw) * k * 5, 3.4 - k * 0.4, LAMP, 1 - k * 0.12)
    dot(x, y, 8, INK, 1)
    dot(x, y, 6, LAMP, 1)
  }
  const minutes = Math.floor(s.hour * 60 + 0.5)
  const sky = s.rain > 0.08 ? 'Shower' : s.wet > 0.2 ? 'After the rain' : (s.cover ?? 0) > 0.6 ? 'Overcast' : 'Clear'
  const mode = paused ? 'Clock stopped' : tour >= 0 ? 'Guided walk' : ''
  const next = text(two(Math.floor(minutes / 60)) + ':' + two(minutes % 60), X, 552, STONE, 1, BOLD)
  text(sky, next + 18, 552, STONE, 1)
  if (mode) text(mode, X + 420, 552, LAMP, 1)
  text('Made with ThreeRT. Compiled by tsn. Drawn by the RSX.', 88, 664, MUTED, 1)
}
