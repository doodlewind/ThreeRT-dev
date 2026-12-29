// What moves: the bodies that the bake took apart, each with what hangs on it.
import list from '@baked/bodies.json'
import * as host from './host.ts'
import { point, rows, times, type Matrix } from './places.ts'

/** For each body the places of its parts in it, by columns, as it stood in the bake. */
const rest = list.rest as Record<string, Record<string, number[]>>, models = list.models as string[]
host.submit(host.MODELS, host.words(models), 0)
const MOST = 96, nodes = new Float32Array(32 * MOST)
let count = 0
/** One part, at a place of its own. */
export function stand(body: string, part: string, at: Matrix) {
  draw(models.indexOf(body + '-' + part), at)
}
function draw(model: number, at: Matrix) {
  if (model < 0 || count === MOST) return
  const o = count++ * 32
  nodes.fill(0, o, o + 32)
  nodes[o] = model
  nodes[o + 1] = -1
  nodes[o + 2] = 4
  nodes.set(at, o + 4)
}
/** The place of a part in its body. */
const known = new Map<string, Matrix>()
export function resting(body: string, part: string): Matrix {
  const key = body + '-' + part
  let m = known.get(key)
  if (!m) known.set(key, (m = rows(rest[body]![part]!)))
  return m
}
/** A part where the bake found it in a body that is at `at`, turned by `by` there. */
export const hang = (body: string, part: string, at: Matrix, by?: Matrix) => stand(body, part, times(at, by ? times(resting(body, part), by) : resting(body, part)))
/** What a body keeps from the ground under it: a sheet a little over that. */
export function under(at: Matrix) {
  const over = at.slice()
  over[7]! += 0.012
  draw(models.indexOf('shadow'), over)
}

/** What one sees in a mirror: from where in its body, towards what, how high its angle is in degrees, and its size in texels. */
export interface Mirror { eye: ArrayLike<number>; aim: ArrayLike<number>; fov: number; w: number; h: number }
const WIDE = 512, HIGH = 256, windows = new Float32Array(2 * 20)
let turn = 0, shown = 0
/** Two at the most, of which one gets a new picture in each frame. */
export function mirrors(at: Matrix, all: Mirror[]) {
  shown = Math.min(2, all.length)
  for (let i = 0; i < shown; i++) {
    const m = all[i]!, eye = point(at, m.eye[0]!, m.eye[1]!, m.eye[2]!), aim = point(at, m.aim[0]!, m.aim[1]!, m.aim[2]!)
    let f = [aim[0] - eye[0], aim[1] - eye[1], aim[2] - eye[2]]
    const l = Math.hypot(f[0]!, f[1]!, f[2]!)
    f = f.map((x) => x / l)
    const h = Math.hypot(f[0]!, f[2]!), right = [-f[2]! / h, 0, f[0]! / h]
    const up = [right[1]! * f[2]! - right[2]! * f[1]!, right[2]! * f[0]! - right[0]! * f[2]!, right[0]! * f[1]! - right[1]! * f[0]!]
    const fit = Math.min(1, WIDE / m.w, HIGH / m.h), even = (n: number) => Math.floor(n * fit / 4) * 4
    windows.set([...right, ...up, ...f, ...eye, m.fov, 3, even(m.w), even(m.h), 8 + i, turn === i ? 1 : 0], i * 20)
  }
}
export function begin() {
  count = shown = 0
  turn ^= 1
}
export function send() {
  host.submit(host.WINDOWS, windows, shown)
  host.submit(host.NODES, nodes, count)
}
