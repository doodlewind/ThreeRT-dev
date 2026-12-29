// What stands around a place on the way, as pieces for the renderer (console/ps3/native/areas.h), and the light there: the
// first are fetched first. ../pack made the pieces and wrote world.json, with what the console has room and time for.
import w from '@baked/world.json'
import * as host from './host.ts'
import { params, SUN, LOOK, FILM, SIDE, AROUND, BEAM, AHEAD, CAST } from './params.ts'
import { air, type Air } from './air.ts'

/** A place on the way: how far along it in all and on this round, and where that is. */
export interface Station { s: number; d: number; x: number; h: number }
/** The light there: towards the sun, its colour on a white surface that faces it, and the air. */
export interface Light { sun: ArrayLike<number>; beam: ArrayLike<number>; air?: Air }
const CLEAR: Air = { colour: [0, 0, 0], glow: 0, narrow: 0, here: 0, thick: () => [0, 0, 0, 0] }

const { piece: PIECE, around: PIECES, length: LENGTH, reach } = w, PER_TILE = w.tile / PIECE
// The files (../pack), by what they hold.
const GROUND = 0, RANGES = 1, SKY = 2, THINGS = 3, GRASS = 4, AROUND_FILE = 5, WATER = 6, SITES = 7
const STEP = 8192, MOST = 2048, areas = new Float32Array(MOST * 8)
let count = 0
function put(area: number, instead: number, x: number, y: number, z: number, hidden: number, unit = 0, last = 0) {
  if (count === MOST) return
  const i = count++ * 8
  areas[i] = area
  areas[i + 1] = instead
  areas[i + 2] = x
  areas[i + 3] = y
  areas[i + 4] = z
  areas[i + 5] = hidden
  areas[i + 6] = unit
  areas[i + 7] = last
}
const { floor, round, min, max, cos, sin } = Math
const mix = (a: number, b: number, k: number) => a + (b - a) * k
const smooth = (a: number, b: number, x: number) => { const v = max(0, min(1, (x - a) / (b - a))); return v * v * (3 - 2 * v) }
/** The way round that is shorter. */
const nearest = (d: number) => d - LENGTH * round(d / LENGTH)

// Level `l` of a file that has some for each piece.
const anchors = w.anchors as number[]
function ground(file: number, s: number, piece: number, l: number, instead: number, x: number, h: number) {
  const p = ((piece % PIECES) + PIECES) % PIECES, id = floor(p / PER_TILE)
  put(file * STEP + p + PIECES * l, instead < 0 ? -1 : file * STEP + p + PIECES * instead, anchors[id * 2]! - x, anchors[id * 2 + 1]! - h,
    s - floor(piece / PER_TILE) * w.tile, 0)
}

// Which of the ranges one sees from each stretch of the way, and how finely (../pack/ranges.mjs).
const sight = host.needed('ranges.bin'), size = new Uint32Array(sight, 0, 2), total = size[0]!, rows = size[1]!, table = new Uint32Array(sight, 0, 3 + rows)
const stations = new Float32Array(sight, (3 + rows) * 4, total), entries = new Uint16Array(sight, (3 + rows + total) * 4)
const level = new Int8Array(total).fill(-1), before = new Int8Array(total).fill(-1)
// The coarsest of each are small and always there, so that nothing far has a hole.
const coarsest = new Int8Array(total).fill(-1)
for (let i = 0; i < table[2 + rows]!; i++) if ((entries[i]! & 3) > coarsest[entries[i]! >> 2]!) coarsest[entries[i]! >> 2] = entries[i]! & 3
let seenRow = -1
// Their places count from where the way begins.
function range(entry: number, hidden: number, d: number, x: number, h: number) {
  const i = entry >> 2, l = entry & 3
  put(RANGES * STEP + entry, before[i]! >= 0 && before[i] !== l ? RANGES * STEP + i * 4 + before[i]! : -1, -x, -h, d - LENGTH * round((d - stations[i]!) / LENGTH), hidden, 0, RANGES * STEP + i * 4 + coarsest[i]! + 1)
}

