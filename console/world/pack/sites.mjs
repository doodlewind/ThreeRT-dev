// areas7.pak, what is built at one place on the way.
import fs from 'node:fs'
import { Areas } from '../../ps3/tools/areas.mjs'
import { shape, LIT } from './mesh.mjs'

export function pack({ world, device, baked, out }) {
  const file = new Areas(out + '/areas7.pak', 16, device), lit = file.layout(...LIT)
  const material = file.material('ground', 'ground', lit, ['two_sided']), lamps = file.material('ground', 'lamps', lit, ['two_sided'])
  for (const [n, site] of world.sites.entries()) {
    const stem = `${baked}/sites/${site.name}`, m = JSON.parse(fs.readFileSync(stem + '.json')), { charts } = JSON.parse(fs.readFileSync(stem + '.charts'))
    const raw = fs.readFileSync(stem + '.raw'), r = world.way.at(m.s), base = [Math.round(r.x), Math.round(r.h), -m.s], parts = []
    let at = 0
    m.list.forEach((o, i) => {
      const p = new Float32Array(raw.buffer.slice(raw.byteOffset + at, raw.byteOffset + at + o.place * 4)), c = charts[i]
      at += (o.place + o.index) * 4
      if (!c) return
      // In stretches of the way, for the eye and for indices of 16 bits.
      const groups = new Map()
      for (let k = 0; k < c.index.length; k += 3) {
        const key = Math.floor((p[3 * c.from[c.index[k]] + 2] - base[2] + 1000) / 40)
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(c.index[k], c.index[k + 1], c.index[k + 2])
      }
      for (const index of groups.values()) {
        const used = new Map(), place = [], uv = [], idx = index.map((v) => {
          if (!used.has(v)) { used.set(v, used.size); for (let k = 0; k < 3; k++) place.push(p[3 * c.from[v] + k] - base[k]); uv.push(c.uv[2 * v], c.uv[2 * v + 1]) }
          return used.get(v)
        })
        let far = 0, mid = [0, 0, 0]
        for (let k = 0; k < place.length; k++) mid[k % 3] += place[k] / (place.length / 3)
        mid = mid.map(Math.round)
        for (let k = 0; k < place.length; k++) far = Math.max(far, Math.abs(place[k] - mid[k % 3]))
        parts.push({
          ...shape(Float32Array.from(place), Float32Array.from(uv), Uint32Array.from(idx), { fine: 2 ** Math.floor(Math.log2(32000 / (far + 1))), error: world.surfaces[o.name].error, wide: [60, 60], origin: mid, lock: true }),
          material: site.lamps ? lamps : material, value: [1 / m.gain], texture: [0],
        })
      }
    })
    file.area(n, parts, [{ format: 'dxt1', w: m.w, h: m.h, mips: m.levels.length, srgb: true, aniso: 4, bytes: fs.readFileSync(stem + '.bc1') }])
    console.log(`${site.name}: ${parts.length} parts, ${parts.reduce((s, p) => s + p.index.length / 3, 0)} triangles`)
  }
  file.close()
}
