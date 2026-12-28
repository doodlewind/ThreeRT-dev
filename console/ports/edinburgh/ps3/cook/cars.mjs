// The two Model Y cars as walk/vehicle.ts dresses them, for cook/cars.py: every
// mesh in the frame of the body, with the finish of its material.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { scratch } from '../../vita/cook/survey.mjs'
import { gather, visible } from '../../vita/cook/car.mjs'
import { wheelRadius } from '../../walk/vehicle-spec.ts'
import { loadCars } from '../../walk/vehicle.ts'

const { clamp } = await import('three/webgpu').then((T) => T.MathUtils)
// Lamps by class (1 white strips, 2 what glows red, 3 dipped beam) and what
// rigCar's update() lets them give with the beams on.
const LAMP = { running: [1, 2.6], recess: [2, 1.15], tail: [2, 3.5], stop: [2, 3], projector: [3, 16] }
// The two masks of walk/vehicle.ts over their parts.
const mask = {
  recess: (u, v) => {
    const t = clamp((u * 0.8 - 0.61) / 0.1, 0, 1)
    return Math.exp(-62 * Math.max(0, 0.112 - 0.14 * v)) * (1 - t * t * (3 - 2 * t))
  },
  projector: (u, v) => {
    const r = Math.hypot((u - 0.5) * 2, (v - 0.5) * 2), t = clamp((r - 0.2) / 0.8, 0, 1)
    return 0.013 + 0.16 * (1 - t * t * (3 - 2 * t)) + 0.82 * Math.exp(-8 * r * r)
  },
}
const people = [[0.182, 0.218, 0.244], [0.33, 0.27, 0.24]], skin = [0.55, 0.4, 0.32], hair = [0.11, 0.09, 0.08]
const linear = (c) => c.map((v) => v ** 2.2)

const blobs = [], cars = []
let at = 0
function put(a) {
  const from = at, raw = Buffer.from(a.buffer, a.byteOffset, a.byteLength)
  blobs.push(raw)
  at += raw.length
  return [from, a.length]
}
for (const [i, car] of (await loadCars()).entries()) {
  const list = gather(car.root), seen = visible(list), meshes = []
  car.root.traverse((o) => o.isMesh && meshes.push(o))
  cars.push(list.map((m, k) => {
    if (m.hub && Math.abs(m.hub.z - wheelRadius) > 0.002) throw Error('Wheel radius ' + m.hub.z)
    const { material } = m, count = m.points.length / 3, tint = meshes[k].geometry.attributes.color
    const colors = new Float32Array(count * 3), glow = new Float32Array(count)
    const [lamp, power] = LAMP[m.name] ?? [0, 0]
    for (let j = 0; j < count; j++) {
      const c = m.driver ? linear([people[i], skin, hair][m.skin[j]]) : m.name === 'badge' ? [0.107, 0.107, 0.119] : material.color.toArray()
      for (let l = 0; l < 3; l++) colors[3 * j + l] = c[l] * (tint && !m.driver ? tint.getComponent(j, l) : 1)
      glow[j] = power * (mask[m.name] && m.uv ? mask[m.name](m.uv.getX(j), m.uv.getY(j)) : 1)
    }
    return {
      name: m.name, hub: m.hub?.toArray() ?? null, driver: m.driver, lamp,
      rough: m.driver ? 0.85 : material.roughness, metal: m.driver ? 0 : material.metalness,
      coat: m.driver ? 0 : material.clearcoat ?? 0, opacity: m.glass ? material.opacity : 1,
      points: put(m.points), normals: put(m.normals), colors: put(colors), glow: put(glow), index: put(seen[k]),
    }
  }))
}
writeFileSync(join(scratch, 'cars.bin'), Buffer.concat(blobs))
writeFileSync(join(scratch, 'cars.json'), JSON.stringify(cars))
