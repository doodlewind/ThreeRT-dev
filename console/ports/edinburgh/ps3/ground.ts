// What walk/district.ts knows, from the files of cook/ground.mjs, and the light
// of cook/field.py where things move.
import * as host from 'node:wasi'
import { courtFloor } from '../walk/close-grade.ts'
import { lampCount, lights, now } from './look.ts'

const WIDTH = 1984, HEIGHT = 1120, OX = -64, OY = 295, SCALE = 16
const mask = new Uint8Array((WIDTH * HEIGHT) / 8)
const heights = new Uint16Array(WIDTH * HEIGHT)
/** x, y, z, range, candela and bank of every lamp. */
export const places = new Float32Array(lampCount * 6)
host.load('district.bin', mask)
host.load('heights.bin', heights)
host.load('lamps.bin', places)

const clear = (x: number, y: number) => {
  const i = Math.floor((x - OX) * SCALE + 0.5), j = Math.floor((y - OY) * SCALE + 0.5)
  if (i < 0 || j < 0 || i >= WIDTH || j >= HEIGHT) return false
  const k = j * WIDTH + i
  return (mask[k >> 3]! & (1 << (k & 7))) !== 0
}
export const street = {
  clear,
  inside: (x: number, y: number, r: number) =>
    clear(x, y) && clear(x - r, y) && clear(x + r, y) && clear(x, y - r) && clear(x, y + r),
  elevation(x: number, y: number) {
    const floor = courtFloor(x, y)
    if (floor !== undefined) return floor
    const u = (x - OX) * SCALE, v = (y - OY) * SCALE
    const i = Math.floor(u), j = Math.floor(v)
    if (i < 0 || j < 0 || i >= WIDTH - 1 || j >= HEIGHT - 1) return 0
    const k = j * WIDTH + i
    const a = heights[k]!, b = heights[k + 1]!, c = heights[k + WIDTH]!, d = heights[k + WIDTH + 1]!
    const h = a || b || c || d
    if (!h) return 0
    const s = u - i, t = v - j
    const low = (a || h) + ((b || h) - (a || h)) * s
    const high = (c || h) + ((d || h) - (c || h)) * s
    return 70 + 0.001 * (low + (high - low) * t)
  },
}

const W = 248, H = 140, RECORD = 12
const field = new Uint8Array(W * H * RECORD)
host.load('field.bin', field)
const root = 1 / 255
const mean = new Float32Array(6), seen = new Float32Array(lampCount)

/** Writes o[4] to o[6] of shaders/moving.cg for a body at x, y, z. */
export function illuminate(x: number, y: number, z: number, out: Float32Array, at: number) {
  const u = Math.min(W - 1.001, Math.max(0, (x - OX) * 2)), v = Math.min(H - 1.001, Math.max(0, (y - OY) * 2))
  const i = Math.floor(u), j = Math.floor(v), s = u - i, t = v - j
  mean.fill(0)
  seen.fill(0)
  for (let k = 0; k < 4; k++) {
    const w = ((k & 1) !== 0 ? s : 1 - s) * (k > 1 ? t : 1 - t)
    const p = ((j + (k >> 1)) * W + i + (k & 1)) * RECORD
    for (let c = 0; c < 6; c++) mean[c] = mean[c]! + field[p + c]! * w * root
    for (let c = 6; c < 12; c += 2) {
      const lamp = field[p + c]!
      seen[lamp] = seen[lamp]! + field[p + c + 1]! * w * root
    }
  }
  const one = mean[2]!, two = mean[3]!, circuit = mean[4]!, hand = mean[5]!
  // The two strongest lamps shine from where they are, the rest from all around.
  let first = -1, second = -1, most = 0, next = 0, rest = 0
  for (let k = 0; k < lampCount; k++) {
    if (seen[k]! < 0.004 || lights[k * 8 + 4]! <= 0) continue
    const dx = places[k * 6]! - x, dy = places[k * 6 + 1]! - y, dz = places[k * 6 + 2]! - z - 1
    const range2 = places[k * 6 + 3]! * places[k * 6 + 3]!, d2 = dx * dx + dy * dy + dz * dz
    const edge = 1 - (d2 * d2) / (range2 * range2)
    if (edge <= 0) continue
    // Power over pi, as bulb() divides by the square of the distance.
    const power = lights[k * 8 + 4]! * range2 * edge * edge * seen[k]!
    seen[k] = power
    const e = power / (d2 + 0.2)
    if (e > most) {
      rest += next
      second = first
      next = most
      first = k
      most = e
    } else if (e > next) {
      rest += next
      second = k
      next = e
    } else rest += e
  }
  // The second gives way as the third comes up to it, so they trade places unseen.
  out[at] = mean[0]! * mean[0]!
  out[at + 1] = mean[1]! * mean[1]!
  out[at + 2] = 0.5 * (one * one * (1 - now.late) + two * two * now.late)
  out[at + 3] = 6.25 * (now.street * circuit * circuit + now.manual * hand * hand) + rest * 0.3
  for (let k = 0; k < 2; k++) {
    const lamp = k === 0 ? first : second, to = at + 4 + k * 4
    if (lamp < 0) {
      out[to] = x
      out[to + 1] = y
      out[to + 2] = z + 50
      out[to + 3] = 0
      continue
    }
    for (let c = 0; c < 3; c++) out[to + c] = places[lamp * 6 + c]!
    out[to + 3] = seen[lamp]!
  }
}
