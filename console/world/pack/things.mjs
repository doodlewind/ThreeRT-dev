// areas3.pak, what stands on the ground, in three levels, and areas4.pak, the grass near the way.
import fs from 'node:fs'
import { MeshoptEncoder as E, MeshoptSimplifier as S } from 'meshoptimizer'
import { Areas } from '../../ps3/tools/areas.mjs'

await Promise.all([E.ready, S.ready])
S.useExperimentalFeatures = true
const MESH = [16, [[0, 0, 4, 's16'], [3, 8, 4, 'u8n'], [8, 12, 2, 's16']]], CARD = [24, [[0, 0, 4, 's16'], [1, 8, 4, 's16'], [3, 16, 4, 'u8n'], [8, 20, 2, 's16']]]
const ROW = 12                                  // numbers of a plant that is one card
const LIGHT = 2, ROCK = 1 / 64                  // what a root of 1 in a vertex stands for; steps of a stone's picture, in metres
const LEAST = [0, 0.45, 1.7]                    // metres that a card has to be high or wide for each level
const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v))), paint = (v, most) => clampByte(255 * Math.sqrt(Math.max(0, v) / most))
const s16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v)))
const chance = (n) => { const x = Math.sin(n * 127.1 + 31.7) * 43758.5453; return x - Math.floor(x) }
const isRock = (kind) => kind === 'solid' || kind === 'sheet'

