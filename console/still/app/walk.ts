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
const inside = take(12), times = take(moments!), haze = take(3 * moments!), zenith = take(3 * moments!), horizon = take(3 * moments!), wetness = take(moments!), rain = take(moments!)
const route = take(3 * places!), ground = take(wide! * deep!)
/** The eye over the ground of a walk by hand, and metres a second of it. */
const EYE = 1.65, PACE = 3
/** Metres from one repeat of the pools on wet ground to the next: materials.ts. */
const POOL = 12

const text = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)))
const names = ['p_moments', 'p_haze', 'p_zenith', 'p_horizon', 'p_up', 'p_air', 'p_band', 'p_sun', 'p_water', 'p_east', 'p_south']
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
const [kinds = 0, squares = 1, ax = 0, az = 0, along0 = 0, across0 = 0, , most = 0, drops = -1, cell = 1, high = 1, fast = 0] = size ? (tell(12) as unknown as number[]) : []
/** Blocks of rain around the eye, this many each way. */
const BLOCKS = 4, wet = size > 0 && drops >= 0 ? BLOCKS * BLOCKS : 0
/** At each moment: what the sun is worth, and where it is in the world. */
const suns = tell(6 * moments!), movers = tell(8 * kinds)
const lines: Float32Array[] = []
let count = 0
for (let m = 0; m < kinds; m++) { lines.push(tell(3 * movers[8 * m + 6]!)); count += movers[8 * m + 3]! }
/** For each square and moment: what a white surface sends back that faces +x, -x, +y, -y, +z and -z, each in red, green and
 *  blue, how much of the sun is seen, and how open the sky is. */
