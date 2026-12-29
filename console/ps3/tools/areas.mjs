// Writes areas.pak, the pieces of a world that native/areas.c fetches while the game runs.
//
//     const file = new Areas('areas.pak', 400)          // no more than 400 pieces
//     const solid = file.layout(12, [[0, 0, 4, 's16'], [8, 8, 2, 's16n']])
//     const ground = file.material('ground', 'ground', solid, ['two_sided'])
//     file.area(index, parts, textures)                 // see `area`
//     file.close()
import { closeSync, openSync, writeSync } from 'node:fs'

export const FORMAT = { rgb565: 4, argb8: 5, dxt1: 6, dxt23: 7, dxt45: 8, b8: 1, g8b8: 11 }
const TYPES = { s16n: 1, f32: 2, f16: 3, u8n: 4, s16: 5, cmp: 6, u8: 7 }
const FLAGS = { two_sided: 1, blend: 2, add: 4, no_depth_write: 8, alpha_test: 16, offset: 64, sky: 128, premultiplied: 512, fringe: 65536 }
const ANISO = { 1: 0, 2: 1, 4: 2, 6: 3, 8: 4, 10: 5, 12: 6, 16: 7 }
const BLOCK = 4096
const up = (n, to) => Math.ceil(n / to) * to

/** Morton order for pictures whose sides are powers of two: how the RSX has those that are not compressed. */
export function swizzle(w, h, texel, bytes) {
  const out = Buffer.alloc(bytes.length)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let to = 0
    for (let bit = 0, at = 0; 1 << bit < Math.max(w, h); bit++) {
      if (1 << bit < w) to |= ((x >> bit) & 1) << at++
      if (1 << bit < h) to |= ((y >> bit) & 1) << at++
    }
    for (let k = 0; k < texel; k++) out[to * texel + k] = bytes[(y * w + x) * texel + k]
  }
  return out
}

export class Areas {
  constructor(path, most) {
    this.fd = openSync(path, 'w')
    this.most = most
    this.materials = []
    this.layouts = []
    this.entries = Array(most).fill(null)
    this.tables = up(32 + most * 48 + 256 * 40 + 32 * 56, BLOCK)
    this.at = this.tables
  }
  /** attributes: [register, offset, size, type] */
  layout(stride, attributes) {
    const b = Buffer.alloc(56)
    b.writeUInt32BE(attributes.length, 0)
    b.writeUInt32BE(stride, 4)
    attributes.forEach(([register, offset, size, type], i) => b.set([register, offset, size, TYPES[type]], 8 + 4 * i))
    return this.layouts.push(b) - 1
  }
  material(vertex, fragment, layout, flags = []) {
    const b = Buffer.alloc(40)
    b.write(vertex, 0, 15)
    b.write(fragment, 16, 15)
    b.writeUInt32BE(flags.reduce((n, f) => n | FLAGS[f], 0), 32)
    b.writeUInt32BE(layout, 36)
    return this.materials.push(b) - 1
  }
  /**
   * parts: { origin, unit, low, high, value: [8 numbers], material, vertices: Buffer (big-endian), index: number[], texture: up to 4 numbers }
   * textures: { format, w, h, mips, bytes, repeat, wrap (1 across, 2 down), aniso, srgb, pitch, depth, cube }
   */
  area(index, parts, textures) {
    if (this.entries[index]) throw Error(`piece ${index} is there already`)
    const video = []
    let size = 0
    const put = (bytes, align) => {
      const at = up(size, align)
      if (at > size) video.push(Buffer.alloc(at - size))
      video.push(bytes)
      size = at + bytes.length
      return at
    }
    const head = Buffer.alloc(parts.length * 96 + textures.length * 20)
    const low = [1e9, 1e9, 1e9], high = [-1e9, -1e9, -1e9]
    // What several parts have in common is there once.
    const seen = new Map()
    parts.forEach((p, i) => {
      let o = i * 96
      const f = (v) => { head.writeFloatBE(v, o); o += 4 }
      const u = (v) => { head.writeUInt32BE(v, o); o += 4 }
      p.origin.forEach(f)
      f(p.unit)
      for (let k = 0; k < 3; k++) f((p.low[k] + p.high[k]) / 2)
      for (let k = 0; k < 3; k++) f((p.high[k] - p.low[k]) / 2)
      for (let k = 0; k < 8; k++) f(p.value?.[k] ?? 0)
      for (let k = 0; k < 3; k++) { low[k] = Math.min(low[k], p.low[k]); high[k] = Math.max(high[k], p.high[k]) }
      const indices = Buffer.alloc(p.index.length * 2)
      p.index.forEach((v, k) => indices.writeUInt16BE(v, k * 2))
      if (!seen.has(p.vertices)) seen.set(p.vertices, put(p.vertices, 16))
      u(p.material)
      u(seen.get(p.vertices))
      u(put(indices, 2) / 2)
      u(p.index.length)
      for (let k = 0; k < 4; k++) { head.writeInt16BE(p.texture?.[k] ?? -1, o); o += 2 }
    })
    textures.forEach((t, i) => {
      const o = parts.length * 96 + i * 20
      head.set([FORMAT[t.format], t.mips ?? 1, t.wrap ?? (t.repeat ? 3 : 0), ANISO[t.aniso ?? 1], t.srgb ? 7 : 0, t.cube ? 6 : t.depth ? 3 : 2, t.depth ?? 1, 0], o)
      head.writeUInt16BE(t.w, o + 8)
      head.writeUInt16BE(t.h, o + 10)
      head.writeUInt32BE(put(t.bytes, 128), o + 12)
      head.writeUInt32BE(t.pitch ?? 0, o + 16)
    })
    const e = Buffer.alloc(48)
    ;[this.at / BLOCK, head.length, size, parts.length, textures.length, 0].forEach((v, k) => e.writeUInt32BE(v, k * 4))
    ;[...low, ...high].forEach((v, k) => e.writeFloatBE(v, 24 + k * 4))
    this.entries[index] = e
    const bytes = Buffer.concat([head, Buffer.alloc(up(head.length, BLOCK) - head.length), ...video, Buffer.alloc(up(size, BLOCK) - size)])
    writeSync(this.fd, bytes, 0, bytes.length, this.at)
    this.at += bytes.length
    return size
  }
  close() {
    const b = Buffer.alloc(this.tables)
    // One that is missing has no parts.
    this.entries.forEach((e, i) => e && b.set(e, 32 + i * 48))
    const materials = 32 + this.most * 48, layouts = materials + this.materials.length * 40
    this.materials.forEach((m, i) => b.set(m, materials + i * 40))
    this.layouts.forEach((l, i) => b.set(l, layouts + i * 56))
    ;[0x41524541, this.most, this.materials.length, this.layouts.length, 32, materials, layouts, 0].forEach((v, i) => b.writeUInt32BE(v, i * 4))
    writeSync(this.fd, b, 0, b.length, 0)
    closeSync(this.fd)
    return this.at
  }
}