export function pack({ world, device, baked, out, pieces, perTile, anchor, from, to }) {
  const atlas = JSON.parse(fs.readFileSync(baked + '/things/atlas.json')), PIECE = world.piece, { plants } = world, names = Object.keys(world.leaves)
  const stuff = new Areas(out + '/areas3.pak', pieces * 3, device), grass = new Areas(out + '/areas4.pak', pieces, device)
  const mesh = stuff.layout(...MESH), turned = stuff.layout(...CARD), TEST = ['two_sided', 'alpha_test']
  // For the first two levels, which know less of the air, and for the farthest.
  const MATERIAL = ['propn', 'prop'].map((v, i) => ({
    solid: stuff.material(v, 'prop', mesh), sheet: stuff.material(v, 'prop', mesh, ['two_sided']),
    ...Object.fromEntries(names.map((name, k) => [name, stuff.material(v, 'leaf' + k, mesh, TEST)])),
    card: stuff.material(i ? 'card' : 'cardn', 'card', turned, TEST),
  }))
  const tuft = grass.material('cardn', 'tuft', grass.layout(...CARD), [...TEST, 'fringe'])

  // Pieces of a mesh of at most 65535 vertices that lie together: a third of a piece on one side of the way, near it or not.
  const third = (z) => Math.min(2, Math.max(0, Math.floor((z + PIECE / 2) / (PIECE / 3)))) * 2
  function split(o, centre, kind, level) {
    const groups = new Map(), n = o.index.length
    for (let i = 0; i < n; i += 3) {
      const a = o.index[i] * 3, x = o.place[a] - centre[0], z = o.place[a + 2] - centre[2]
      const near = Math.abs(x) < 36 && Math.abs(o.place[a + 1] - centre[1]) < 40
      const key = (near ? 0 : 12) + third(z) + (x > 0 ? 1 : 0) + (near ? 0 : Math.min(3, Math.floor(Math.abs(x) / 90)) * 6)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(o.index[i], o.index[i + 1], o.index[i + 2])
    }
    // A stone's picture lies on the side that a triangle faces, so that no triangle has it from two sides, smeared.
    const rock = isRock(kind), side = (i) => {
      if (!rock) return 0
      const [a, b, c] = [0, 1, 2].map((k) => 3 * i[k]), P = o.place, u = [0, 1, 2].map((k) => P[b + k] - P[a + k]), v = [0, 1, 2].map((k) => P[c + k] - P[a + k])
      const m = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]].map(Math.abs)
      return m[0] > m[1] && m[0] > m[2] ? 0 : m[1] > m[2] ? 1 : 2
    }
    const parts = []
    for (const [key, all] of groups) for (let first = 0; first < all.length;) {
      const unit = key < 12 ? 1 / 512 : 1 / 32, at = new Map(), index = [], low = [1e9, 1e9, 1e9], high = [-1e9, -1e9, -1e9], rows = []
      while (first < all.length && at.size < 65000) {
        const f = side([all[first], all[first + 1], all[first + 2]])
        for (let k = 0; k < 3; k++) {
          const i = all[first + k] * 3 + f
          if (!at.has(i)) { at.set(i, at.size); rows.push(i) }
          index.push(at.get(i))
        }
        first += 3
      }
      const order = Uint32Array.from(index), [remap, used] = E.reorderMesh(order, true, true), b = Buffer.alloc(used * 16)
      rows.forEach((row, j) => {
        const q = remap[j] * 16, i = Math.floor(row / 3), f = row % 3, p = o.place.subarray(3 * i, 3 * i + 3)
        const uv = rock ? [[p[2] - centre[2], p[1] - centre[1]], [p[0] - centre[0], p[2] - centre[2]], [p[0] - centre[0], p[1] - centre[1]]][f] : o.uv.subarray(2 * i, 2 * i + 2)
        for (let k = 0; k < 3; k++) { const v = p[k] - centre[k]; b.writeInt16BE(s16(v / unit), q + 2 * k); low[k] = Math.min(low[k], v + centre[k]); high[k] = Math.max(high[k], v + centre[k]) }
        for (let k = 0; k < 3; k++) b[q + 8 + k] = paint(o.light[3 * i + k], LIGHT)
        b[q + 11] = 255
        const step = rock ? 1 / ROCK : 4096
        b.writeInt16BE(s16(uv[0] * step), q + 12)
        b.writeInt16BE(s16(uv[1] * step), q + 14)
      })
      parts.push({ origin: centre, unit, low, high, vertices: b, index: order, material: MATERIAL[level >> 1][kind], value: rock ? [LIGHT, ROCK] : [LIGHT * atlas[kind], 1 / 4096] })
    }
    return parts
  }

  // Of leaves some go, whole sprays at a time, and the others grow into their place; stones get fewer triangles.
  const most = (kind, level) => {
    if (!device.things) return Infinity
    if (isRock(kind) || kind === 'cards' || kind === 'grass') return device.things[kind][level]
    const { importance = 1, near } = world.leaves[kind]
    return near && level ? 0 : Math.round(device.things.leaves[level] * importance)
  }
  function fewer(o, kind, level) {
    const limit = most(kind, level), count = o.index.length / 3
    if (count <= limit) return o
    if (!limit) return null
    if (isRock(kind)) {
      const [index] = S.simplifyWithAttributes(o.index, o.place, 3, o.light, 3, [0.3, 0.3, 0.3], null, limit * 3, 1, ['Prune'])
      return { ...o, index }
    }
    const n = o.place.length / 3, up = Int32Array.from({ length: n }, (_, i) => i), top = (i) => { while (up[i] !== i) i = up[i] = up[up[i]]; return i }
    for (let i = 0; i < o.index.length; i += 3) { const a = top(o.index[i]); up[top(o.index[i + 1])] = a; up[top(o.index[i + 2])] = a }
    const share = limit / count, grow = Math.min(1.9, share ** -0.42), mid = new Float64Array(n * 4)
    for (let i = 0; i < n; i++) { const t = top(i) * 4; for (let k = 0; k < 3; k++) mid[t + k] += o.place[3 * i + k]; mid[t + 3]++ }
    const place = Float32Array.from(o.place)
    for (let i = 0; i < n; i++) { const t = top(i) * 4; for (let k = 0; k < 3; k++) { const m = mid[t + k] / mid[t + 3]; place[3 * i + k] = m + (place[3 * i + k] - m) * grow } }
    const index = []
    for (let i = 0; i < o.index.length; i += 3) if (chance(top(o.index[i])) < share) index.push(o.index[i], o.index[i + 1], o.index[i + 2])
    return { ...o, place, index: Uint32Array.from(index) }
  }
  function sparser(rows, limit) {
    const n = rows.length / ROW
    if (n * 2 <= limit) return rows
    const share = limit / 2 / n, grow = Math.min(1.8, share ** -0.45), keep = []
    for (let i = 0; i < n; i++) if (chance(rows[ROW * i + 6] * 977 + i) < share) { const r = Array.from(rows.subarray(ROW * i, ROW * i + ROW)); r[3] *= grow; r[4] *= 1 + (grow - 1) * 0.25; keep.push(...r) }
    return new Float32Array(keep)
  }
  function cards(rows, centre, material) {
    const groups = new Map(), list = rows.length / ROW, cells = plants.cells
    for (let i = 0; i < list; i++) {
      const x = rows[ROW * i] - centre[0], z = rows[ROW * i + 2] - centre[2], key = (Math.abs(x) < 60 ? 0 : 12) + third(z) + (x > 0 ? 1 : 0)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(i)
    }
    const parts = []
    for (const [key, ids] of groups) for (let first = 0; first < ids.length; first += 16000) {
      const some = ids.slice(first, first + 16000), unit = key < 12 ? 1 / 256 : 1 / 64, b = Buffer.alloc(some.length * 96), index = [], low = [1e9, 1e9, 1e9], high = [-1e9, -1e9, -1e9]
      some.forEach((i, j) => {
        const row = rows.subarray(ROW * i, ROW * i + ROW), [x, y, z, w, h] = row, card = plants.card(row), cell = [card.cell % cells, Math.floor(card.cell / cells)]
        for (let c = 0; c < 4; c++) {
          const u = c & 1, v = c >> 1, o = (4 * j + c) * 24
          ;[x - centre[0], y - centre[1], z - centre[2]].forEach((p, k) => b.writeInt16BE(s16(p / unit), o + 2 * k))
          b.writeInt16BE(card.reach, o + 6)
          const skew = card.skew * (v - 0.28) * w
          ;[(u - 0.5) * w + skew, v * h * (1 - 0.271 * card.lean), card.lean * h * v, card.turn].forEach((p, k) => b.writeInt16BE(s16(p * 1024), o + 8 + 2 * k))
          for (let k = 0; k < 3; k++) b[o + 16 + k] = paint(row[8 + k], LIGHT)
          b[o + 19] = clampByte(255 * v)
          const s = (cell[0] + 0.016 + 0.968 * (card.mirrored ? 1 - u : u)) / cells, t = (cell[1] + 0.01 + 0.96 * v) / cells
          b.writeInt16BE(s16(s * 4096), o + 20)
          b.writeInt16BE(s16(t * 4096), o + 22)
        }
        ;[[x - w, x + w + h], [y, y + h], [z - w, z + w + h]].forEach(([p, q], k) => { low[k] = Math.min(low[k], p); high[k] = Math.max(high[k], q) })
        index.push(4 * j, 4 * j + 1, 4 * j + 2, 4 * j + 1, 4 * j + 3, 4 * j + 2)
      })
      parts.push({ origin: centre, unit, low, high, vertices: b, index, material, value: [LIGHT * atlas.cards, 1 / 4096, 1 / 1024] })
    }
    return parts
  }

  const sum = [0, 0, 0, 0], size = [0, 0, 0, 0], triangles = (parts) => parts.reduce((n, p) => n + p.index.length / 3, 0)
  let done = 0
  for (let p = from; p < Math.min(to, pieces); p++) {
    const name = `${baked}/things/${String(p).padStart(3, '0')}`, tile = Math.floor(p / perTile), half = p % perTile
    const list = JSON.parse(fs.readFileSync(name + '.json')), bytes = fs.readFileSync(name + '.bin'), mid = world.way.at((p + 0.5) * PIECE)
    const base = [...anchor(tile), 0], centre = [Math.round(mid.x) - base[0], Math.round(mid.h) - base[1], -PIECE * (half + 0.5)]
    let at = 0
    const take = (n, T = Float32Array) => { const v = new T(bytes.buffer.slice(bytes.byteOffset + at, bytes.byteOffset + at + n * 4)); at += n * 4; return v }
    const local = (v, step) => { for (let i = 0; i < v.length; i += step) { v[i] -= base[0]; v[i + 1] -= base[1] } return v }
    const parts = [[], [], []]
    let all = new Float32Array(0)
    for (const l of list) {
      if (l.kind === 'cards') { all = local(take(l.rows), ROW); continue }
      const o = { place: local(take(l.place), 3), light: take(l.light), uv: take(l.uv), index: take(l.index, Uint32Array) }
      if (!device.things) { parts[l.level].push(...split(o, centre, l.kind, l.level)); continue }
      // Its levels are one coarser, where there is a coarser one.
      const last = !list.some((q) => q.kind === l.kind && q.level === l.level + 1)
      for (const k of [0, 1, 2]) if (l.level === k + 1 || last && k >= l.level) { const f = fewer(o, l.kind, k); if (f) parts[k].push(...split(f, centre, l.kind, k)) }
    }
    const pick = (f) => { const keep = []; for (let i = 0; i < all.length; i += ROW) if (f(all.subarray(i, i + ROW))) keep.push(...all.subarray(i, i + ROW)); return new Float32Array(keep) }
    for (const [k, least] of LEAST.entries()) parts[k].push(...cards(sparser(pick((r) => plants.stands(r) && Math.max(r[3], r[4]) >= least), most('cards', k)), centre, MATERIAL[k >> 1].card))
    for (const k of [0, 1, 2]) if (parts[k].length) { size[k] += stuff.area(p + pieces * k, parts[k], []); sum[k] += triangles(parts[k]) }
    const blades = cards(sparser(pick(plants.grass), most('grass', 0)), centre, tuft)
    if (blades.length) { size[3] += grass.area(p, blades, []); sum[3] += triangles(blades) }
    done++
  }
  stuff.close()
  grass.close()
  console.log(`things: ${done} pieces; of each, by level and the grass: triangles ${sum.map((v) => Math.round(v / done))}, KiB ${size.map((v) => Math.round(v / done / 1024))}`)
}
