// The light of the walk (walk/sky.ts, walk/lamps.ts) as numbers for the PS3 shaders. Exposure is folded into every colour
// here, so a pixel only adds light up and looks up the tone curve.
import { baked as hours } from '../state.ts'
import { clamp, lerp, smoothstep as ramp } from '../walk/math.ts'
import type { State } from '../walk/simulation.ts'
import type { Colour } from '../walk/sky.ts'

type RGB = [number, number, number]
/** Rows of parameters in the order of `rows`, four floats each. */
export const rows = [
  'p_sky', 'p_tilt', 'p_sun', 'p_warm', 'p_power', 'p_haze', 'p_wet', 'p_basin',
  'p_zenith', 'p_horizon', 'p_forward', 'p_disc', 'p_mix', 'p_glow',
]
export const params = new Float32Array(rows.length * 4)
/** Towards the sun, in the survey's axes. */
export const sun = [0, 0, 1]
export const lampCount = 16
/** What the channels of cook/tracing.py are worth without exposure, for what
 * rays hit: scene_baked of the renderer's scene.h. */
export const baked = new Float32Array(44)
/** One record a lamp: place, range, power over pi and range squared. */
export const lights = new Float32Array(lampCount * 8)
/** What ground.ts needs of it for things that move. */
export const now = { street: 0, manual: 0, late: 0 }

const mix = (a: RGB, b: RGB, t: number): RGB => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]
const scale = (a: RGB, k: number): RGB => [a[0] * k, a[1] * k, a[2] * k]
function put(row: number, c: RGB, w: number) {
  params[row * 4] = c[0]
  params[row * 4 + 1] = c[1]
  params[row * 4 + 2] = c[2]
  params[row * 4 + 3] = w
}
/** Mean of the cloud map over a surface that faces up, weighted by cosine. */
const cloud = 1.56
const warm: RGB = [1, 0.55, 0.23]

/** Exposure in stops, metered as in walk/start.ts: a weighted mean of the
 * picture's log light, held to the same bounds and speeds. */
let stops = 0.6
const GLANCE_W = 32, GLANCE_H = 18, GREY = Math.log2(0.103), LEAST = Math.log2(0.75), MOST = Math.log2(3.16)
const weights = new Float32Array(GLANCE_W * GLANCE_H)
let total = 0
for (let i = 0; i < weights.length; i++) {
  const x = ((i % GLANCE_W) + 0.5) / GLANCE_W - 0.5, y = (Math.floor(i / GLANCE_W) + 0.5) / GLANCE_H - 0.5
  weights[i] = Math.exp(-9 * (x * x + y * y)) + 0.17
  total += weights[i]!
}
/** What the shown pictures were exposed with: a glance is two frames old. */
const history = [0.6, 0.6, 0.6]
let settling = 6
/** `picture`: 32 by 18 cells of A, R, G, B. `shown`: log2 light behind every display grey. */
export function meter(picture: Uint8Array, shown: Float32Array, dt: number, cut: boolean) {
  if (cut) settling = 6
  let sum = 0
  for (let i = 0, k = 0; i < weights.length; i++, k += 4) {
    const grey = 0.2126 * picture[k + 1]! + 0.7152 * picture[k + 2]! + 0.0722 * picture[k + 3]!
    sum += weights[i]! * clamp(shown[Math.floor(grey + 0.5)]! - 0.0909 - history[0]!, -10, 3)
  }
  const goal = clamp(GREY - sum / total, LEAST, MOST)
  if (settling > 0) {
    settling--
    if (settling < 3) stops = goal
  } else stops = lerp(stops, goal, 1 - 2 ** (-dt / (goal > stops ? 0.42 : 0.16)))
  history[0] = history[1]!
  history[1] = history[2]!
  history[2] = stops
}

/** The hours the bounce was baked for (cook/still.py): of the dry street and of the one after the rain. */
const [early, after] = hours
const rgb = (c: Colour): RGB => [c.r, c.g, c.b]

/** `places` holds x, y, z, range, candela and bank for every lamp of the survey. */
export function light({ weather: s, sky, lamps }: State, places: Float32Array) {
  sun[0] = sky.sun.x
  sun[1] = -sky.sun.z
  sun[2] = sky.sun.y
  const { brightness, density, power: intensity } = sky
  const zenith = rgb(sky.zenith), horizon = rgb(sky.horizon), colour = rgb(sky.sunlight), air = rgb(sky.haze)
  const up = scale(mix(zenith, horizon, 0.046), brightness * cloud)
  const level = scale(mix(zenith, horizon, 0.19), brightness * cloud)
  const street = ramp(s.street, 0.1, 0.42), manual = s.lamp ? 1 : 0

  const e = 1.065 * 2 ** stops
  now.street = street
  now.manual = manual
  const late = clamp((s.hour - early) / (after - early), 0, 1)
  now.late = late
  // A surface facing up has `up`, a wall `level`, and one facing down as much less.
  put(0, scale(level, e), -1.4427 * density * density)
  put(1, scale([up[0] - level[0], up[1] - level[1], up[2] - level[2]], e), 0)
  put(2, scale(colour, (e * intensity) / Math.PI), 0)
  put(3, scale(warm, e), street)
  params.set([1.4 * street * e, 1.4 * manual * e, 0, 0], 16)
  put(5, scale(air, e), 0)
  params.set([s.wet, s.rain / 2, (s.seconds * 1.28) % 1024, 4 * ramp(s.wet, 0, 0.3)], 24)
  params.set([1 / 160, 1 / 104, 80 / 160, -278 / 104], 28)
  put(8, scale(zenith, brightness * e), 0)
  put(9, scale(horizon, brightness * e), 0)
  put(10, scale(rgb(sky.glare), brightness * e), 0)
  put(11, scale(colour, sky.disc * brightness * e), 0)
  params.set([(1 - late) / 2, late / 2, 6.25 * street, 6.25 * manual], 48)
  params[52] = e
  const tint = (row: number, c: RGB, k: number) => {
    for (let i = 0; i < 3; i++) baked[row * 4 + i] = c[i]! * k
  }
  tint(0, up, 1)
  tint(1, [2 * level[0] - up[0], 2 * level[1] - up[1], 2 * level[2] - up[2]], 1)
  tint(2, colour, (intensity / Math.PI) * (1 - late) * 0.5)
  tint(3, colour, (intensity / Math.PI) * late * 0.5)
  tint(4, warm, 6.25 * street)
  tint(5, warm, 6.25 * manual)
  tint(6, [1, 1, 1], 12 * 1.4 * street)
  tint(7, [1, 1, 1], 12 * 1.4 * manual)
  tint(8, colour, intensity / Math.PI)
  tint(9, air, 1)
  baked[39] = -1.4427 * density * density
  baked[40] = e
  for (let i = 0; i < lampCount; i++) {
    const range = places[i * 6 + 3]!, cd = places[i * 6 + 4]!
    // The survey has more lamps than the walk switches by name: they burn with the street.
    const power = i < lamps.length ? lamps[i]! : ramp(s.street, 0.14, 0.42)
    for (let k = 0; k < 4; k++) lights[i * 8 + k] = places[i * 6 + k]!
    lights[i * 8 + 4] = (cd * power) / (Math.PI * range * range)
  }
}
