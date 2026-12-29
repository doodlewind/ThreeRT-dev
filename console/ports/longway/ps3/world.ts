// What stands around the car, as pieces for the renderer (console/ps3/native/areas.h), and the light there.
import * as host from 'node:wasi'
import daylight from '@game/daylight.json'
import built from '@baked/built.json'
import { route, smooth, mix, TILE, LENGTH } from '@game/route.js'
import { params, SUN, LOOK, FILM, AIR, NEAR, SIDE, AROUND, BEAM, AHEAD, CAST, VEIL } from './params.ts'
import { ROAD, ROAD_WOODS, THINGS, THINGS_WOODS, THINGS_WOODS_LATE } from '@console/detail.ts'

// Pieces by file: 0 the ground, 1 the mountains, 2 the sky, 3 what stands there, 4 grass, 5 what is mirrored, 6 water, 7 tunnels and the like.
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
function load(name: string) {
  const data = new ArrayBuffer(host.size(name))
  host.load(name, new Uint8Array(data))
  return data
}
// Where each tile of the ground counts from (pack.mjs).
const anchors = new Float64Array(180 * 2)
for (let id = 0; id < 180; id++) {
  const r = route((id + 0.5) * TILE)
  anchors[id * 2] = Math.round(r.x)
  anchors[id * 2 + 1] = Math.round(r.h)
}
// Level `l` of a file that has three for each 90 m.
function ground(file: number, s: number, piece: number, l: number, instead: number, x: number, h: number) {
  const p = ((piece % 360) + 360) % 360, id = p >> 1
  put(file * STEP + p + 360 * l, instead < 0 ? -1 : file * STEP + p + 360 * instead, anchors[id * 2]! - x, anchors[id * 2 + 1]! - h,
    s - Math.floor(piece / 2) * TILE, 0)
}

// Which mountains each hundred metres see (ranges.mjs), and how finely.
const sight = load('ranges.bin'), table = new Uint32Array(sight, 0, 2 + 325), total = table[0]!, rows = table[1]!
const stations = new Float32Array(sight, (3 + 324) * 4, total), entries = new Uint16Array(sight, (3 + 324 + total) * 4)
const level = new Int8Array(total).fill(-1), before = new Int8Array(total).fill(-1)
// The coarsest of each: together 10 MiB for all that one sees, always there, so that no mountain has a hole.
const coarsest = new Int8Array(total).fill(-1)
for (let i = 0; i < table[2 + rows]!; i++) if ((entries[i]! & 3) > coarsest[entries[i]! >> 2]!) coarsest[entries[i]! >> 2] = entries[i]! & 3
let seenRow = -1
function mountain(entry: number, hidden: number, d: number, x: number, h: number) {
  const i = entry >> 2, l = entry & 3
  put(STEP + entry, before[i]! >= 0 && before[i] !== l ? STEP + i * 4 + before[i]! : -1, -x, -h, d - LENGTH * Math.round((d - stations[i]!) / LENGTH), hidden, 0, STEP + i * 4 + coarsest[i]! + 1)
}

const surroundings = load('around.bin'), sides = new Float32Array(surroundings, 0, 360 * 18), sunny = new Uint8Array(surroundings, 360 * 18 * 4)
const meter = new Float32Array(load('meter.bin'))

