// The PS3 entry. walk/simulation.ts is the whole walk, as in the browser. This file says what the buttons mean and hands
// the renderer one frame of plain numbers.
import * as host from 'node:wasi'
import { idle } from '../walk/actions.ts'
import { simulate } from '../walk/simulation.ts'
import { baked, light, lampCount, lights, meter, params, rows, sun } from './look.ts'
import { places, street } from './ground.ts'
import * as nodes from './nodes.ts'
import * as town from './town.ts'
import * as hud from './hud.ts'

const text = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)))
const picture = new Uint8Array(32 * 18 * 4), shown = new Float32Array(256)
host.load('meter.bin', shown)
const { state, press, advance } = simulate(street)

const PAD = { select: 1, l3: 2, r3: 4, start: 8, up: 16, right: 32, down: 64, left: 128, l2: 256, r2: 512, l1: 1024, r1: 2048,
  triangle: 4096, circle: 8192, cross: 16384, square: 32768 }
let held = 0, mood = 0, page = false
// A file `loop.bin` that begins with a 1 keeps the guided walk going: it starts by
// itself, begins again at its end, and returns 20 s after the last touch of the pad.
const loop = new Uint8Array(1)
host.load('loop.bin', loop)
let untouched = 1e6
/** The words of walk/actions.ts for this pad. */
function pressed(edge: number) {
  const shift = (held & PAD.r1) !== 0
  if (edge & PAD.select) page = !page
  if (edge & PAD.start) press('pause')
  if (edge & PAD.right) press('next')
  if (edge & PAD.left) press('previous')
  if (edge & PAD.l1) press(shift ? 'arcade' : 'lights')
  if (edge & PAD.triangle) {
    if (shift) {
      press('mood', mood)
      mood = (mood + 1) % 6
    } else press('night')
  }
  if (edge & PAD.circle) press(shift ? 'car' : 'recentre')
  if (edge & PAD.cross) press(shift ? 'film' : 'tour')
  if (edge & PAD.square) press(shift ? 'headlights' : 'weather')
  if (edge & PAD.r3) press('restart')
  if (edge & PAD.l3) press('distance')
}
const input = idle()

const view = new Float32Array(40)
// Glow, vignette, the grey the glow begins at, what it gains from there; z is up.
view.set([0.05, 0.1, 0.87, 9, 0, 0, 1], 32)
host.submit(0, text(rows.join('\0') + '\0\0'), 0)
host.submit(6, text(nodes.models.join('\0') + '\0\0'), 0)
function plane(x: number, y: number) {
  // The street's own slope over a few metres. A level mirror would drift off it.
  const z = street.elevation(x, y) || 87
  const at = (a: number, b: number) => street.elevation(x + a, y + b)
  const slope = (p: number, q: number) => (p && q ? Math.max(-0.12, Math.min(0.12, (p - q) / 12)) : 0)
  const u = slope(at(6, 0), at(-6, 0)), v = slope(at(0, 6), at(0, -6))
  const n = 1 / Math.hypot(u, v, 1)
  view[24] = -u * n
  view[25] = -v * n
  view[26] = n
  view[27] = -(-u * x - v * y + z) * n
}
host.frame((dt, buttons, lx, ly, rx, ry) => {
  const edge = buttons & ~held
  held = buttons
  pressed(edge)
  untouched = buttons || lx || ly || rx || ry ? 0 : untouched + dt
  if (loop[0] && state.tour < 0 && untouched > 20) press('tour')
  input.move.x = lx
  input.move.y = ly
  input.look.x = rx * Math.abs(rx)
  input.look.y = ry * Math.abs(ry)
  input.zoom = (buttons & PAD.down ? 1 : 0) - (buttons & PAD.up ? 1 : 0)
  input.run = (buttons & PAD.r2) !== 0
  const restart = advance(dt, input)
  const { weather: s, player: b, camera: v } = state
  if (host.receive(0, picture)) meter(picture, shown, dt, restart)
  light(state, places)
  const cy = Math.cos(v.yaw), sy = Math.sin(v.yaw), cp = Math.cos(v.pitch), sp = Math.sin(v.pitch)
  view.set([sy, -cy, 0, -cy * sp, -sy * sp, cp, cy * cp, sy * cp, sp, v.x, v.y, v.eye], 0)
  view.set([v.fov, 0.085, 790, 1, sun[0]!, sun[1]!, sun[2]!, sun[2]! > 0.004 ? 1 : 0, 16, 62, 110, 0], 12)
  plane(v.x + cy * 4, v.y + sy * 4)
  // Wet stone blurs what it mirrors, so that needs less detail than its pixels show.
  view.set([1, s.wet > 0.02 ? 0.7 : 0, 31], 28)
  nodes.begin()
  nodes.sky()
  nodes.hero(b, Math.hypot(b.x - v.x, b.y - v.y), v.range < 0.55)
  town.draw(state)
  if (s.rain > 0.005) nodes.rain(v.x, v.y, v.eye, s.rain, s.seconds)
  host.submit(1, view, 1)
  host.submit(2, params, rows.length)
  host.submit(3, lights, lampCount)
  host.submit(8, baked, 1)
  nodes.send()
  hud.draw(page, state, dt)
})
