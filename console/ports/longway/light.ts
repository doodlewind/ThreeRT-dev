// The sun and the air at a place on the road: the numbers of the game's sun.js and light.js (`aerial`).
import daylight from '@game/daylight.json'
import { smooth, mix } from '@game/route.js'
import type { Light } from 'threert:world'

export function light(d: number, eye: number): Light {
  const gold = smooth(15900, 26900, d) * smooth(32400, 28400, d)
  const angle = mix(daylight.azimuth, -2.12, smooth(16400, 25200, d) * smooth(32400, 28600, d)), high = mix(daylight.elevation, 0.063, gold)
  const sun = [Math.cos(angle) * Math.cos(high), Math.sin(high), Math.sin(angle) * Math.cos(high)], strong = (3.7 + 0.25 * gold) / Math.PI
  // Dry air inland and in the afternoon, a clear one but for the gold of the evening.
  const { exp, min, max, abs } = Math, low = smooth(0, 0.74, gold), clear = 1 - smooth(0.01, 0.74, gold)
  const dry = smooth(0.193, 0.471, sun[1]!), alpine = dry * (1 - smooth(0.028, 0.64, gold)), sea = 1 - alpine
  const height = max(0, eye), altitude = exp(-height * 0.000927), below = exp(-height / 324), glow = 0.05
  const marine = 0.000013 + (0.000001 + 0.000038 * mix(altitude * altitude, altitude, low) + 0.000029 * exp(-0.0037 * height) + 0.000027 * glow) * (1 - 0.821 * clear)
  const inland = 0.0000081 + (0.00002 * below + 0.000028 * below ** 3 + 0.000011 * glow * below) * (1 - 0.662 * clear)
  return {
    sun, beam: [strong, strong * (0.879 - 0.39 * gold), strong * (0.747 - 0.52 * gold)],
    air: {
      colour: [mix(0.121, 0.71, gold), mix(0.205, 0.53, gold), mix(0.403, 0.48, gold)], glow: mix(0.417, 0.601, gold), narrow: dry * 0.83, here: mix(marine, inland, alpine),
      thick(up) {
        const rise = abs(up) + 0.01, bottom = max(0, min(eye, eye + up)), deep = exp(-bottom * 0.000927), x = deep / (1 + rise * 0.0005)
        const damp = exp(-bottom / 324), dz = rise / 324, through = exp(-dz), inversion = exp(-0.0037 * bottom) / (1 + 0.0024 * rise)
        const column = damp * ((1 - through) / dz), dust = column * damp * damp * (1 + through * (1 + through)) / 3
        const wet = sea * (0.000001 + 0.000038 * mix(x * x, x, low) + 0.000029 * inversion), hill = alpine * (0.00002 * column + 0.000028 * dust)
        return [sea * 0.000013 + alpine * 0.0000081 + wet + hill, sea * 0.000027 + alpine * 0.000011 * column,
          clear * (0.821 * wet + 0.662 * hill), clear * (0.821 * sea * 0.000027 + 0.662 * alpine * 0.000011 * column)]
      },
    },
  }
}
