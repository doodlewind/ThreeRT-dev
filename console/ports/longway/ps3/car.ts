// The car on its wheels and what moves in it: the update of the game's automobile.js, cabin.js and instruments.js.
import * as host from 'node:wasi'
import places from '@baked/car-nodes.json'
import dimensions from '@game/coachwork.json'
import { stance, hub, tread, uprightHeight, frontTrack, rearTrack, rollingRadius } from '@game/stance.js'
import { wheelAngle, wheelbase } from '@game/steering.js'
import { clamp, relax, smooth, mix, mod } from '@game/math.js'
import { frame as roadFrame, landY, TAU } from '@game/route.js'
import { sealHeight } from '@game/road-profile.js'
import { words } from './params.ts'

const wheels = [0, 1, 2, 3], hands = [0, 1, 2, 3, 4, 5, 6]
const models = ['shadow', 'car-body', 'car-lever', 'car-steering', 'cabin-body', 'cabin-lever', 'cabin-rim',
  ...wheels.map((i) => 'car-wheel' + i), ...wheels.map((i) => 'car-upright' + i), ...hands.map((i) => 'cabin-hand' + i), 'other-body', ...wheels.map((i) => 'other-wheel' + i),
  ...[0, 1, 2].flatMap((i) => ['flock-torso' + i, 'flock-head' + i]), ...Array.from({ length: 12 }, (_, i) => 'flock-leg' + i)]
host.submit(6, words(models), 0)

/** Three rows of four. */
export type Matrix = Float64Array
/** Turned about y, then x, then z, as the game's cars and cameras are ('YXZ'), and then moved. */
export function turned(yaw: number, pitch: number, roll: number, x: number, y: number, z: number): Matrix {
  const a = Math.cos(pitch), b = Math.sin(pitch), c = Math.cos(yaw), d = Math.sin(yaw), e = Math.cos(roll), f = Math.sin(roll)
  return Float64Array.of(c * e + d * b * f, d * b * e - c * f, a * d, x, a * f, a * e, -b, y, c * b * f - d * e, d * f + c * b * e, a * c, z)
}
export function times(p: Matrix, q: Matrix): Matrix {
  const m = new Float64Array(12)
  for (let i = 0; i < 3; i++) for (let j = 0; j < 4; j++)
    m[i * 4 + j] = p[i * 4]! * q[j]! + p[i * 4 + 1]! * q[4 + j]! + p[i * 4 + 2]! * q[8 + j]! + (j === 3 ? p[i * 4 + 3]! : 0)
  return m
}
export const point = (m: Matrix, x: number, y: number, z: number): [number, number, number] =>
  [m[0]! * x + m[1]! * y + m[2]! * z + m[3]!, m[4]! * x + m[5]! * y + m[6]! * z + m[7]!, m[8]! * x + m[9]! * y + m[10]! * z + m[11]!]

const nodes = new Float32Array(32 * 96)
let count = 0
function node(model: string, m: Matrix) {
  const o = count++ * 32
  nodes.fill(0, o, o + 32)
  nodes[o] = models.indexOf(model)
  nodes[o + 1] = -1
  nodes[o + 2] = 4
  nodes.set(m, o + 4)
}
// Where things are in the body (cook.py), by columns.
const fixed = (list: number[]): Matrix => Float64Array.of(list[0]!, list[4]!, list[8]!, list[12]!, list[1]!, list[5]!, list[9]!, list[13]!, list[2]!, list[6]!, list[10]!, list[14]!)
const lever = fixed(places.car.lever), steering = fixed(places.car.steering), rim = fixed(places.cabin.rim)
const cabin: Record<string, number[]> = places.cabin, hand = hands.map((i) => fixed(cabin['hand' + i]!))
const spin = (angle: number) => turned(0, 0, angle, 0, 0, 0)
// From the game's instruments.js, which needs a browser: how far round each hand is.
const DEGREES = Math.PI / 180, FIRST = -134, SWEEP = 263, revs = [-125, -110, -74, -35, 7, 49, 90, 124]
function revolutions(rpm: number) {
  const t = 7 * clamp(rpm / 7000), i = Math.min(6, Math.floor(t))
  return revs[i]! + (revs[i + 1]! - revs[i]!) * (t - i)
}
let needle = 0

