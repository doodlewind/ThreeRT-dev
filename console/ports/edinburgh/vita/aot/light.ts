// The light of walk/daylight.ts as numbers, for a renderer without three:
//   0 zenith, 3 horizon, 6 glare around the sun: factors of the cloud picture
//   9 the sun's irradiance, 12 haze, 15 its density
//   16 light from the whole sky on level ground, over pi
import * as T from 'three/webgpu'
import { seasons, site } from '../../walk/daylight.ts'

export const LIGHT = 19
// The upper half of walk/scene/clouds.bin over a white floor. Its gradient is
// linear in the zenith's colour and the horizon's, so two integrals hold it.
const overhead = [1.5944, 1.77263, 2.10266],
  around = [0.04818, 0.0536, 0.06279],
  falloff = 6.6

export function daylight() {
  const scene: any = { userData: {}, environment: new T.Texture() },
    sun: any = {
      color: new T.Color(),
      position: new T.Vector3(),
      intensity: 0,
      userData: { angularDiameter: 0.53 },
    }
  const atmosphere: any = seasons(site.latitude, site.declination, site.heading)(scene, sun)
  const light = new Float32Array(LIGHT)
  let hour = -1,
    rain = -1,
    cover = -1
  return (h: number, r: number, c: number) => {
    // Nothing here depends on more than the hour and the weather.
    if (h === hour && r === rain && c === cover) return light
    hour = h
    rain = r
    cover = c
    atmosphere({ hour, rain, cover })
    const zenith = scene.userData.threeRTEnvironmentTint,
      sky = scene.userData.threeRTEnvironmentGradient,
      b = scene.backgroundIntensity
    if (sky.falloff !== falloff) throw Error('The sky falls off in another way')
    const put = (at: number, colour: any, by: number) => {
      light[at] = colour.r * by
      light[at + 1] = colour.g * by
      light[at + 2] = colour.b * by
    }
    put(0, zenith, b)
    put(3, sky.horizon, b)
    put(6, sky.forward, b)
    put(9, sun.color, sun.intensity)
    put(12, scene.fog.color, 1)
    light[15] = scene.fog.density
    for (let i = 0; i < 3; i++) light[16 + i] = light[i]! * overhead[i]! + light[3 + i]! * around[i]!
    return light
  }
}
