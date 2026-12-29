// areas0.pak, the ground: pictures of the way and of the bands beside it, on meshes in three levels.
import fs from 'node:fs'
import { Areas } from '../../ps3/tools/areas.mjs'
import { shape, LIT } from './mesh.mjs'

export function pack({ world, device, baked, out, pieces, perTile, anchor, from, to }) {
  const file = new Areas(out + '/areas0.pak', pieces * 3, device), ground = file.material('ground', 'ground', file.layout(...LIT), ['two_sided'])
  const { road, bands } = world.ground, last = Math.min(to, pieces), total = [0, 0, 0], count = [0, 0, 0]
  const about = (name) => name.startsWith('road') ? { ...road, road: true } : { ...bands[+name.slice(4)], next: bands[+name.slice(4) + 1] }
  function mesh(p, { error, steps, next }, [x, y], level) {
    const n = p.place.length / 3, at = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) {
      // Where two bands meet both have the coarser one's places.
      const q = next && Math.abs(p.uv[2 * i] * 2 - 1) > 0.985 ? Math.min(steps, next.steps) : steps
      at[3 * i] = Math.round((p.place[3 * i] - x) * q) / q
      at[3 * i + 1] = Math.round((p.place[3 * i + 1] - y) * q) / q
      at[3 * i + 2] = Math.round(p.place[3 * i + 2] * q) / q
    }
    let wide = 0
    for (let i = 0; i < n; i++) wide = Math.max(wide, Math.abs(at[3 * i]))
    // The baked meshes cover the whole tile. A piece's own rows are those inside its picture.
    const index = p.index.filter((_, i) => { const t = i - i % 3, v = (p.uv[2 * p.index[t] + 1] + p.uv[2 * p.index[t + 1] + 1] + p.uv[2 * p.index[t + 2] + 1]) / 3; return v > 0 && v < 1 })
    const m = shape(at, p.uv, index, { fine: steps, error: error * level.off, lock: !level.free, wide: [Math.min(wide, 60), world.piece] })
    return m
  }
  for (let i = from; i < last; i++) {
    const tile = Math.floor(i / perTile), name = `${baked}/ground/${String(i).padStart(3, '0')}`
    const list = JSON.parse(fs.readFileSync(name + '.json')), bytes = fs.readFileSync(name + '.bin'), a = anchor(tile)
    const view = ([at, n], T) => { const b = bytes.subarray(at, at + n); return T === Buffer ? b : new T(b.buffer.slice(b.byteOffset, b.byteOffset + n)) }
    for (const [k, level] of device.ground.entries()) {
      const parts = [], textures = []
      for (const p of list) {
        const band = about(p.name), first = Math.min(level.mip, p.levels.length - 1), l = p.levels[first]
        const m = mesh({ place: view(p.place, Float32Array), uv: view(p.uv, Float32Array), index: view(p.index, Uint32Array) }, band, a, level)
        count[k] += m.index.length / 3
        parts.push({ ...m, material: ground, value: [1 / p.gain], texture: [textures.length] })
        textures.push({ format: 'dxt1', w: l.w, h: l.h, mips: p.levels.length - first, srgb: true, aniso: k === 2 ? 2 : band.road ? 8 : 4, bytes: view(p.texels, Buffer).subarray(l.first * 8) })
      }
      total[k] += file.area(i + pieces * k, parts, textures)
    }
  }
  const n = last - from
  console.log(`ground: ${(file.close() / 2 ** 20).toFixed(0)} MiB; a piece: ${total.map((t, k) => (t / n / 2 ** 20).toFixed(2) + ' MiB, ' + Math.round(count[k] / n) + ' triangles').join('; ')}`)
}
