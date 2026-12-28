// The things that move, as records of the renderer's scene.h: a model, a pose,
// a matrix of three rows and four rows for its material.
import * as host from 'node:wasi'
import { MathUtils } from 'three/webgpu'
import { illuminate } from './ground.ts'

const { smoothstep: ramp, clamp } = MathUtils
const { sin, cos, floor, max } = Math
export const models = ['sky', 'space-marine', 'business-woman', 'teacher', 'man-in-t-shirt', 'fisherman', 'red', 'white', 'canopy', 'contact', 'rain', 'under']
const SKY = 0, HERO = 1, CAR = 6, CANOPY = 8, CONTACT = 9, RAIN = 10, UNDER = 11
export const HIDDEN = 1, UNMIRRORED = 2, SHADELESS = 4
const NODE = 32, MOST = 96, POSE = 8
export const nodes = new Float32Array(MOST * NODE), poses = new Float32Array(32 * POSE)
let count = 0, posed = 0

// actors.bin: every walker's model and umbrella, then a hand and two feet for
// each frame of each model.
const CLIPS = [[16, 24, 24], [0, 14, 14]]
const total = 64 + 4 * 28                       // frames of the player, then of each of the four
const table = new Float32Array(16 * 4 + total * 9)
host.load('actors.bin', table)
const first = [0, 64, 92, 120, 148]

export function begin() {
  count = posed = 0
}
export function send() {
  host.submit(7, poses, posed)
  host.submit(4, nodes, count)
}
function node(model: number, pose: number, flags: number) {
  const at = count * NODE
  count++
  nodes.fill(0, at, at + NODE)
  nodes[at] = model
  nodes[at + 1] = pose
  nodes[at + 2] = flags
  return at
}
/** Yaw, then nose down by pitch, then over by roll, about x, y, z. */
function place(at: number, x: number, y: number, z: number, yaw: number, pitch: number, roll: number, scale: number) {
  const s = sin(yaw), c = cos(yaw), u = sin(pitch), v = cos(pitch), a = sin(roll), b = cos(roll)
  nodes[at + 4] = c * v * scale
  nodes[at + 5] = (c * u * a - s * b) * scale
  nodes[at + 6] = (c * u * b + s * a) * scale
  nodes[at + 7] = x
  nodes[at + 8] = s * v * scale
  nodes[at + 9] = (s * u * a + c * b) * scale
  nodes[at + 10] = (s * u * b - c * a) * scale
  nodes[at + 11] = y
  nodes[at + 12] = -u * scale
  nodes[at + 13] = v * a * scale
  nodes[at + 14] = v * b * scale
  nodes[at + 15] = z
}
export function sky() {
  place(node(SKY, -1, SHADELESS), 0, 0, 0, 0, 0, 0, 1)
}

const joint = new Float32Array(9)
/** Two clips at their phases, `share` of the second. Leaves hand and feet in `joint`. */
function pose(model: number, from: number, at: number, to: number, then: number, share: number) {
  const id = posed++, start = first[model]!, clips = CLIPS[model === 0 ? 0 : 1]!
  joint.fill(0)
  for (let k = 0; k < 2; k++) {
    const clip = k === 0 ? from : to, phase = k === 0 ? at : then, part = k === 0 ? 1 - share : share
    const length = clips[clip]!, q = (phase - floor(phase)) * length, i = floor(q), mix = q - i
    let base = 0
    for (let j = 0; j < clip; j++) base += clips[j]!
    for (let n = 0; n < 2; n++) {
      const frame = base + ((i + n) % length), weight = part * (n === 0 ? 1 - mix : mix)
      poses[id * POSE + k * 2 + n] = frame
      poses[id * POSE + 4 + k * 2 + n] = weight
      const row = 64 + (start + frame) * 9
      for (let c = 0; c < 9; c++) joint[c] = joint[c]! + table[row + c]! * weight
    }
  }
  return id
}
/** A soft dark patch where something stands: half length, half width, strength. */
function contact(x: number, y: number, z: number, yaw: number, pitch: number, long: number, wide: number, strength: number, model = CONTACT) {
  const at = node(model, -1, UNMIRRORED | SHADELESS)
  place(at, x, y, z + 0.012, yaw, pitch, 0, 1)
  for (let r = 0; r < 3; r++) {
    nodes[at + 4 + r * 4] = nodes[at + 4 + r * 4]! * long
    nodes[at + 5 + r * 4] = nodes[at + 5 + r * 4]! * wide
  }
  nodes[at + 28] = strength
}
function stand(x: number, y: number, z: number, yaw: number, scale: number, near: number) {
  if (near > 24) return
  const s = sin(yaw), c = cos(yaw), fade = clamp((24 - near) / 8, 0, 1)
  for (let k = 3; k < 9; k += 3) {
    const fx = joint[k]! * scale, fy = joint[k + 1]! * scale, lift = max(0, joint[k + 2]! * scale - 0.09)
    contact(x + c * fx - s * fy, y + s * fx + c * fy, z, yaw, 0, 0.21, 0.115, 0.62 * fade * max(0, 1 - lift * 5))
  }
  contact(x, y, z, yaw, 0, 0.5, 0.42, 0.3 * fade)
}