// The game's rearview.js, which needs Three: from where and towards what each mirror looks, in the body.
const cup = dimensions.wingMirror.cup, axis = dimensions.wingMirror.axis, long = Math.hypot(axis[0]!, axis[1]!, axis[2]!)
const wing = [0, 1, 2].map((k) => cup[k]! + axis[k]! / long * 0.009 + [-0.014, 0.005, 0.051][k]!)
const MIRRORS = [
  { eye: [-0.014, 1.179, -0.153], aim: [-0.015, 1.161, 0.832], fov: 12.7, wide: 512, high: 140, unit: 8 },
  { eye: wing, aim: [wing[0]! - 0.233, wing[1]! - 0.088, wing[2]! + 1.396], fov: 29, wide: 200, high: 200, unit: 9 }]
const windows = new Float32Array(2 * 20)
let turn = 0
function behind(body: Matrix, shown: boolean) {
  turn ^= 1
  if (shown) MIRRORS.forEach((m, i) => {
    const eye = point(body, m.eye[0]!, m.eye[1]!, m.eye[2]!), aim = point(body, m.aim[0]!, m.aim[1]!, m.aim[2]!)
    let f = [aim[0] - eye[0], aim[1] - eye[1], aim[2] - eye[2]]
    const l = Math.hypot(f[0]!, f[1]!, f[2]!)
    f = f.map((x) => x / l)
    const h = Math.hypot(f[0]!, f[2]!), right = [-f[2]! / h, 0, f[0]! / h]
    const up = [right[1]! * f[2]! - right[2]! * f[1]!, right[2]! * f[0]! - right[0]! * f[2]!, right[0]! * f[1]! - right[1]! * f[0]!]
    // One of the two a frame.
    windows.set([...right, ...up, ...f, ...eye, m.fov, 3, m.wide, m.high, m.unit, turn === i ? 1 : 0], i * 20)
  })
  host.submit(10, windows, shown ? 2 : 0)
}