const LIGHT = 20, light = new Uint8Array(kinds + wet ? LIGHT * along0 * across0 * moments! : 0)
if (kinds + wet) {
  if (light.length) host.load('air.bin', light)
  const names = new Uint8Array(host.size('models.bin'))
  host.load('models.bin', names)
  host.submit(6, names, 0)
}
/** Numbers of a node: which model, then its matrix by rows, then the four values of materials.ts, `node0` to `node3`. */
const NODE = 32, nodes = new Float32Array(NODE * (count + wet)), got = new Float32Array(LIGHT)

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
  if (!light.length) return
  for (let m = 0; m < moments!; m++) {
    const now = params[m]!
    if (now <= 0) continue
    for (let k = 0; k < 4; k++) {
      const w = (now * (k & 1 ? s : 1 - s) * (k >> 1 ? t : 1 - t)) / (255 * 255)
      // The last square has none after it.
      if (w <= 0) continue
      const from = LIGHT * (((j + (k >> 1)) * along0 + i + (k & 1)) * moments! + m)
      for (let n = 0; n < LIGHT; n++) { const root = light[from + n]!; got[n]! += w * root * root }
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
}
/** Rain falls in blocks that stand where they are in the world, so that one under a roof has none, wherever the eye goes. A
 *  block keeps its node for as long as it is one of those around the eye. For each: its place, how much of it has sky above,
 *  and how bright it is there. That is worked out for blocks that are new, and for one of the others in each picture, since
 *  hours go by slowly. */
const blocks = new Float32Array(4 * wet)
let again = 0, falls = false
function fall(time: number, hard: number) {
  const i0 = Math.round(eye[0]! / cell) - BLOCKS / 2, j0 = Math.round(eye[2]! / cell) - BLOCKS / 2, low = eye[1]! - high / 2
  const far = time * fast + low, y = low - (far - Math.floor(far / high) * high), first = hard > 0 && !falls
  falls = hard > 0
  again = (again + 1) % wet
  for (let a = 0; a < 3; a++) turn(a === 0 ? 1 : 0, a === 1 ? 1 : 0, a === 2 ? 1 : 0, axes, 3 * a)
  for (let j = j0; j < j0 + BLOCKS; j++) for (let i = i0; i < i0 + BLOCKS; i++) {
    const k = i - Math.floor(i / BLOCKS) * BLOCKS + BLOCKS * (j - Math.floor(j / BLOCKS) * BLOCKS), n = NODE * (count + k), b = 4 * k, x = i * cell, z = j * cell
    if (falls && (first || k === again || blocks[b] !== i || blocks[b + 1] !== j)) {
      let open = light.length ? 0 : 9, bright = 0
      if (light.length) for (let s = 0; s < 9; s++) {
        gather(x + ((s % 3) + 0.5) * cell / 3, z + (Math.floor(s / 3) + 0.5) * cell / 3)
        if (got[19]! > 0.2) open += 1
        for (let c = 0; c < 18; c++) bright += (got[c]! * most) / (9 * 18)
      }
      blocks[b] = i; blocks[b + 1] = j; blocks[b + 2] = open; blocks[b + 3] = bright
    }
    nodes[n] = drops
    nodes[n + 1] = -1
    // Nothing of it in the mirror, and none of it at all where there is no more than a corner.
    nodes[n + 2] = falls && blocks[b + 2]! > 4 ? 6 : 7
    for (let a = 0; a < 3; a++) for (let c = 0; c < 3; c++) nodes[n + 4 + 4 * c + a] = axes[3 * a + c]!
    turn(x, y, z, front, 0)
    for (let c = 0; c < 3; c++) {
      nodes[n + 7 + 4 * c] = front[c]! + inside[9 + c]!
      // Water shows what is behind it and around it: the sky, and what light there is.
      nodes[n + 16 + c] = Math.min(1, 0.6 * params[12 + c]! + 0.5 * Math.sqrt(blocks[b + 3]!) + 0.05)
    }
    nodes[n + 19] = 0.6 * hard
  }
}

// Wet ground mirrors, and to a renderer that is one plane: the ground before the eye, as even as it can be. Metres to the
// middle of that, between the places that it is made of, and how many there are each way.
const BEFORE = 6, APART = 1.5, PLACES = 5
/** The slopes of the plane along the world's x and z, and its height under the middle. */
const level = new Float32Array(3)
let known = false
/** Lays the plane through the ground before the eye, by least squares; where there is none it stays as it is. */
function lay(yaw: number, dt: number) {
  const x = eye[0]! + BEFORE * Math.cos(yaw), z = eye[2]! + BEFORE * Math.sin(yaw), top = eye[1]!
  let s = 0, sx = 0, sz = 0, sxx = 0, sxz = 0, szz = 0, sy = 0, sxy = 0, szy = 0
  for (let k = 0; k < PLACES * PLACES; k++) {
    const u = ((k % PLACES) - (PLACES - 1) / 2) * APART, v = (Math.floor(k / PLACES) - (PLACES - 1) / 2) * APART, h = floor(x + u, z + v)
    // Not what is a storey up or down from here.
    if (h === NONE || h > top || h < top - 4) continue
    const y = h - top
    s += 1; sx += u; sz += v; sxx += u * u; sxz += u * v; szz += v * v; sy += y; sxy += u * y; szy += v * y
  }
  let a = 0, b = 0, c = level[2]! - top
  if (s > 0) {
    const mx = sx / s, mz = sz / s, my = sy / s, xx = sxx - s * mx * mx, xz = sxz - s * mx * mz, zz = szz - s * mz * mz, xy = sxy - s * mx * my, zy = szy - s * mz * my, det = xx * zz - xz * xz
    if (s > 5 && det > 1) { a = (xy * zz - zy * xz) / det; b = (zy * xx - xy * xz) / det }
    // Steps and kerbs are no slope.
    a = Math.min(0.12, Math.max(-0.12, a)); b = Math.min(0.12, Math.max(-0.12, b))
    c = my - a * mx - b * mz
  }
  // Under the eye, where it changes least as that turns.
  const h = top + c - a * (x - eye[0]!) - b * (z - eye[2]!), soon = known ? Math.min(1, dt * 5) : 1
  if (s === 0 && !known) return
  known = true
  level[0]! += (a - level[0]!) * soon
  level[1]! += (b - level[1]!) * soon
  level[2]! += (h - level[2]!) * soon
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
  let soaked = 0, hard = 0
  for (let m = 0; m < moments!; m++) { soaked += params[m]! * wetness[m]!; hard += params[m]! * rain[m]! }
  if (soaked > 0) lay(yaw, dt)
  if (soaked > 0.01 && known) {
    // What points up from the ground, how high the eye is over it, and the plane from the origin of the file.
    const long = 1 / Math.sqrt(1 + level[0]! * level[0]! + level[1]! * level[1]!)
    turn(-level[0]! * long, long, -level[1]! * long, params, 32)
    params[35] = (eye[1]! - level[2]!) * long
    for (let k = 0; k < 3; k++) view[24 + k] = params[32 + k]!
    view[27] = params[35]! - (view[9]! * params[32]! + view[10]! * params[33]! + view[11]! * params[34]!)
    view[29] = 0.5
    // The pools lie still in the world, and one repeat of them is like another.
    turn(1 / POOL, 0, 0, params, 36)
    turn(0, 0, 1 / POOL, params, 40)
    params[39] = eye[0]! / POOL - Math.floor(eye[0]! / POOL)
    params[43] = eye[2]! / POOL - Math.floor(eye[2]! / POOL)
  }
  time += dt
  if (count) move(time)
  if (wet) fall(time, hard)
  if (count + wet) host.submit(4, nodes, count + wet)
  host.submit(1, view, 1)
  host.submit(2, params, names.length)
})
