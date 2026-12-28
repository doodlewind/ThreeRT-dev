// Everyone else in the street: the two cars and the sixteen walkers, moved as
// in vita/aot/game.ts and by the same rules of walk/.
import { motor } from '../walk/traffic.ts'
import { ultraRed, pearlWhite } from '../walk/vehicle.ts'
import { cast, pathOf } from '../walk/footpath.ts'
import { strideLength } from '../walk/gait.ts'
import type { Moment } from '../walk/relight.ts'
import { pass } from '../vita/aot/crowd.ts'
import { wheelRadius } from '../vita/aot/cars.ts'
import { street } from './ground.ts'
import { car, walker } from './nodes.ts'

// The packet crowd.ts works on: the player at 6 and 7, the time at 22, then six
// numbers a walker.
const PEOPLE = 48, STRIDE = 6
const state = new Float32Array(PEOPLE + STRIDE * cast.length + 2)
const west = motor(street, ultraRed, -22.12), east = motor(street, pearlWhite, -124)
const meetings = cast.map(() => ({ side: 0 }))
type Motion = ReturnType<typeof west.advance>
let red: Motion | undefined, white: Motion | undefined
let previous = -1, clock = -1

export function blocked(x: number, y: number, r: number) {
  if (red && Math.abs(x - red.x) < 3.4 && Math.abs(y - red.y) < 2 && west.obstructed(x, y, r)) return true
  if (white && Math.abs(x - white.x) < 3.4 && Math.abs(y - white.y) < 2 && east.obstructed(x, y, r)) return true
  if (r > 0.2)
    for (let i = PEOPLE; i < PEOPLE + STRIDE * cast.length; i += STRIDE) {
      const dx = x - state[i]!, dy = y - state[i + 1]!
      if (state[i + 2]! > 0 && dx * dx + dy * dy < (0.239 + r) * (0.239 + r)) return true
    }
  return false
}
export function approach(x: number, y: number, r: number) {
  return Math.min(
    red && Math.abs(x - red.x) < 15 ? west.approach(x, y, r) : Infinity,
    white && Math.abs(x - white.x) < 13 ? east.approach(x, y, r) : Infinity,
  )
}
export function advance(s: Moment, body: { x: number; y: number }, dt: number, cut: boolean) {
  const delta = s.seconds - previous
  const reset = delta < 0 || delta > 0.25 || previous < 0
  if (reset || Math.abs(s.traffic - ((clock + delta) % 18)) > 0.0001) west.reset(80 - s.traffic * ultraRed.cruise)
  if (reset) east.reset(-124)
  previous = s.seconds
  clock = s.traffic
  red = west.advance(reset ? 0 : delta, body)
  white = east.advance(reset ? 0 : delta, body)
  state[6] = body.x
  state[7] = body.y
  state[22] = s.seconds
  for (let i = 0; i < cast.length; i++) {
    const person = cast[i]!, meet = meetings[i]!, k = PEOPLE + i * STRIDE
    if (reset) meet.side = 0
    const p = pathOf(person, s.seconds, body, street, meet)
    const scale = 1 + 0.036 * Math.sin(i * 13.64)
    state[k] = p.x
    state[k + 1] = p.y
    state[k + 2] = street.elevation(p.x, p.y)
    state[k + 3] = p.yaw
    state[k + 4] = p.travel / (strideLength((person.opposite ? 1.114 : 1.234) / scale) * scale) + 0.274 * i
    state[k + 5] = person.canopy === undefined ? 0 : Math.max(0, Math.min(1, (s.rain - person.delay - 0.052) / 0.563))
  }
  pass(state, street, meetings, dt, reset || cut)
}
/** Hands what is near enough to the renderer. */
export function draw(s: Moment, eye: { x: number; y: number }) {
  for (let i = 0; i < cast.length; i++) {
    const k = PEOPLE + i * STRIDE, x = state[k]!, y = state[k + 1]!, z = state[k + 2]!
    const near = Math.hypot(x - eye.x, y - eye.y)
    if (z > 70 && near < 62) walker(i, x, y, z, state[k + 3]!, state[k + 4]!, state[k + 5]!, near)
  }
  drive(0, red, ultraRed, s, eye)
  drive(1, white, pearlWhite, s, eye)
}
function drive(i: number, m: Motion | undefined, spec: typeof ultraRed | typeof pearlWhite, s: Moment, eye: { x: number; y: number }) {
  if (!m || m.z < 70 || Math.hypot(m.x - eye.x, m.y - eye.y) > 110) return
  car(i, m, (m.distance / wheelRadius) % (2 * Math.PI), Math.atan((spec.front.x - spec.rear.x) * m.curvature), !!s.headlights)
}