// The part of the game's `aerial` (light.js) that is the same everywhere; the rest is in shaders/air.cg.
function air(sun: number, gold: number, height: number) {
  const dry = smooth(0.193, 0.471, sun), glow = 0.05
  params[AIR] = dry * 0.83
  params[AIR + 1] = smooth(0, 0.74, gold)
  params[AIR + 2] = 1 - smooth(0.01, 0.74, gold)
  params[AIR + 3] = dry * (1 - smooth(0.028, 0.64, gold))
  params[AIR + 4] = mix(0.121, 0.71, gold)
  params[AIR + 5] = mix(0.205, 0.53, gold)
  params[AIR + 6] = mix(0.403, 0.48, gold)
  params[AIR + 7] = mix(0.417, 0.601, gold)
  const low = Math.max(0, height), altitude = Math.exp(-low * 0.000927), clear = params[AIR + 2]!
  const marine = 0.000013 + (0.000001 + 0.000038 * mix(altitude * altitude, altitude, params[AIR + 1]!) + 0.000029 * Math.exp(-0.0037 * low) + 0.000027 * glow) * (1 - 0.821 * clear)
  const below = Math.exp(-low / 324), alpine = 0.0000081 + (0.00002 * below + 0.000028 * below ** 3 + 0.000011 * glow * below) * (1 - 0.662 * clear)
  // What of it changes with the height of what one looks at: a table for the vertices (air.cg), in powers of two a metre.
  const { exp, min, max, abs } = Math, wet = 1 - params[AIR + 3]!, unit = -Math.LOG2E
  for (let i = 0; i < 17; i++) {
    const u = (i - 8) / 8, up = abs(u) === 1 ? u * 1e5 : 300 * u / (1 - abs(u)), rise = abs(up) + 0.01, bottom = max(0, min(height, height + up))
    const deep = exp(-bottom * 0.000927), x = deep / (1 + rise * 0.0005), low = exp(-bottom / 324), dz = rise / 324, through = exp(-dz)
    const inversion = exp(-0.0037 * bottom) / (1 + 0.0024 * rise), column = low * ((1 - through) / dz), dust = column * low * low * (1 + through * (1 + through)) / 3
    const sea = wet * (0.000001 + 0.000038 * mix(x * x, x, params[AIR + 1]!) + 0.000029 * inversion), seaGlow = wet * 0.000027
    const hill = (1 - wet) * (0.00002 * column + 0.000028 * dust), hillGlow = (1 - wet) * 0.000011 * column
    params[VEIL + i * 4] = unit * (wet * 0.000013 + (1 - wet) * 0.0000081 + sea + hill)
    params[VEIL + i * 4 + 1] = unit * (seaGlow + hillGlow)
    params[VEIL + i * 4 + 2] = -unit * clear * (0.821 * sea + 0.662 * hill)
    params[VEIL + i * 4 + 3] = -unit * clear * (0.821 * seaGlow + 0.662 * hillGlow)
  }
  for (let k = 0; k < 3; k++) params[NEAR + k] = params[AIR + 4 + k]! * (0.624 + params[AIR + 7]! * glow)
  params[NEAR + 3] = mix(marine, alpine, params[AIR + 3]!)
}
// The light on the car at `d`, which looks along `yaw`.
function light(d: number, gold: number, yaw: number) {
  const at = d / 90, i = Math.floor(at) % 360, j = (i + 1) % 360, w = at - Math.floor(at)
  for (let k = 0; k < 6; k++) for (let c = 0; c < 3; c++) params[AROUND + k * 4 + c] = mix(sides[i * 18 + k * 3 + c]!, sides[j * 18 + k * 3 + c]!, w)
  const t = Math.max(0, d / 2.5 - 0.5), a = Math.floor(t), sun = mix(sunny[a % 12960]!, sunny[(a + 1) % 12960]!, t - a) / 255
  params[AROUND + 3] = sun
  const strong = (3.7 + 0.25 * gold) / Math.PI
  params[BEAM] = strong
  params[BEAM + 1] = strong * (0.879 - 0.39 * gold)
  params[BEAM + 2] = strong * (0.747 - 0.52 * gold)
  params[AHEAD] = w
  // The sun from the car's front, clockwise, in eighths of a turn, between two heights (car.py).
  const x = params[SUN]!, z = params[SUN + 2]!, side = x * Math.cos(yaw) - z * Math.sin(yaw), front = -(x * Math.sin(yaw) + z * Math.cos(yaw))
  const turn = (Math.atan2(side, front) / (2 * Math.PI) + 1) % 1, eighth = turn * 8, e = Math.floor(eighth) % 8, f = eighth - Math.floor(eighth)
  const upper = Math.max(0, Math.min(1, (Math.asin(params[SUN + 1]!) - 0.15) / 0.35))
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
  put(5 * STEP + i, -1, 0, 0, 0, 1, 4)
  put(5 * STEP + j, -1, 0, 0, 0, 1, 5)
}