const surroundings = host.needed('around.bin'), sides = new Float32Array(surroundings, 0, PIECES * 18), sunny = new Uint8Array(surroundings, PIECES * 18 * 4), SUNNY = LENGTH / sunny.length
const meter = new Float32Array(host.needed('meter.bin')), METER = LENGTH / w.meter.rows, VIEWS = w.meter.views
/** What the game's own meter read at a place, for one of its views. */
function exposure(d: number, view: number) {
  const m = floor(d / METER) % w.meter.rows, n = (m + 1) % w.meter.rows, k = d / METER - floor(d / METER), at = (r: number, c: number) => meter[(r * VIEWS + view) * 2 + c]!
  params[LOOK] = w.meter.exposure * mix(at(m, 0), at(n, 0), k)
  params[FILM] = mix(at(m, 1), at(n, 1), k) / w.meter.shoulder
}
// The light on a body at `d` that looks along `yaw`.
const [HIGH, LOW] = w.sun as [number, number]
function light(d: number, beam: ArrayLike<number>, yaw: number) {
  const at = d / PIECE, i = floor(at) % PIECES, j = (i + 1) % PIECES, k = at - floor(at)
  for (let side = 0; side < 6; side++) for (let c = 0; c < 3; c++) params[AROUND + side * 4 + c] = mix(sides[i * 18 + side * 3 + c]!, sides[j * 18 + side * 3 + c]!, k)
  const t = max(0, d / SUNNY - 0.5), a = floor(t), sun = mix(sunny[a % sunny.length]!, sunny[(a + 1) % sunny.length]!, t - a) / 255
  params[AROUND + 3] = sun
  for (let c = 0; c < 3; c++) params[BEAM + c] = beam[c]!
  params[AHEAD] = k
  // The sun from the body's front, clockwise, in eighths of a turn, between two heights (../pack/bodies.py).
  const x = params[SUN]!, z = params[SUN + 2]!, side = x * cos(yaw) - z * sin(yaw), front = -(x * sin(yaw) + z * cos(yaw))
  const turn = (Math.atan2(side, front) / (2 * Math.PI) + 1) % 1, eighth = turn * 8, e = floor(eighth) % 8, f = eighth - floor(eighth)
  const upper = max(0, min(1, (Math.asin(params[SUN + 1]!) - LOW) / (HIGH - LOW)))
  params.fill(0, SIDE, SIDE + 16)
  for (let row = 0; row < 16; row += 8) {
    const share = row ? 1 - upper : upper
    params[SIDE + row + e]! += share * (1 - f)
    params[SIDE + row + (e + 1) % 8]! += share * f
  }
  const sky = params[AROUND + 9]!, direct = params[BEAM + 1]! * params[SUN + 1]!
  params[CAST] = turn + 0.5 / 64
  params[CAST + 1] = sun
  params[CAST + 2] = sky / (sky + direct)
  put(AROUND_FILE * STEP + i, -1, 0, 0, 0, 1, 4)
  put(AROUND_FILE * STEP + j, -1, 0, 0, 0, 1, 5)
}
const inside = (d: number, list: number[][]) => list.some((r) => d > r[0]! && d < r[1]!)

