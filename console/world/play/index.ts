// A world in pieces on a console: what a game's own script says for each picture, and what becomes of that. The script knows
// no console; which one it is on shows in nothing but how fine the pieces are that ../pack made.
import w from '@baked/world.json'
import * as host from './host.ts'
import * as page from './page.ts'
import * as bodies from './bodies.ts'
import * as words from './words.ts'
import { params, send, GO } from './params.ts'
import { show, type Light, type Station } from './world.ts'
import { hear } from './sound.ts'

export { canvas } from './page.ts'
export { stand, hang, under, mirrors, resting, type Mirror } from './bodies.ts'
export { turned, times, scaled, spun, point, type Matrix } from './places.ts'
export type { Air } from './air.ts'
export type { Light, Station } from './world.ts'

/** What a picture shows. */
export interface Picture {
  /** Where on the way. The eye's place, and that of every body, counts from there: x and up from the way's, z from it backwards. */
  station: Station
  /** three.js's: its matrix, `fov` and `near`. */
  camera: { matrixWorld: { elements: ArrayLike<number> }; fov: number; near: number }
  /** How fast the eye goes, in metres a second: what stands still is blurred by that. */
  going: ArrayLike<number>
  /** Seconds, for what sways and flows. */
  time: number
  /** Where the body in the light of this place looks, as a turn about y. */
  yaw: number
  /** Which of the views that the meter knows this is. */
  view: number
  light: Light
}
export interface Game {
  /** Before the first frame, with somebody there. */
  start?(): void
  /** What the player does. Every frame. */
  controls(): void
  /** So much time goes by. Not while it is paused or waits for the world. */
  tick(dt: number): void
  /** `dt` is 0 while nothing moves. */
  picture(dt: number): Picture
  /** The last thing, for what is heard. */
  sound?(): void
  paused(): boolean
  /** For whoever tests it: a place to go to, and one of its views. */
  seek?(s: number): void
  look?(view: number): void
}

// After a cut the picture stays dark until what is near is there.
let dark = 1, waiting = 1, line = '', left = 0
const lacking = new Float32Array(1), told = new Float32Array(4), was = new Float32Array(4)
/** The eye is elsewhere at once. */
export function cut() { dark = waiting = 1 }
/** A line of text for a while. */
export function notice(text: string) { line = text; left = 2.6 }
/** Whether it is still dark because the world is not there. */
export const waits = () => waiting > 0

const view = new Float32Array(40), WIDE = 16 / 9
// What a graphics chip may take of the time that a picture stays: all but a thirtieth or so.
const BUDGET = 0.93 * 1000 / w.fps
// How far everything goes by while the shutter is open, for ../shaders/present.f.cg: a whole frame of 30, as with a film
// camera's half of one in 24 and the eye's own. A point `z` before the eye moves by (p_go.xy + p_go.zw * where it is) * 3 / z of the picture.
function shutter(m: ArrayLike<number>, going: ArrayLike<number>, fov: number) {
  const c = [0, 1, 2].map((k) => m[k * 4]! * going[0]! + m[k * 4 + 1]! * going[1]! + m[k * 4 + 2]! * going[2]!), t = Math.tan(fov * Math.PI / 360), far = 1 / 30 / 3 / 2
  params[GO] = -c[0]! / (t * WIDE) * far
  params[GO + 1] = c[1]! / t * far
  params[GO + 2] = -c[2]! * far
  params[GO + 3] = c[2]! * far
}
// Depth has 24 bits here for as many kilometres as a browser's floats: what is nearest of all goes.
const NEAR = 4.4, still = [0, 0, 0]

export function run(game: Game) {
  let first = true
  host.frame((dt, buttons, lx, ly, rx, ry) => {
    page.turn(dt!, buttons!, lx!, ly!, rx!, ry!)
    if (first) { first = false; game.start?.() }
    game.controls()
    host.receive(host.TOLD, told)
    if (told[0] !== was[0]) game.seek?.(told[0]!)
    if (told[1] !== was[1]) game.look?.(told[1]!)
    was.set(told)
    host.receive(host.MISSING, lacking)
    // Half a second a hundred pieces, or so.
    if (waiting && ++waiting > 8 && (lacking[0]! < 40 || waiting > 900)) waiting = 0
    if (!waiting) dark = Math.max(0, dark - dt! * 1.4)
    const stands = game.paused(), moves = !stands && !waiting && !told[2]
    if (moves) game.tick(dt!)
    bodies.begin()
    const p = game.picture(stands ? 0 : dt!), m = p.camera.matrixWorld.elements, fov = p.camera.fov
    bodies.send()
    shutter(m, moves ? p.going : still, fov)
    view.set([m[0]!, m[1]!, m[2]!, m[4]!, m[5]!, m[6]!, -m[8]!, -m[9]!, -m[10]!, m[12]!, m[13]!, m[14]!,
      fov, p.camera.near * NEAR, w.far, 4, 0, 1, 0, 0, 1, 14, 60, 0, 0, 1, 0, 0, 0, 0, BUDGET, 0, 1, 0, 0, 0, 0, 1, 0])
    show(p.station, p.time, p.yaw, p.view, p.light)
    curtain(dt!, stands)
    game.sound?.()
    hear(dt!)
    host.submit(host.VIEW, view, 1)
    send()
  })
}
function curtain(dt: number, stands: boolean) {
  if (dark > 0) words.fill(0, 0, 1280, 720, 0.012, 0.014, 0.018, dark)
  const wanted = waits() ? lacking[0]! : 0
  if (wanted > 0) {
    words.centred(w.title, 318, 54, 1)
    words.fill(640 - 110, 408, 220 * (1 - Math.min(1, wanted / 700)), 2, 0.9, 0.86, 0.78, 0.8)
  }
  left = Math.max(0, left - dt)
  const text = stands ? 'Paused' : line, alpha = stands ? 1 : Math.min(1, left * 2)
  if (alpha > 0) words.centred(text, 628, 34, alpha)
  words.send()
}
