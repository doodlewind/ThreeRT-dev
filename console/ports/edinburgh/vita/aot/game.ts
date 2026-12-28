// The Vita's entry. walk/simulation.ts is the whole walk, as in the browser. This file says what the buttons mean and hands
// the renderer the walk's state as a row of numbers, which src/state.rs reads by the same names.
import { inside, elevation, frame, submit } from 'node:wasi'
import { length, write } from 'threert:state'
import { idle } from '../../walk/actions.ts'
import { courtFloor } from '../../walk/close-grade.ts'
import { simulate } from '../../walk/simulation.ts'

const { state, press, advance } = simulate({ inside, elevation: (x, y) => courtFloor(x, y) ?? elevation(x, y) }, { aspect: 960 / 544 })
const row = new Float32Array(length)

/** As src/walk.rs hands them on. Those above SQUARE are its chords and the USB tools' moods. */
const PAD = { start: 8, up: 16, right: 32, down: 64, left: 128, l: 256, r: 512, triangle: 4096, circle: 8192, cross: 16384, square: 32768,
  restart: 1 << 16, distance: 1 << 17, moods: 1 << 18 }
const MOODS = [0, 5, 2, 3, 4]
let held = 0, mood = 0
const input = idle()
/** The words of walk/actions.ts for this pad. */
function pressed(edge: number) {
  const shift = (held & PAD.r) !== 0
  if (edge & PAD.start) press('pause')
  if (edge & PAD.right) press('next')
  if (edge & PAD.left) press('previous')
  if (edge & PAD.l) press(shift ? 'arcade' : 'lights')
  if (edge & PAD.triangle) {
    if (shift) {
      press('mood', mood)
      mood = (mood + 1) % 6
    } else press('night')
  }
  if (edge & PAD.circle) press(shift ? 'car' : 'recentre')
  if (edge & PAD.cross) {
    if (shift) press('film')
    press('tour')
  }
  if (edge & PAD.square) press(shift ? 'headlights' : 'weather')
  if (edge & PAD.restart) press('restart')
  if (edge & PAD.distance) press('distance')
  for (let i = 0; i < MOODS.length; i++) if (edge & (PAD.moods << i)) press('mood', MOODS[i]!)
}
/** `stop` is 0, or one more than the stop to begin at. */
frame((dt, buttons, lx, ly, rx, ry, stop) => {
  if (stop > 0) {
    press('stop', stop - 1)
    held = 0
  }
  const edge = buttons & ~held
  held = buttons
  pressed(edge)
  input.move.x = lx
  input.move.y = ly
  input.look.x = rx
  input.look.y = ry
  input.zoom = (buttons & PAD.down ? 1 : 0) - (buttons & PAD.up ? 1 : 0)
  input.run = (buttons & PAD.r) !== 0
  advance(dt, input)
  write(state, row)
  submit(row)
})
