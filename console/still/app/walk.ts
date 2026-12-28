// A walk through a prepared scene: the camera follows the app's route while its hours pass, until somebody takes a stick.
// What goes its way by itself comes along in the light of where it is.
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
const names = ['p_moments', 'p_haze', 'p_zenith', 'p_horizon', 'p_up', 'p_air', 'p_band', 'p_sun']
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

// What moves (bodies.py, `script`).
const size = Math.max(0, host.size('movers.bin')), numbers = new Float32Array(size >> 2)
if (size) host.load('movers.bin', numbers)
let told = 0
const tell = (n: number) => numbers.subarray(told, (told += n))
const [kinds = 0, squares = 1, ax = 0, az = 0, along0 = 0, across0 = 0, , most = 0] = size ? (tell(8) as unknown as number[]) : []
/** At each moment: what the sun is worth, and where it is in the world. */
const suns = tell(6 * moments!), movers = tell(8 * kinds)
const lines: Float32Array[] = []
let count = 0
for (let m = 0; m < kinds; m++) { lines.push(tell(3 * movers[8 * m + 6]!)); count += movers[8 * m + 3]! }
/** For each square and moment: what a white surface sends back that faces +x, -x, +y, -y, +z and -z, each in red, green and
 *  blue, how much of the sun is seen, and how open the sky is. */
const LIGHT = 20, light = new Uint8Array(kinds ? LIGHT * along0 * across0 * moments! : 0)
if (kinds) {
  host.load('air.bin', light)
  const names = new Uint8Array(host.size('models.bin'))
  host.load('models.bin', names)
  host.submit(6, names, 0)
}
/** Numbers of a node: which model, then its matrix by rows, then the four values of materials.ts, `node0` to `node3`. */
const NODE = 32, nodes = new Float32Array(NODE * count), got = new Float32Array(LIGHT)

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

/** The light over a place of the ground at the moments whose weights are in `params`, into `got`. */
function gather(x: number, z: number) {
  const u = Math.min(along0 - 1, Math.max(0, (x - ax) / squares - 0.5)), v = Math.min(across0 - 1, Math.max(0, (z - az) / squares - 0.5)), i = Math.floor(u), j = Math.floor(v), s = u - i, t = v - j
  got.fill(0)
  for (let m = 0; m < moments!; m++) {
    const now = params[m]!
    if (now <= 0) continue
    for (let k = 0; k < 4; k++) {
      const w = now * (k & 1 ? s : 1 - s) * (k >> 1 ? t : 1 - t)
      // The last square has none after it.
      if (w <= 0) continue
      const from = LIGHT * (((j + (k >> 1)) * along0 + i + (k & 1)) * moments! + m)
      for (let n = 0; n < LIGHT; n++) { const root = light[from + n]! / 255; got[n]! += w * root * root }
    }
  }
}
const spot = new Float32Array(3), front = new Float32Array(3), back = new Float32Array(3), axes = new Float32Array(9), sun = new Float32Array(3)
/** A place of the line of a mover. An open one is as long as from its first place to its last. */
const go = (line: Float32Array, places: number, open: boolean, at: number, out: Float32Array) => {
  const n = open ? Math.min(places - 1.001, Math.max(0, at)) : at - Math.floor(at / places) * places, i = Math.floor(n), j = (i + 1) % places, t = n - i
  for (let k = 0; k < 3; k++) out[k] = line[3 * i + k]! * (1 - t) + line[3 * j + k]! * t
}
/** Where everything is after so many seconds, and in what light. */
function move(time: number) {
  sun.fill(0)
  for (let m = 0; m < moments!; m++) for (let k = 0; k < 3; k++) {
    params[28 + k]! += params[m]! * suns[6 * m + k]!
    sun[k]! += params[m]! * suns[6 * m + 3 + k]!
  }
  const bright = 1 / Math.max(1e-6, Math.sqrt(sun[0]! * sun[0]! + sun[1]! * sun[1]! + sun[2]! * sun[2]!))
  let n = 0
  for (let m = 0; m < kinds; m++) {
    const [model, poses, seconds, many, pace, apart, places, open] = movers.subarray(8 * m, 8 * m + 8) as unknown as number[]
    const line = lines[m]!, steps = open ? places! - 1 : places!
    for (let i = 0; i < many!; i++, n += NODE) {
      const far = (time * pace!) / apart! + (i * steps) / many!, at = far - Math.floor(far / steps) * steps
      go(line, places!, open! > 0, at, spot)
      // Which way it looks: from a metre behind it to a metre before.
      go(line, places!, open! > 0, at + 1 / apart!, front)
      go(line, places!, open! > 0, at - 1 / apart!, back)
      let x = front[0]! - back[0]!, y = front[1]! - back[1]!, z = front[2]! - back[2]!
      const long = 1 / Math.max(1e-6, Math.sqrt(x * x + y * y + z * z))
      x *= long; y *= long; z *= long
      // Its x is level, z leads, and y is up from both.
      const flat = 1 / Math.max(1e-6, Math.sqrt(x * x + z * z))
      axes[0] = z * flat; axes[1] = 0; axes[2] = -x * flat
      axes[3] = y * axes[2]!; axes[4] = z * axes[0]! - x * axes[2]!; axes[5] = -y * axes[0]!
      axes[6] = x; axes[7] = y; axes[8] = z
      const phase = seconds! > 0 ? time / seconds! + i * 0.37 : 0
      nodes[n] = model! + (poses! > 1 ? Math.floor((phase - Math.floor(phase)) * poses!) % poses! : 0)
      nodes[n + 1] = -1
      gather(spot[0]!, spot[2]!)
      for (let a = 0; a < 3; a++) {
        // Columns of its matrix, along the axes of the file.
        turn(axes[3 * a]!, axes[3 * a + 1]!, axes[3 * a + 2]!, front, 0)
        for (let k = 0; k < 3; k++) nodes[n + 4 + 4 * k + a] = front[k]!
      }
      turn(spot[0]!, spot[1]!, spot[2]!, front, 0)
      for (let k = 0; k < 3; k++) nodes[n + 7 + 4 * k] = front[k]! + inside[9 + k]!
      for (let c = 0; c < 3; c++) {
        // A mean, and how it changes along each axis of the world: then along its own.
        const dx = (got[c]! - got[3 + c]!) / 2, dy = (got[6 + c]! - got[9 + c]!) / 2, dz = (got[12 + c]! - got[15 + c]!) / 2
        for (let a = 0; a < 3; a++) nodes[n + 16 + 4 * c + a] = most * (dx * axes[3 * a]! + dy * axes[3 * a + 1]! + dz * axes[3 * a + 2]!)
        nodes[n + 19 + 4 * c] = (most * (got[c]! + got[3 + c]! + got[6 + c]! + got[9 + c]! + got[12 + c]! + got[15 + c]!)) / 6
      }
      for (let a = 0; a < 3; a++) nodes[n + 28 + a] = got[18]! * bright * (sun[0]! * axes[3 * a]! + sun[1]! * axes[3 * a + 1]! + sun[2]! * axes[3 * a + 2]!)
      nodes[n + 31] = got[19]!
    }
  }
  host.submit(4, nodes, count)
}

const eye = new Float32Array(3), next = new Float32Array(3), long = places! * step!
let gone = 0, time = 0, free = false, yaw = 0, pitch = 0, shift = 0, held = 0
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
  params.fill(0, 28, 32)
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
  time += dt
  if (count) move(time)
  host.submit(1, view, 1)
  host.submit(2, params, names.length)
})