/** Everything for a frame with the car at station `s` and an eye `up` over the road. */
export function show(r: { s: number; x: number; h: number; d: number; yaw: number }, time: number, up: number, cockpit: boolean) {
  const { s, d, x, h } = r
  const gold = smooth(15900, 26900, d) * smooth(32400, 28400, d)
  const angle = mix(daylight.azimuth, -2.12, smooth(16400, 25200, d) * smooth(32400, 28600, d)), high = mix(daylight.elevation, 0.063, gold)
  params[SUN] = Math.cos(angle) * Math.cos(high)
  params[SUN + 1] = Math.sin(high)
  params[SUN + 2] = Math.sin(angle) * Math.cos(high)
  params[SUN + 3] = gold
  // What the game's meter read there, every hundred metres.
  const m = Math.floor(d / 100) % 324, n = (m + 1) % 324, w = d / 100 - Math.floor(d / 100), k = cockpit ? 2 : 0
  params[LOOK] = 1.122 * mix(meter[m * 4 + k]!, meter[n * 4 + k]!, w)
  params[LOOK + 1] = h
  params[LOOK + 2] = time
  params[LOOK + 3] = s % 9000
  params[FILM] = mix(meter[m * 4 + k + 1]!, meter[n * 4 + k + 1]!, w) / 0.22
  params[FILM + 1] = 0.029
  params[FILM + 2] = Math.random()
  params[FILM + 3] = Math.random()
  params[AHEAD + 3] = params[LOOK]!
  air(params[SUN + 1]!, gold, h + up)
  // The first are fetched first: what is under and before the car, the sky, and then farther and finer.
  count = 0
  const here = Math.floor(s / 90), along = s % 90, woods = d > 15500 && d < 21000
  const road = woods ? ROAD_WOODS : ROAD, things = woods ? THINGS_WOODS : THINGS, near = road[0]!
  const fine = woods && along >= 45 ? THINGS_WOODS_LATE : things[0]!
  for (let k = 0; k < near; k++) ground(0, s, here + k, 0, k ? 1 : 2, x, h)
  light(d, gold, r.yaw)
  const sky = d / 900, one = Math.floor(sky), share = smooth(0, 1, sky - one)
  put(2 * STEP + one % 36, -1, 1, 0, 0, 0)
  put(2 * STEP + (one + 1) % 36, -1, share, 0, 0, share > 0 ? 0 : 1)
  for (let k = near; k < road[2]!; k++) ground(0, s, here + k, k < road[1]! ? 1 : 2, 2, x, h)
  // No camera is more than 10 m behind the car: what it has passed is far soon.
  const passed = along < (woods ? 14 : 25) ? 0 : 1
  for (let k = 1; k < 7; k++) ground(0, s, here - k, k < 2 ? passed : k < 3 ? 1 : 2, k < 2 ? 1 : 2, x, h)
  for (let i = 0; i < built.length; i++) {
    const site = built[i]!, away = d - site[0]! - LENGTH * Math.round((d - site[0]!) / LENGTH)
    if (Math.abs(away) < 1700) put(7 * STEP + i, -1, site[1]! - x, site[2]! - h, away, 0)
  }
  // Where a mountain or a lake is missing one sees the sky; the rest has something coarser instead.
  const row = Math.floor(d / 100) % rows
  if (row !== seenRow) {
    seenRow = row
    before.set(level)
    level.fill(-1)
    for (let i = table[2 + row]!; i < table[3 + row]!; i++) level[entries[i]! >> 2] = entries[i]! & 3
  }
  for (let i = table[2 + row]!; i < table[3 + row]!; i++) mountain(entries[i]!, 0, d, x, h)
  const next = (row + 1) % rows
  for (let i = table[2 + row]!; i < table[3 + row]!; i++) {
    const c = entries[i]! >> 2, l = coarsest[c]!
    if (l !== (entries[i]! & 3)) mountain(c * 4 + l, 1, d, x, h)
  }
  // A few come into sight with the next row, and have nothing coarser to stand in for them.
  for (let i = table[2 + next]!; i < table[3 + next]!; i++) if (level[entries[i]! >> 2]! < 0) {
    const c = entries[i]! >> 2
    mountain(c * 4 + coarsest[c]!, 1, d, x, h)
    mountain(entries[i]!, 1, d, x, h)
  }
  for (let k = 0; k < 20; k++) ground(6, s, here + k, 0, -1, x, h)
  for (let k = 1; k < 7; k++) ground(6, s, here - k, 0, -1, x, h)
  for (let k = 0; k < things[2]!; k++) ground(3, s, here + k, k < fine ? 0 : k < things[1]! ? 1 : 2, k < 2 ? 1 : 2, x, h)
  for (let k = 1; k < 7; k++) ground(3, s, here - k, k < 2 ? passed : k < 3 ? 1 : 2, k < 2 ? 1 : 2, x, h)
  ground(4, s, here, 0, -1, x, h)
  ground(4, s, here + 1, 0, -1, x, h)
  ground(4, s, here - 1, 0, -1, x, h)
  for (let i = table[2 + next]!; i < table[3 + next]!; i++)
    if (level[entries[i]! >> 2]! >= 0 && level[entries[i]! >> 2] !== (entries[i]! & 3)) mountain(entries[i]!, 1, d, x, h)
  host.submit(9, areas, count)
}