/** Everything for a frame at a place, `time` seconds in, with a body there that looks along `yaw`; `view` is the meter's. */
export function show(r: Station, time: number, yaw: number, view: number, sky: Light) {
  const { s, d, x, h } = r
  for (let k = 0; k < 3; k++) params[SUN + k] = sky.sun[k]!
  exposure(d, view)
  params[LOOK + 1] = h
  params[LOOK + 2] = time
  params[LOOK + 3] = s % 9000
  params[FILM + 1] = w.meter.grain
  params[FILM + 2] = Math.random()
  params[FILM + 3] = Math.random()
  params[AHEAD + 3] = params[LOOK]!
  air(sky.air ?? CLEAR, w.haze)
  // What is under and before the eye, the sky, and then farther and finer.
  count = 0
  const here = floor(s / PIECE), along = s % PIECE, dense = inside(d, w.dense)
  const road = dense ? reach.dense.ground : reach.ground, things = dense ? reach.dense.things : reach.things, near = road[0]!
  const fine = dense && along >= PIECE / 2 ? reach.dense.late : things[0]!
  for (let k = 0; k < near; k++) ground(GROUND, s, here + k, 0, k ? 1 : 2, x, h)
  light(d, sky.beam, yaw)
  const from = d / w.skies.every, one = floor(from), share = smooth(0, 1, from - one)
  put(SKY * STEP + one % w.skies.count, -1, 1, 0, 0, 0)
  put(SKY * STEP + (one + 1) % w.skies.count, -1, share, 0, 0, share > 0 ? 0 : 1)
  for (let k = near; k < road[2]!; k++) ground(GROUND, s, here + k, k < road[1]! ? 1 : 2, 2, x, h)
  // What one has passed is far soon.
  const passed = along < (dense ? w.behind.dense : w.behind.open) ? 0 : 1
  for (let k = 1; k < 7; k++) ground(GROUND, s, here - k, k < 2 ? passed : k < 3 ? 1 : 2, k < 2 ? 1 : 2, x, h)
  for (let i = 0; i < w.sites.length; i++) {
    const site = w.sites[i]!, away = nearest(d - site[0]!)
    if (Math.abs(away) < w.siteReach) put(SITES * STEP + i, -1, site[1]! - x, site[2]! - h, away, 0)
  }
  // Where a range or a lake is missing one sees the sky; the rest has something coarser instead.
  const row = floor(d / (LENGTH / rows)) % rows
  if (row !== seenRow) {
    seenRow = row
    before.set(level)
    level.fill(-1)
    for (let i = table[2 + row]!; i < table[3 + row]!; i++) level[entries[i]! >> 2] = entries[i]! & 3
  }
  for (let i = table[2 + row]!; i < table[3 + row]!; i++) range(entries[i]!, 0, d, x, h)
  const next = (row + 1) % rows
  for (let i = table[2 + row]!; i < table[3 + row]!; i++) {
    const c = entries[i]! >> 2, l = coarsest[c]!
    if (l !== (entries[i]! & 3)) range(c * 4 + l, 1, d, x, h)
  }
  // A few come into sight with the next row, and have nothing coarser to stand in for them.
  for (let i = table[2 + next]!; i < table[3 + next]!; i++) if (level[entries[i]! >> 2]! < 0) {
    const c = entries[i]! >> 2
    range(c * 4 + coarsest[c]!, 1, d, x, h)
    range(entries[i]!, 1, d, x, h)
  }
  for (let k = 0; k < reach.water; k++) ground(WATER, s, here + k, 0, -1, x, h)
  for (let k = 1; k < 7; k++) ground(WATER, s, here - k, 0, -1, x, h)
  for (let k = 0; k < things[2]!; k++) ground(THINGS, s, here + k, k < fine ? 0 : k < things[1]! ? 1 : 2, k < 2 ? 1 : 2, x, h)
  for (let k = 1; k < 7; k++) ground(THINGS, s, here - k, k < 2 ? passed : k < 3 ? 1 : 2, k < 2 ? 1 : 2, x, h)
  for (const k of [0, 1, -1]) ground(GRASS, s, here + k, 0, -1, x, h)
  for (let i = table[2 + next]!; i < table[3 + next]!; i++)
    if (level[entries[i]! >> 2]! >= 0 && level[entries[i]! >> 2] !== (entries[i]! & 3)) range(entries[i]!, 1, d, x, h)
  host.submit(host.PIECES, areas, count)
}
