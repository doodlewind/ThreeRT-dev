// areas1.pak, what is far, and ranges.bin, which of it each stretch of the way sees.
import fs from 'node:fs'
import { Areas } from './areas.mjs'
import { shape, LIT } from './mesh.mjs'

const LEVELS = 4
export function pack({ world, device, baked, out, from, to }) {
  const list = JSON.parse(fs.readFileSync(baked + '/ranges/list.json')), ROWS = world.ranges.rows, LENGTH = world.way.length, { off, lock, skirt } = device.ranges
  const file = new Areas(out + '/areas1.pak', list.length * LEVELS, device), ground = file.material('ground', 'ground', file.layout(...LIT))
  const rows = Array.from({ length: ROWS }, () => []), used = new Set()
  const info = list.map((r) => { const f = `${baked}/ranges/${r.kind}-${String(r.id).padStart(4, '0')}`; return fs.existsSync(f + '.json') ? { ...JSON.parse(fs.readFileSync(f + '.json')), f } : null })
  let missing = 0
  list.forEach((r, i) => {
    const m = info[i]
    if (!m) { missing++; return }
    for (const [row, d] of r.seen) {
      if (row < from || row >= to) continue
      // What is behind one sees in a mirror, or with the head turned: one level less.
      let ahead = -r.box[2] - (row + 0.5) * LENGTH / ROWS
      ahead -= LENGTH * Math.round(ahead / LENGTH)
      const behind = ahead + r.box[6] < -60 ? 1 : 0
      const level = Math.max(0, Math.min(LEVELS - 1, m.levels.length - 1, Math.floor(Math.log2(Math.max(d, 1) * device.pixel / m.texel) + 0.45) + behind))
      rows[row].push([d, i * LEVELS + level])
    }
  })
  // In the file as one goes past them, so that a disk has little to seek.
  for (const r of rows) for (const [, u] of r) used.add(u)
  let bytes = 0
  const triangles = [0, 0, 0, 0], n = [0, 0, 0, 0], cost = new Map()
  for (const u of used) {
    const i = u >> 2, level = u & 3, m = info[i], b = fs.readFileSync(m.f + '.bin'), box = list[i].box, texel = m.texel * 2 ** level
    const view = ([at, size], T) => new T(b.buffer.slice(b.byteOffset + at, b.byteOffset + at + size))
    // What hides the cracks where two levels meet, if a border may give way.
    const hang = texel * skirt, origin = [box[0], box[1], box[2]].map((x) => Math.round(x)), reach = Math.max(box[4], box[5], box[6]) + 2 + 1.5 * hang
    const p = shape(view(m.place, Float32Array), view(m.uv, Float32Array), view(m.index, Uint32Array), {
      fine: 2 ** Math.floor(Math.log2(32767 / reach)), origin, error: texel * off, lock: lock(level), skirt: hang, wide: [m.w * m.texel, m.h * m.texel],
    })
    const l = m.levels[level]
    const size = file.area(u, [{ ...p, material: ground, value: [1 / m.gain], texture: [0] }], [{
      format: 'dxt1', w: l.w, h: l.h, mips: m.levels.length - level, srgb: true, aniso: 2, bytes: b.subarray(m.texels[0] + l.first * 8, m.texels[0] + m.texels[1]),
    }])
    bytes += size
    triangles[level] += p.index.length / 3
    n[level]++
    cost.set(u, [size, p.index.length / 3])
  }
  const table = [], entries = []
  for (const r of rows) { table.push(entries.length); r.sort((a, b) => a[0] - b[0]); for (const [, u] of r) entries.push(u) }
  table.push(entries.length)
  // How many there are and how many rows; where each row begins; the station of each; the rows, near ones first.
  const words = 2 + table.length + list.length, bin = Buffer.alloc(words * 4 + entries.length * 2)
  ;[list.length, ROWS, ...table].forEach((v, i) => bin.writeUInt32BE(v, i * 4))
  list.forEach((r, i) => bin.writeFloatBE(-r.box[2], (2 + table.length + i) * 4))
  entries.forEach((v, i) => bin.writeUInt16BE(v, words * 4 + i * 2))
  if (device.order === 'little') { bin.subarray(0, words * 4).swap32(); bin.subarray(words * 4).swap16() }
  fs.writeFileSync(out + '/ranges.bin', bin)
  file.close()
  const load = rows.filter((r) => r.length).map((r) => [r.length, ...r.reduce((s, [, u]) => [s[0] + cost.get(u)[0] / 2 ** 20, s[1] + cost.get(u)[1]], [0, 0])])
  const show = (k) => { const m = load.map((l) => l[k]).sort((a, b) => a - b); return m.length ? `${m[m.length >> 1].toFixed(0)} (most ${m.at(-1).toFixed(0)})` : 0 }
  console.log(`ranges: ${(bytes / 2 ** 20).toFixed(0)} MiB, ${n} pieces, ${triangles.map((t, i) => Math.round(t / (n[i] || 1)))} triangles each, ${missing} not baked; a view: ${show(0)} pieces, ${show(1)} MiB, ${show(2)} triangles`)
}
