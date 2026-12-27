// A walk through a prepared scene: the camera follows the app's route while its hours pass, until somebody takes a stick.
// The same file runs on every console. tsn compiles it to C, and all it knows of the machine is in console/ps3/aot/host.ts:
// numbers for a frame come in, records for the renderer go out (console/ps3/native/scene.h). An app that wants more than a
// walk brings a script of its own in place of this one.
//
// Left stick: walk. Right stick: look around. Cross: back on the route. Left and right: an hour earlier or later.
// R1: twice as fast.
import * as host from 'node:wasi'

const words = new Float32Array(host.size('walk.bin') >> 2)
host.load('walk.bin', words)
/** Takes the next numbers of the file (dress.py, `walk`). */
let read = 0
const take = (n: number) => words.subarray(read, (read += n))
const [moments, places, step, speed, ahead, lift, fov, from, to, air, band, square, x0, z0, wide, deep] = take(16) as unknown as number[]
const inside = take(12), times = take(moments!), haze = take(3 * moments!), zenith = take(3 * moments!), horizon = take(3 * moments!)
const route = take(3 * places!), ground = take(wide! * deep!)
/** The eye over the ground of a walk by hand, and metres a second of it. */
const EYE = 1.65, PACE = 3

const text = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)))
const names = ['p_moments', 'p_haze', 'p_zenith', 'p_horizon', 'p_up', 'p_air', 'p_band']
host.submit(0, text(names.join('\0') + '\0\0'), 0)
const view = new Float32Array(40), params = new Float32Array(names.length * 4)

/** A direction of the world along the axes of the file. */
const turn = (x: number, y: number, z: number, out: Float32Array, at: number) => {
  for (let k = 0; k < 3; k++) out[at + k] = inside[k]! * x + inside[k + 3]! * y + inside[k + 6]! * z
}
const up = new Float32Array(3)
turn(0, 1, 0, up, 0)
params.set(up, 16)
params[20] = air!
params[24] = band!

/** The ground of a square, or below everything where nobody can stand. */
const NONE = -1e6
const height = (i: number, j: number) => (i < 0 || j < 0 || i >= wide! || j >= deep! ? NONE : ground[j * wide! + i]!)
/** Between the middles of squares. Squares without ground count as high as the others. */
function floor(x: number, z: number): number {
  const u = (x - x0!) / square! - 0.5, v = (z - z0!) / square! - 0.5, i = Math.floor(u), j = Math.floor(v), s = u - i, t = v - j
  if (height(Math.floor(u + 0.5), Math.floor(v + 0.5)) === NONE) return NONE
  let sum = 0, all = 0
  for (let k = 0; k < 4; k++) {
    const h = height(i + (k & 1), j + (k >> 1)), w = (k & 1 ? s : 1 - s) * (k >> 1 ? t : 1 - t)
    if (h !== NONE) { sum += h * w; all += w }
  }
  return all > 0 ? sum / all : NONE
}
/** A place of the route, metres from its start. */
const along = (metres: number, out: Float32Array) => {
  const n = places!, at = metres / step! - Math.floor(metres / step! / n) * n, i = Math.floor(at) % n, j = (i + 1) % n, t = at - Math.floor(at)
  for (let k = 0; k < 3; k++) out[k] = route[3 * i + k]! * (1 - t) + route[3 * j + k]! * t
}

const eye = new Float32Array(3), next = new Float32Array(3), long = places! * step!
let gone = 0, free = false, yaw = 0, pitch = 0, shift = 0, held = 0
host.frame((dt: number, buttons: number, lx: number, ly: number, rx: number, ry: number) => {
  const pressed = buttons & ~held
  held = buttons
  if (pressed & 0x4000) free = false
  if (pressed & 0x0020) shift += 1
  if (pressed & 0x0080) shift -= 1
  if (!free && Math.abs(lx) + Math.abs(ly) + Math.abs(rx) + Math.abs(ry) > 0.25) free = true
  if (!free) {
    gone = (gone + dt * speed!) % long
    along(gone, eye)
    along(gone + ahead!, next)
    const x = next[0]! - eye[0]!, y = next[1]! + lift! - eye[1]!, z = next[2]! - eye[2]!
    yaw = Math.atan2(z, x)
    pitch = Math.atan2(y, Math.sqrt(x * x + z * z))
  } else {
    yaw += rx * 2.2 * dt
    pitch = Math.min(1.2, Math.max(-1.2, pitch - ry * 1.6 * dt))
    const c = Math.cos(yaw), s = Math.sin(yaw), pace = PACE * dt * (buttons & 0x0800 ? 2 : 1)
    const x = (-ly * c - lx * s) * pace, z = (-ly * s + lx * c) * pace
    // Along a wall rather than not at all.
    if (floor(eye[0]! + x, eye[2]! + z) !== NONE) { eye[0]! += x; eye[2]! += z }
    else if (floor(eye[0]! + x, eye[2]!) !== NONE) eye[0]! += x
    else if (floor(eye[0]!, eye[2]! + z) !== NONE) eye[2]! += z
    const h = floor(eye[0]!, eye[2]!)
    if (h !== NONE) eye[1]! += (h + EYE - eye[1]!) * Math.min(1, dt * 8)
  }
  const c = Math.cos(yaw), s = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch)
  turn(-s, 0, c, view, 0)
  turn(-sp * c, cp, -sp * s, view, 3)
  turn(cp * c, sp, cp * s, view, 6)
  turn(eye[0]!, eye[1]!, eye[2]!, view, 9)
  for (let k = 0; k < 3; k++) view[9 + k]! += inside[9 + k]!

  // Between which moments it is, and how much each counts.
  const span = times[moments! - 1]! - times[0]! || 1, hour = from! + (to! - from!) * (gone / long) + shift
  const now = Math.min(times[moments! - 1]!, Math.max(times[0]!, times[0]! + (((hour - times[0]!) % span) + span) % span))
  params.fill(0, 0, 16)
  for (let i = 0; i < moments!; i++) {
    const a = i ? times[i - 1]! : now, b = times[i]!, c = i < moments! - 1 ? times[i + 1]! : now
    const w = now < b ? (now > a ? (now - a) / (b - a) : 0) : now < c ? 1 - (now - b) / (c - b) : now === b ? 1 : 0
    params[i] = w
    for (let k = 0; k < 3; k++) {
      params[4 + k]! += haze[3 * i + k]! * w
      params[8 + k]! += zenith[3 * i + k]! * w
      params[12 + k]! += horizon[3 * i + k]! * w
    }
  }
  // fov, near, far, detail; no sun that casts shadows; the first pass; no mirror; the scene, 31 ms for a picture; the lens; up.
  view.set([fov!, 0.1, 1200, 1, 0, 1, 0, 0, 1, 1, 1, 1, 0, 1, 0, 0, 1, 0, 31, 0, 0, 0.03, 1, 0, up[0]!, up[1]!, up[2]!, 0], 12)
  host.submit(1, view, 1)
  host.submit(2, params, names.length)
})
