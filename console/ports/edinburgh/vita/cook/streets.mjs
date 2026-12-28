// Build the same street extensions, carved ground, interiors, lights and
// setts used by walk/world.ts. No browser or GPU is needed at cook time.
import * as T from 'three/webgpu'
import { closeSync, openSync, writeSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { array, buffer, district, data, scratch } from './survey.mjs'
import { removeParasols } from '../../walk/walkers.ts'
import { cutClose } from '../../walk/close-cut.ts'
import { court, courtFloor } from '../../walk/close-grade.ts'
import { roomRecesses } from '../../walk/rooms.ts'
import { shopfronts } from '../../walk/shops.ts'
import { skyline } from '../../walk/skyline.ts'
import { setts } from '../../walk/setts.ts'
import { clockwork } from '../../walk/landmarks.ts'
import { lanterns } from '../../walk/street-furniture.ts'
import { fixtures } from '../../walk/lamps.ts'
import { site, solarVector } from '../../walk/site.ts'
import { baked } from '../../state.ts'

const city = new T.Group(),
  signs = []
const rooms = roomRecesses(city, signs, shopfronts(district)(city, signs))
const groups = []
const fd = openSync(join(scratch, 'street.bin'), 'w')
const lights = fixtures.map(({ at, cd, range, bank }) => ({ at, cd, range, bank }))
const textures = new Map()
async function map(name) {
  if (!textures.has(name)) {
    const t = new T.Texture()
    t.name = name
    textures.set(name, t)
  }
  return textures.get(name)
}
function save(geometry, tag, tint, emission, name) {
  const g = geometry.index ? geometry.toNonIndexed() : geometry
  const n = g.attributes.position.count
  if (!n) return
  if (n % 3) throw Error('Non-triangles')
  const part = { n, tag, emission }
  if (tint) part.tint = tint
  if (name) part.name = name
  groups.push(part)
  for (const [key, w] of [
    ['position', 3],
    ['normal', 3],
    ['color', 3],
    ['uv', 2],
  ]) {
    const a = g.attributes[key]
    const values = a?.array ?? new Float32Array(n * w).fill(key === 'color' ? 1 : 0)
    if (!(values instanceof Float32Array) || values.length !== n * w) throw Error('Bad ' + key + ' ' + name)
    writeSync(fd, buffer(values))
  }
}
for (const { name, groups } of JSON.parse(data('city.json')).parts) {
  const bin = array(name)
  let at = 0
  for (const [n, tag, r, m, e] of groups) {
    if (tag.startsWith('walker-')) {
      at += n * 44
      continue
    }
    const g = new T.BufferGeometry()
    for (const [key, w] of [
      ['position', 3],
      ['normal', 3],
      ['color', 3],
      ['uv', 2],
    ]) {
      g.setAttribute(key, new T.BufferAttribute(new Float32Array(bin, at, n * w), w))
      at += n * w * 4
    }
    if (tag === 'flags' || (tag === 'plain' && r === 0.4 && m === 0)) cutClose(g)
    if (tag === 'plain' && Math.abs(m - 2 / 3) < 1e-4) removeParasols(g)
    if (tag === 'window') {
      rooms.add(g)
      continue
    }
    save(g, tag, undefined, e)
  }
  if (at !== bin.byteLength) throw Error('Block format mismatch')
}
const base = groups.reduce((a, b) => a + b.n / 3, 0)
const fabric = rooms.finish()
fabric.name = 'fabric'
const image = fabric.image
writeFileSync(join(scratch, 'fabric.rgba'), buffer(image.data))
await skyline(city, signs, map, fabric)
clockwork(city)(16.44)
lanterns(city)(1)
const extension = new T.Mesh(
  setts(district),
  new T.MeshStandardMaterial({ vertexColors: true, map: await map('paving') }),
)
extension.name = 'Setts'
city.add(extension)
city.updateMatrixWorld(true)
city.traverse((o) => {
  if (o.isPointLight) {
    lights.push({ at: o.position.toArray(), cd: o.intensity, range: o.distance, bank: 4 })
    return
  }
  if (!o.isMesh) return
  const m = o.material
  if (m.transparent && m.opacity < 0.5) return
  const g = o.geometry.applyMatrix4(o.matrixWorld)
  const sign = signs.find((s) => s.material === m)
  const intensity = sign?.intensity ?? (m.emissive?.getHex() ? m.emissiveIntensity : 0)
  const tex = m.map?.name ?? (intensity ? 'lamp' : 'plain')
  if (!m.vertexColors) g.deleteAttribute('color')
  const tint = m.map && m.color.r > 1 ? null : m.color.toArray()
  save(g, tex, tint, intensity, o.name || 'Skyline')
})
closeSync(fd)
const suns = baked.map((hour) => {
  const sun = solarVector(site.latitude, site.declination, hour, site.heading)
  return [sun.x, -sun.z, sun.y]
})
const terrain = []
for (let y = court.start; y <= court.end + 0.02; y += 0.025)
  terrain.push(courtFloor(-45.4, y) ?? district.elevation(-45.4, y))
writeFileSync(
  join(scratch, 'street.json'),
  JSON.stringify({ groups, lights, suns, court, terrain, cloth: [image.width, image.height] }),
)
console.log(
  'survey',
  base,
  'total',
  groups.reduce((a, b) => a + b.n / 3, 0),
  'bulbs',
  lights.length,
)
for (const { tag, name, n } of groups) if (name && n > 15000) console.log(name, tag, n / 3)
