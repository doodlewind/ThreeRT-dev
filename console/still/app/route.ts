// The script of an app that has none of its own: a walk. The eye follows the app's route while its hours pass, until somebody
// takes a stick, and the app's movers go their ways. It is a `Play` like that of any game (play.ts), but it reads what the app
// declared (declare.ts) from a file.
//
// Left stick: walk. Right stick: look around. The lower button: back on the route. Left and right: an hour earlier or later.
// R1: twice as fast.
import { BUTTONS, NOWHERE, type Pad, type Picture, type Play, type Shown } from '../../../packages/three/src/prepare/play.ts'
import { reader } from './player.ts'

// dress.py, `route`.
const take = reader('route.bin')
const [places, step, speed, ahead, lift, fov, from, to, first, last, kinds] = take(11) as unknown as number[]
const line = take(3 * places!)
/** Of each kind of mover: which body, seconds of a round of its poses, how many, metres a second, metres between the places of its
 *  line, how many places, and whether the line is open. */
const movers = take(7 * kinds!), lines: Float32Array[] = []
let count = 0
for (let m = 0; m < kinds!; m++) { lines.push(take(3 * movers[7 * m + 5]!)); count += movers[7 * m + 2]! }
/** The eye over the ground of a walk by hand, and metres a second of it. */
const EYE = 1.65, PACE = 3

/** A place of a line. An open one is as long as from its first place to its last. */
const go = (line: Float32Array, places: number, open: boolean, at: number, out: Float32Array) => {
  const n = open ? Math.min(places - 1.001, Math.max(0, at)) : at - Math.floor(at / places) * places, i = Math.floor(n), j = (i + 1) % places, t = n - i
  for (let k = 0; k < 3; k++) out[k] = line[3 * i + k]! * (1 - t) + line[3 * j + k]! * t
}
const spot = new Float32Array(3), front = new Float32Array(3), back = new Float32Array(3)

export const route: Play = ({ floor }) => {
  const shown: Shown[] = []
  for (let i = 0; i < count; i++) shown.push({ body: 0, hidden: false, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, phase: 0 })
  const picture: Picture = { eye: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, fov: fov!, at: from!, shown }, { eye } = picture
  const long = places! * step!
  let gone = 0, time = 0, free = false, shift = 0

  function look(dt: number, { held, pressed, move, look }: Pad) {
    if (pressed & (1 << BUTTONS.south)) free = false
    if (pressed & (1 << BUTTONS.right)) shift += 1
    if (pressed & (1 << BUTTONS.left)) shift -= 1
    if (!free && Math.abs(move.x) + Math.abs(move.y) + Math.abs(look.x) + Math.abs(look.y) > 0.25) free = true
    if (!free) {
      gone = (gone + dt * speed!) % long
      go(line, places!, false, gone / step!, spot)
      go(line, places!, false, (gone + ahead!) / step!, front)
      eye.x = spot[0]!
      eye.y = spot[1]!
      eye.z = spot[2]!
      const x = front[0]! - eye.x, y = front[1]! + lift! - eye.y, z = front[2]! - eye.z
      picture.yaw = Math.atan2(z, x)
      picture.pitch = Math.atan2(y, Math.sqrt(x * x + z * z))
      return
    }
    picture.yaw += look.x * 2.2 * dt
    picture.pitch = Math.min(1.2, Math.max(-1.2, picture.pitch - look.y * 1.6 * dt))
    const c = Math.cos(picture.yaw), s = Math.sin(picture.yaw), pace = PACE * dt * (held & (1 << BUTTONS.r1) ? 2 : 1)
    const x = (-move.y * c - move.x * s) * pace, z = (-move.y * s + move.x * c) * pace
    // Along a wall rather than not at all.
    if (floor(eye.x + x, eye.z + z) !== NOWHERE) { eye.x += x; eye.z += z }
    else if (floor(eye.x + x, eye.z) !== NOWHERE) eye.x += x
    else if (floor(eye.x, eye.z + z) !== NOWHERE) eye.z += z
    const h = floor(eye.x, eye.z)
    if (h !== NOWHERE) eye.y += (h + EYE - eye.y) * Math.min(1, dt * 8)
  }
  /** Where everything is after so many seconds. */
  function move() {
    let n = 0
    for (let m = 0; m < kinds!; m++) {
      const [body, seconds, many, pace, apart, places, open] = movers.subarray(7 * m, 7 * m + 7) as unknown as number[]
      const line = lines[m]!, steps = open ? places! - 1 : places!
      for (let i = 0; i < many!; i++, n++) {
        const o = shown[n]!, far = (time * pace!) / apart! + (i * steps) / many!, at = far - Math.floor(far / steps) * steps
        go(line, places!, open! > 0, at, spot)
        // Which way it looks: from a metre behind it to a metre before.
        go(line, places!, open! > 0, at + 1 / apart!, front)
        go(line, places!, open! > 0, at - 1 / apart!, back)
        const x = front[0]! - back[0]!, y = front[1]! - back[1]!, z = front[2]! - back[2]!
        o.body = body!
        o.x = spot[0]!
        o.y = spot[1]!
        o.z = spot[2]!
        o.yaw = Math.atan2(z, x)
        o.pitch = Math.atan2(y, Math.sqrt(x * x + z * z))
        o.phase = seconds! > 0 ? time / seconds! + i * 0.37 : 0
      }
    }
  }
  return {
    picture,
    advance(dt, pad) {
      look(dt, pad)
      // The hours of the app go round: after the last moment comes the first again.
      const span = last! - first! || 1, hour = from! + (to! - from!) * (gone / long) + shift
      picture.at = first! + (((hour - first!) % span) + span) % span
      time += dt
      move()
    },
  }
}
