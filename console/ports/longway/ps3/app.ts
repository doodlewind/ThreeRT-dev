// The game on the console: its own simulation and its own director (src/drive.js, src/director.js), a gamepad, and
// what the renderer is told every frame.
import * as host from 'node:wasi'
import { Drive } from '@game/drive.js'
import { Visits } from '@game/encounters/visits.js'
import { Director, lenses } from '@game/director.js'
import { frame as roadFrame, mod, chapters, chapterAt, clamp, LENGTH } from '@game/route.js'
import { params, GO, ROWS } from './params.ts'
import { place, turned, times, point, type Matrix } from './car.ts'
import { show } from './world.ts'
import { hud, notice } from './hud.ts'
import { sound, tune } from './sound.ts'

// Milliseconds of the RSX for a picture: two refreshes of the screen, with a little to spare.
const BUDGET = 31
const view = new Float32Array(40), WIDE = 16 / 9
const drive = new Drive(305), director = new Director(1), v = drive.state
v.cockpit = false
// The bird on the rack comes only to an open car that stands still, which this port has not.
;(v as any).visits = new Visits(v.s, true, (kind?: string) => kind !== 'kea')
let paused = false, last = 0, looking = false

// The game's own buttons for a gamepad (src/input.js), by where they are on this one.
const SELECT = 1, L3 = 2, R3 = 4, START = 8, UP = 16, RIGHT = 32, DOWN = 64, LEFT = 128, L2 = 256, R2 = 512, L1 = 1024, R1 = 2048
const TRIANGLE = 4096, CIRCLE = 8192, CROSS = 16384, SQUARE = 32768
function camera() {
  director.set(director.next(v))
  const label = lenses[director.mode]!
  notice(director.active(v) === director.mode ? label : label + ' on cruise')
}
// After a cut the picture stays dark until what is near is there. Half a second a hundred pieces, or so.
let dark = 1, waiting = 1
const lacking = new Float32Array(1), told = new Float32Array(4), was = new Float32Array(4)
function seek(s: number) {
  dark = waiting = 1
  drive.seek(mod(Math.max(0, s), LENGTH))
  director.reset()
  notice(chapters[chapterAt(v.s)]!.name)
}
function chapter(step: number) {
  const index = chapterAt(mod(v.s, LENGTH)), next = mod(index + step, chapters.length)
  seek(chapters[next]!.start)
}
function press(b: number) {
  if (b & START) paused = !paused
  if (b & (SQUARE | SELECT)) camera()
  if (b & TRIANGLE) { drive.pilot(); notice(v.cruise ? 'Scenic Cruise' : 'Manual driving') }
  if (b & L1) chapter(-1)
  if (b & R1) chapter(1)
  if (b & L3 && v.visits) { v.visits.honk(v); v.visits.flash(v) }
  if (b & R3) notice(tune(1))
  if (b & UP) drive.shift(1)
  if (b & DOWN && !drive.shift(-1) && v.shift === 1 && v.gear > 1) notice('Slow down before downshifting')
}
const dead = (x: number, d = 0.109) => Math.sign(x) * clamp((Math.abs(x) - d) / (1 - d))

/** The game's lens.js without Three: where the eye is and where it looks, from the middle of the road at the car. */
function lens(shot: any, r: any, plane: any): Matrix {
  let m: Matrix, turn = 0, tilt = 0
  if (shot.forward || v.cockpit) {
    const bob = v.bob || 0, k = shot.forward ? [0.69, 0.48, 0.73] : [1, 1, 1]
    const side = shot.side ?? -0.322, height = shot.height ?? 1.126, back = shot.back ?? 0.257
    const pitch = plane.pitch + (v.nod || 0) * k[2]!, yaw = plane.yaw, roll = plane.bank + (v.roll || 0) * k[1]!
    const at = point(turned(yaw, pitch, roll, 0, 0, 0), side, height + bob * k[0]!, back)
    tilt = shot.tilt ?? -0.143
    turn = shot.turn || 0
    m = turned(yaw + turn, pitch + tilt, roll, at[0] + v.offset, at[1] + plane.base - r.h, at[2])
  } else {
    const { back = 9.58, height = 1.78, side = 1.88, aim = 0.63, tilt = -0.012 } = shot
    const c = Math.cos(r.yaw), n = Math.sin(r.yaw), high = shot.focusY ?? height - tilt * back
    const eye = [side * c + back * n + v.offset, height, back * c - side * n], to = [aim * c + v.offset, high, -aim * n]
    let fx = to[0]! - eye[0]!, fy = to[1]! - eye[1]!, fz = to[2]! - eye[2]!
    const l = Math.hypot(fx, fy, fz)
    m = turned(Math.atan2(-fx, -fz), Math.asin(fy / l), 0, eye[0]!, eye[1]!, eye[2]!)
  }
  return m
}