/** `v` is the game's own state, `r` the road there. Returns how the car stands. */
export function place(v: any, r: any, dt: number) {
  const plane = stance(r, v.offset, v.steer), car = turned(plane.yaw, plane.pitch, plane.bank, v.offset, plane.base - r.h, 0)
  const body = times(car, turned(0, v.nod, v.roll, 0, v.bob, 0))
  behind(body, !!v.cockpit)
  count = 0
  const over = car.slice()
  over[7]! += 0.012
  node('shadow', over)
  if (v.cockpit) {
    node('cabin-body', body)
    node('cabin-lever', times(body, lever))
    node('cabin-rim', times(body, times(rim, spin(v.wheel))))
    const clock = 4 * 3600 + 8 * 60 + v.time
    needle = relax(needle, v.rpm, 18, dt)
    const angles = [-28 + 2 + 52 * (0.91 - 0.63 * (v.travel % 162000) / 162000), -28 + 7 + 22 * (1 - Math.exp(-v.time / 100)) + v.speed * 0.214,
      revolutions(needle), FIRST + clamp(v.speed * 3.6 / 200) * SWEEP, clock / 120, clock / 10, Math.floor(clock) * 6]
    for (const i of hands) node('cabin-hand' + i, times(body, times(hand[i]!, spin(-angles[i]! * DEGREES))))
  } else {
    node('car-body', body)
    node('car-lever', times(body, lever))
    node('car-steering', times(body, times(steering, spin(v.wheel))))
  }
  for (const i of wheels) {
    const front = i % 2 === 0, x = (i < 2 ? -1 : 1) * (front ? frontTrack : rearTrack) * 0.5, z = (front ? -1 : 1) * wheelbase * 0.5
    const y = hub - tread, foot = { x: car[0]! * x + car[1]! * y + car[2]! * z, y: car[4]! * x + car[5]! * y + car[6]! * z, z: car[8]! * x + car[9]! * y + car[10]! * z }
    const upright = times(car, turned(front ? wheelAngle(v.wheel, x) : 0, 0, 0, x, uprightHeight(plane, foot), z))
    node('car-upright' + i, upright)
    node('car-wheel' + i, times(upright, turned(0, -v.travel / rollingRadius, 0, 0, 0, 0)))
  }
  if (v.visits?.other) traveller(v, r, v.visits.other)
  if (v.visits?.flock) flock(v, r, v.visits.flock)
  host.submit(4, nodes, count)
  return plane
}
// The other car: traveller.js.
const otherWheels = wheels.map((i) => fixed((places as any).other['wheel' + i]))
function traveller(v: any, r: any, other: any) {
  const q = roadFrame(other.s), g = stance(q, other.offset, Math.PI)
  const m = turned(g.yaw, g.pitch, g.bank, q.x + other.offset - r.x, g.base - r.h, v.s - other.s)
  node('other-body', m)
  for (const i of wheels) node('other-wheel' + i, times(m, times(otherWheels[i]!, turned(0, -other.age * other.speed / rollingRadius, 0, 0, 0, 0))))
}
// Sheep on the road, `ewe` and `articulate` of flock.js.
const scaled = (x: number, y: number, z: number): Matrix => Float64Array.of(x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0)
const about = (angle: number, x: number, y: number, z: number, tall: number) => times(turned(0, 0, angle, x, y, z), scaled(1, tall, 1))
function flock(v: any, r: any, group: any) {
  const { sin, cos, abs, sqrt, hypot, atan2, PI } = Math
  group.sheep.forEach((sheep: any, index: number) => {
    const { x, s, size, phase, travel, look, rest } = sheep, q = roadFrame(s), t = v.time + index * 8
    const dx = Math.tan(q.yaw), dh = Math.tan(q.pitch) / cos(q.yaw)
    const ground = (along: number, across: number) => {
      const o = x + (along - dx * across) * size
      return abs(o) < 3.62 ? q.h + sealHeight(o) - across * size * dh : landY(s - across * size, o)
    }
    const base = ground(0, 0), root = times(turned(0, 0, 0, q.x + x - r.x, base - r.h, v.s - s), scaled(size, size, size))
    const gait = 1 - rest, stride = 0.815, cycle = travel / (size * stride) + phase, step = sin(TAU * cycle)
    const high = 0.009 * sin(t * 3.1) * rest + gait * (0.009 + 0.014 * sin(TAU * cycle * 2))
    const torso = times(root, turned(0, 0.046 * step * gait, 0.025 * step * gait + clamp((ground(0.32, 0) - ground(-0.32, 0)) / (0.64 * size), -0.19, 0.19), 0, high, 0))
    node('flock-torso' + index, torso)
    const graze = rest * (1 - look) * (0.71 + 0.21 * sin(t * 0.75)), shoulder = -0.447 + 0.069 * look
    const gaze = atan2(s - v.s, q.x + x + size * shoulder - r.x - v.offset)
    node('flock-head' + index, times(torso, turned(mix(0.09 * sin(t * 0.85) + 0.052, gaze, look), 0.03 * sin(t * 2.8) + look * 0.104,
      0.144 + 0.058 * sin(t * 2.4) + graze * 0.74 - look * 0.046, shoulder, 0.768 + 0.016 * step * gait - 0.077 * graze, 0.013 + look * 0.114)))
    for (let leg = 0; leg < 4; leg++) {
      const front = leg < 2, side = leg % 2 ? -1 : 1, lx = front ? -0.315 : 0.311, lz = side * (front ? 0.105 : 0.116)
      const p = mod(cycle + [0, 0.5, 0.71, 0.21][leg]!, 1), swing = clamp((p - 0.61) / 0.39)
      const away = (p - 0.305 - smooth(0, 1, swing)) * stride * gait + side * 0.021, lift = 0.091 * sin(PI * swing) ** 2 * gait
      const y = (ground(lx + away, lz) - base) / size + lift, hip = high + 0.476, dy = hip - y - 0.079
      const folded = sqrt(Math.max(0.00068, 0.226 ** 2 - (away * away + dy * dy) * 0.25))
      const bend = front ? -0.01 - folded * 0.15 - lift * 0.85 : 0.016 + folded * 0.39 + lift * 0.47
      const mx = away * 0.5 + bend, my = hip - dy * 0.5 + bend * away / dy
      node('flock-leg' + leg * 3, times(root, about(atan2(mx, hip - my), lx, hip, lz, hypot(mx, hip - my) / 0.228)))
      node('flock-leg' + (leg * 3 + 1), times(root, about(atan2(away - mx, my - y - 0.079), lx + mx, my, lz, hypot(away - mx, my - y - 0.079) / 0.214)))
      node('flock-leg' + (leg * 3 + 2), times(root, about(lift * 4.1 * cos(PI * swing), lx + away, y, lz, 1)))
    }
  })
}
