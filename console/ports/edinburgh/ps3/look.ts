// The sky, sun, lamps and weather of walk/daylight.ts and walk/arcade.ts as
// numbers for the PS3 shaders. Exposure is folded into every colour here, so a
// pixel only adds light up and looks up the tone curve.
import { MathUtils } from 'three/webgpu'
import { solarVector, site } from '../walk/daylight.ts'
import { fixtures } from '../walk/arcade.ts'
import type { Moment } from '../walk/relight.ts'

const { smoothstep: ramp, lerp, clamp } = MathUtils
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

/** `places` holds x, y, z, range, candela and bank for every lamp of the survey. */
export function light(s: Moment, places: Float32Array) {
  const d = solarVector(site.latitude, site.declination, s.hour, undefined, site.heading)
  sun[0] = d.x
  sun[1] = -d.z
  sun[2] = d.y
  const y = d.y
  const day = ramp(y, 0.044, 0.57), rise = ramp(y, -0.004, 0.082)
  const twilight = 1 - ramp(y, -0.079, 0.037), dark = 1 - ramp(y, -0.21, -0.043)
  const cover = clamp(s.cover ?? s.rain, 0, 1)
  const visibility = 1 - 0.995 * ramp(cover, 0, 0.988)
  const transmission = Math.exp(-0.256 * Math.max(0, 1 / Math.max(0.03, y + 0.029) - 1 / 0.612))
  const colour = mix([1, 0.354, 0.135], [1, 0.929, 0.808], ramp(y, 0.056, 0.57))
  const intensity = 17.92 * transmission * rise * visibility
  let zenith = mix([0.404, 0.636, 1.163], [0.414, 0.687, 1.133], day)
  zenith = mix(zenith, [0.242, 0.419, 0.932], twilight)
  zenith = mix(zenith, [0.084, 0.17, 0.39], dark)
  zenith = mix(zenith, [0.733, 0.792, 0.902], cover * 0.857 * (1 - twilight))
  let horizon = mix([2.36, 1.956, 1.643], [1.62, 1.864, 2.21], day)
  horizon = mix(horizon, [2.076, 0.89, 0.354], 1 - ramp(y, 0, 0.209))
  horizon = mix(horizon, [0.932, 0.771, 1.032], twilight)
  horizon = mix(horizon, [0.458, 0.44, 0.742], dark)
  horizon = mix(horizon, scale(zenith, 1.455), cover * 0.775)
  const environment = lerp(lerp(0.617, 0.824, day), 0.34, twilight) * (1 - 0.49 * dark) * (1 - 0.344 * cover)
  const forward = scale(colour, lerp(14.1, 5.56, day) * rise * visibility * environment)
  const density = lerp(0.00248, 0.00184, day) + 0.00143 * twilight + 0.0023 * cover + 0.0047 * s.rain
  const air = scale(mix(horizon, zenith, 0.762), environment * 0.672)
  const up = scale(mix(zenith, horizon, 0.046), environment * cloud)
  const level = scale(mix(zenith, horizon, 0.19), environment * cloud)
  const street = ramp(s.street, 0.1, 0.42), manual = s.lamp ? 1 : 0

  const e = 1.065 * 2 ** stops
  now.street = street
  now.manual = manual
  // Between the two hours the bounce was baked for.
  const late = clamp((s.hour - 13.24) / (16.51 - 13.24), 0, 1)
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
  put(8, scale(zenith, environment * e), 0)
  put(9, scale(horizon, environment * e), 0)
  put(10, scale(forward, e), 0)
  put(11, scale(colour, 3816 * transmission * rise * visibility * visibility * e), 0)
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
    const range = places[i * 6 + 3]!, cd = places[i * 6 + 4]!, bank = places[i * 6 + 5]!
    let power = street
    if (i < fixtures.length) {
      const start = 0.1 + 0.18 * bank
      power = bank < 0 ? manual : bank === 3 && (s.porch & (i === 6 ? 1 : 2)) === 0 ? 0 : ramp(s.street, start, start + 0.21)
    } else power = ramp(s.street, 0.14, 0.42)
    for (let k = 0; k < 4; k++) lights[i * 8 + k] = places[i * 6 + k]!
    lights[i * 8 + 4] = (cd * power) / (Math.PI * range * range)
  }
}