// How far the road goes by while the shutter is open, for present.f.cg: a frame of 30, as the
// game's is a whole frame. A point `z` before the eye moves by (p_go.xy + p_go.zw * where it is) * 3 / z of the picture.
function shutter(m: Matrix, yaw: number, pitch: number, speed: number, fov: number) {
  const far = speed / 30 / 3 / 2, w = [-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)]
  const c = [0, 1, 2].map((k) => m[k]! * w[0]! + m[4 + k]! * w[1]! + m[8 + k]! * w[2]!), t = Math.tan(fov * Math.PI / 360)
  params[GO] = -c[0]! / (t * WIDE) * far
  params[GO + 1] = c[1]! / t * far
  params[GO + 2] = -c[2]! * far
  params[GO + 3] = c[2]! * far
}

host.frame((dt, buttons, lx, ly, rx, ry) => {
  const fresh = buttons & ~last
  last = buttons
  if (fresh) press(fresh)
  const on = (b: number) => (buttons & b ? 1 : 0)
  // The right stick moves the head as a drag would, and lets go of it.
  const gx = dead(rx), gy = dead(ry), look = director.look
  if (gx || gy) {
    if (!look.held) look.begin()
    look.x = clamp(gx * 1.9, -3.1, 3.1)
    look.y = clamp(-gy * 0.7, -1, 1)
    looking = true
  } else if (looking) {
    look.release()
    looking = false
  }
  // For tests: a is a station to go to, b the camera, c stops the car.
  host.receive(3, told)
  if (told[0] !== was[0]) seek(told[0]!)
  if (told[1] !== was[1]) director.set(told[1]!)
  was.set(told)
  host.receive(2, lacking)
  if (waiting && ++waiting > 8 && (lacking[0]! < 40 || waiting > 900)) waiting = 0
  if (!waiting) dark = Math.max(0, dark - dt * 1.4)
  if (!paused && !waiting && !told[2])
    drive.tick(dt, { steering: clamp(dead(lx) + on(RIGHT) - on(LEFT), -1, 1), throttle: Math.max(on(R2), on(CROSS)), brake: on(L2), clutch: on(CIRCLE) })
  // The game's later laps have another line, and only the first one's road is on the disk: here every lap is the first.
  // Where one ends the road is the same in all, and nobody is met there.
  if (v.s >= LENGTH) {
    v.s -= LENGTH
    ;(v as any).visits.reset(v.s)
  }
  const r = roadFrame(v.s), { shot } = director.frame(v, paused ? 0 : dt, WIDE)
  const plane = place(v, r, dt), m = lens(shot, r, plane)
  shutter(m, r.yaw, r.pitch || 0, paused || waiting || told[2] ? 0 : v.speed, shot.fov ?? 58.5)
  view.set([m[0]!, m[4]!, m[8]!, m[1]!, m[5]!, m[9]!, -m[2]!, -m[6]!, -m[10]!, m[3]!, m[7]!, m[11]!,
    shot.fov ?? 58.5, v.cockpit ? 0.12 : 0.25, 40000, 4, 0, 1, 0, 0, 1, 14, 60, 0, 0, 1, 0, 0, 0, 0, BUDGET, 0, 1, 0, 0, 0, 0, 1, 0])
  show(r, v.time, m[7]!, !!v.cockpit)
  hud(dt, v, paused, dark, waiting ? lacking[0]! : 0)
  sound(dt, v, r, paused)
  host.submit(1, view, 1)
  host.submit(2, params, ROWS)
})
