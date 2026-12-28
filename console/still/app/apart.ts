// A game whose script runs in an engine of its own, beside the compiled player: on a device where the game's HUD is a script
// too (docs/HUD.md), and both have to mean the same objects. What a picture shows crosses over as a row of numbers. The
// engine's side is `serve`, and to the player `far` is a game like any other.
import * as host from 'node:wasi'
import { still, type Colour, type Hands, type Light, type Picture, type Place, type Play } from '../../../packages/three/src/prepare/play.ts'
import { world } from './ground.ts'
import { buttons, hand } from './pad.ts'

/** The channels: a row to the renderer, which hands it to the player, and the wish to end. Then the names of the axes that the
 *  game has hands for, and the other way the level of each. */
const ROW = 8, HANDS = 9, FAR = 2, LEAVE = 255
/** What a row begins with: how many bodies are shown, how many parts of the sky there are or -1 without light, groups of lamps,
 *  whether there is a glare and whether there is a disc. */
const HEAD = 5

type One = (value: number) => number
function place(to: Place, one: One) {
  to.x = one(to.x)
  to.y = one(to.y)
  to.z = one(to.z)
}
function colour(to: Colour, one: One) {
  to.r = one(to.r)
  to.g = one(to.g)
  to.b = one(to.b)
}
/** Every number of a picture in one order, for both ways: what `one` returns stays in it. */
function through(picture: Picture, one: One) {
  place(picture.eye, one)
  picture.yaw = one(picture.yaw)
  picture.pitch = one(picture.pitch)
  picture.fov = one(picture.fov)
  picture.at = one(picture.at)
  const { light, shown } = picture
  if (light) {
    light.exposure = one(light.exposure)
    place(light.towards, one)
    colour(light.sun, one)
    if (light.glare) colour(light.glare, one)
    if (light.disc) colour(light.disc, one)
    for (const part of light.sky) colour(part, one)
    for (const group of light.lamps) colour(group, one)
    colour(light.haze, one)
    light.reach = one(light.reach)
    light.wetness = one(light.wetness)
    light.rain = one(light.rain)
  }
  for (const it of shown) {
    it.body = one(it.body)
    it.hidden = one(it.hidden ? 1 : 0) > 0
    place(it, one)
    it.yaw = one(it.yaw)
    it.pitch = one(it.pitch)
    it.roll = one(it.roll)
    it.clip = one(it.clip)
    it.phase = one(it.phase)
    it.into = one(it.into)
    it.then = one(it.then)
    it.share = one(it.share)
    it.on = one(it.on)
    it.joint = one(it.joint)
  }
}
const none = (): Colour => ({ r: 0, g: 0, b: 0 })
/** A picture with room for as much as the head of a row says. */
function room(head: Float64Array): Picture {
  const [bodies, skies, lamps, glare, disc] = head as unknown as number[], list = (n: number) => Array.from({ length: n }, none)
  const picture: Picture = { eye: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, fov: 0, at: 0, shown: Array.from({ length: bodies! }, () => still(0)) }
  if (skies! < 0) return picture
  const light: Light = { exposure: 1, towards: { x: 0, y: 1, z: 0 }, sun: none(), sky: list(skies!), lamps: list(lamps!), haze: none(), reach: 1, wetness: 0, rain: 0 }
  if (glare) light.glare = none()
  if (disc) light.disc = none()
  picture.light = light
  return picture
}
/** How many numbers a picture has. */
function count(picture: Picture): number {
  let n = 0
  through(picture, (value) => { n++; return value })
  return n
}

/** What the device's controller wants, before a step. */
function controlled(hands: Hands) {
  const names = Object.keys(hands), all = names.join('\0'), now = new Float32Array(names.length), was = new Float32Array(names.length)
  host.submit(HANDS, Uint8Array.from(all, (c) => c.charCodeAt(0)), all.length)
  return () => {
    if (host.receive(HANDS, now)) for (let i = 0; i < names.length; i++) if (now[i] !== was[i]) hands[names[i]!]!((was[i] = now[i]!))
  }
}
/** Runs a game in the engine. Its first picture goes over before the first step. */
export function serve(play: Play) {
  const { picture, advance, hands = {} } = play({ ...world, leave: () => host.submit(LEAVE, new Uint8Array(1), 1) }), { light, shown } = picture, pad = hand()
  const row = new Float64Array(HEAD + count(picture))
  row.set([shown.length, light ? light.sky.length : -1, light ? light.lamps.length : 0, light?.glare ? 1 : 0, light?.disc ? 1 : 0])
  let n = 0
  const send = () => {
    n = HEAD
    through(picture, (value) => (row[n++] = value))
    host.submit(ROW, row, 1)
  }
  send()
  const apply = controlled(hands)
  host.frame((dt, held, lx, ly, rx, ry) => {
    apply()
    advance(dt!, pad(buttons(held!), lx!, ly!, rx!, ry!))
    send()
  })
}

/** That game for the player: what it shows is what came over last. */
export const far: Play = () => {
  const head = new Float64Array(HEAD)
  if (!host.receive(FAR, head)) throw new Error('no picture came from the game')
  const picture = room(head), row = new Float64Array(HEAD + count(picture))
  let n = 0
  const take = () => {
    host.receive(FAR, row)
    n = HEAD
    through(picture, () => row[n++]!)
  }
  take()
  return { picture, advance: take }
}
