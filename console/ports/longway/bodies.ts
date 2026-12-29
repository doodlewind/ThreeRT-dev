// Where the car, whom one meets and what hangs on them are: the updates of the game's automobile.js, cabin.js,
// instruments.js, traveller.js and flock.js, which make their meshes in the same modules.
import { hang, stand, under, mirrors, turned, times, scaled, spun, type Matrix } from 'threert:world'
import { stance, hub, tread, uprightHeight, frontTrack, rearTrack, rollingRadius } from '@game/stance.js'
import { wheelAngle, wheelbase } from '@game/steering.js'
import { rear, wing } from '@game/rearview.js'
import { clamp, relax, smooth, mix, mod } from '@game/math.js'
import { frame as roadFrame, landY, TAU } from '@game/route.js'
import { sealHeight } from '@game/road-profile.js'

const wheels = [0, 1, 2, 3], hands = [0, 1, 2, 3, 4, 5, 6]
// How far round each hand is.
const DEGREES = Math.PI / 180, FIRST = -134, SWEEP = 263, revs = [-125, -110, -74, -35, 7, 49, 90, 124]
function revolutions(rpm: number) {
  const t = 7 * clamp(rpm / 7000), i = Math.min(6, Math.floor(t))
  return revs[i]! + (revs[i + 1]! - revs[i]!) * (t - i)
}
let needle = 0

/** `v` is the game's own state, `r` the road there. */
export function place(v: any, r: any, dt: number) {
  const plane = stance(r, v.offset, v.steer), car = turned(plane.yaw, plane.pitch, plane.bank, v.offset, plane.base - r.h, 0)
  const body = times(car, turned(0, v.nod, v.roll, 0, v.bob, 0))
  under(car)
  if (v.cockpit) {
    mirrors(body, [rear, wing])
    stand('cabin', 'body', body)
    hang('cabin', 'lever', body)
    hang('cabin', 'rim', body, spun(v.wheel))
    const clock = 4 * 3600 + 8 * 60 + v.time
    needle = relax(needle, v.rpm, 18, dt)
    const angles = [-28 + 2 + 52 * (0.91 - 0.63 * (v.travel % 162000) / 162000), -28 + 7 + 22 * (1 - Math.exp(-v.time / 100)) + v.speed * 0.214,
      revolutions(needle), FIRST + clamp(v.speed * 3.6 / 200) * SWEEP, clock / 120, clock / 10, Math.floor(clock) * 6]
    for (const i of hands) hang('cabin', 'hand' + i, body, spun(-angles[i]! * DEGREES))
  } else {
    stand('car', 'body', body)
    hang('car', 'lever', body)
    hang('car', 'steering', body, spun(v.wheel))
  }
  for (const i of wheels) {
    const front = i % 2 === 0, x = (i < 2 ? -1 : 1) * (front ? frontTrack : rearTrack) * 0.5, z = (front ? -1 : 1) * wheelbase * 0.5
    const y = hub - tread, foot = { x: car[0]! * x + car[1]! * y + car[2]! * z, y: car[4]! * x + car[5]! * y + car[6]! * z, z: car[8]! * x + car[9]! * y + car[10]! * z }
    const upright = times(car, turned(front ? wheelAngle(v.wheel, x) : 0, 0, 0, x, uprightHeight(plane, foot), z))
    stand('car', 'upright' + i, upright)
    stand('car', 'wheel' + i, times(upright, turned(0, -v.travel / rollingRadius, 0, 0, 0, 0)))
  }
  if (v.visits?.other) traveller(v, r, v.visits.other)
  if (v.visits?.flock) flock(v, r, v.visits.flock)
}
function traveller(v: any, r: any, other: any) {
  const q = roadFrame(other.s), g = stance(q, other.offset, Math.PI)
  const m = turned(g.yaw, g.pitch, g.bank, q.x + other.offset - r.x, g.base - r.h, v.s - other.s)
  stand('other', 'body', m)
  for (const i of wheels) hang('other', 'wheel' + i, m, turned(0, -other.age * other.speed / rollingRadius, 0, 0, 0, 0))
}
// Sheep on the road, `ewe` and `articulate` of flock.js.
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
    stand('flock', 'torso' + index, torso)
    const graze = rest * (1 - look) * (0.71 + 0.21 * sin(t * 0.75)), shoulder = -0.447 + 0.069 * look
    const gaze = atan2(s - v.s, q.x + x + size * shoulder - r.x - v.offset)
    stand('flock', 'head' + index, times(torso, turned(mix(0.09 * sin(t * 0.85) + 0.052, gaze, look), 0.03 * sin(t * 2.8) + look * 0.104,
      0.144 + 0.058 * sin(t * 2.4) + graze * 0.74 - look * 0.046, shoulder, 0.768 + 0.016 * step * gait - 0.077 * graze, 0.013 + look * 0.114)))
    for (let leg = 0; leg < 4; leg++) {
      const front = leg < 2, side = leg % 2 ? -1 : 1, lx = front ? -0.315 : 0.311, lz = side * (front ? 0.105 : 0.116)
      const p = mod(cycle + [0, 0.5, 0.71, 0.21][leg]!, 1), swing = clamp((p - 0.61) / 0.39)
      const away = (p - 0.305 - smooth(0, 1, swing)) * stride * gait + side * 0.021, lift = 0.091 * sin(PI * swing) ** 2 * gait
      const y = (ground(lx + away, lz) - base) / size + lift, hip = high + 0.476, dy = hip - y - 0.079
      const folded = sqrt(Math.max(0.00068, 0.226 ** 2 - (away * away + dy * dy) * 0.25))
      const bend = front ? -0.01 - folded * 0.15 - lift * 0.85 : 0.016 + folded * 0.39 + lift * 0.47
      const mx = away * 0.5 + bend, my = hip - dy * 0.5 + bend * away / dy
      stand('flock', 'leg' + leg * 3, times(root, about(atan2(mx, hip - my), lx, hip, lz, hypot(mx, hip - my) / 0.228)))
      stand('flock', 'leg' + (leg * 3 + 1), times(root, about(atan2(away - mx, my - y - 0.079), lx + mx, my, lz, hypot(away - mx, my - y - 0.079) / 0.214)))
      stand('flock', 'leg' + (leg * 3 + 2), times(root, about(lift * 4.1 * cos(PI * swing), lx + away, y, lz, 1)))
    }
  })
}