type Body = { x: number; y: number; z: number; yaw: number; speed: number; cycle: number; seconds: number; turn: number; facing: number }
export function hero(b: Body, eye: number, hidden: boolean) {
  const id = b.speed < 1.49
    ? pose(0, 0, b.seconds * 0.371, 1, b.cycle, ramp(b.speed / 0.931, 0, 1))
    : pose(0, 1, b.cycle, 2, b.cycle, ramp((b.speed - 1.49) / 1.02, 0, 1))
  const at = node(HERO, id, hidden ? HIDDEN : 0)
  place(at, b.x, b.y, b.z, b.yaw, 0, 0, 1)
  illuminate(b.x, b.y, b.z, nodes, at + 16)
  nodes[at + 28] = -b.facing * 0.45 - clamp(b.turn, -3, 3) * 0.06
  stand(b.x, b.y, b.z, b.yaw, 1, eye)
}
/** One of the crowd: `open` lifts and spreads the umbrella of those who carry one. */
export function walker(i: number, x: number, y: number, z: number, yaw: number, cycle: number, open: number, near: number) {
  const model = table[i * 4]!, scale = 1 + 0.036 * sin(i * 13.64)
  const at = node(HERO + model, pose(model, 1, cycle, 2, cycle, ramp((open + 0.018) / 0.55, 0, 1)), 0)
  place(at, x, y, z, yaw, 0, 0, scale)
  illuminate(x, y, z, nodes, at + 16)
  if (table[i * 4 + 1]! + table[i * 4 + 2]! + table[i * 4 + 3]! > 0) {
    // Forward and to the side first, then upright: the pleats stay clear of the face.
    const t = ramp(open, 0, 1), raise = ramp(t, 0, 0.5), settle = ramp(t, 0.5, 1)
    const s = sin(yaw), c = cos(yaw), top = node(CANOPY, -1, 0)
    place(top, x + (joint[0]! * c - joint[1]! * s) * scale, y + (joint[0]! * s + joint[1]! * c) * scale, z + (joint[2]! - 0.055) * scale,
      yaw, 2.537 - 2.847 * raise + 0.62 * (raise - settle), -0.23 + 0.47 * settle, scale)
    for (let k = 0; k < 12; k++) nodes[top + 16 + k] = nodes[at + 16 + k]!
    for (let k = 0; k < 3; k++) nodes[top + 28 + k] = table[i * 4 + 1 + k]! ** 2.2
    nodes[top + 31] = ramp(t, 0.24, 0.75)
  }
  stand(x, y, z, yaw, scale, near)
}
export function car(i: number, m: { x: number; y: number; z: number; yaw: number; pitch: number; roll: number; braking: boolean },
  turn: number, steer: number, beams: boolean) {
  const at = node(CAR + i, -1, 0)
  place(at, m.x, m.y, m.z, m.yaw, m.pitch, m.roll, 1)
  illuminate(m.x, m.y, m.z, nodes, at + 16)
  nodes[at + 28] = cos(turn) - 1
  nodes[at + 29] = sin(turn)
  nodes[at + 30] = sin(steer)
  nodes[at + 31] = (m.braking ? 1 : beams ? 0.4 : 0) + (beams ? 2 : 0)
  contact(m.x, m.y, m.z, m.yaw, m.pitch, 3.1, 1.75, 0.95, UNDER)      // as wide as SPAN of cook/cars.py
}
/** Drops around the eye. The shader makes them fall and wraps them at the edges. */
export function rain(x: number, y: number, z: number, strength: number, seconds: number) {
  const at = node(RAIN, -1, UNMIRRORED | SHADELESS)
  place(at, x, y, z, 0, 0, 0, 1)
  illuminate(x, y, z - 1.6, nodes, at + 16)
  nodes[at + 28] = strength
  nodes[at + 29] = seconds % 4096
}
