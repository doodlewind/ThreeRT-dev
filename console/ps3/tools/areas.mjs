// Writes areas.pak, the pieces of a world that native/areas.c fetches while the game runs.
//
//     const file = new Areas('areas.pak', 400)          // no more than 400 pieces
//     const solid = file.layout(12, [[0, 0, 4, 's16'], [8, 8, 2, 's16n']])
//     const ground = file.material('ground', 'ground', solid, ['two_sided'])
//     file.area(index, parts, textures)                 // see `area`
//     file.close()
//
// With CONSOLE=vita in the environment they are for console/vita/areas: numbers and texels in the order of that machine.
// The callers write the same bytes for both.
import { closeSync, openSync, writeSync } from 'node:fs'

export const FORMAT = { rgb565: 4, argb8: 5, dxt1: 6, dxt23: 7, dxt45: 8, b8: 1, g8b8: 11 }
const TYPES = { s16n: 1, f32: 2, f16: 3, u8n: 4, s16: 5, cmp: 6, u8: 7 }
const FLAGS = { two_sided: 1, blend: 2, add: 4, no_depth_write: 8, alpha_test: 16, offset: 64, sky: 128, premultiplied: 512, fringe: 65536 }
const ANISO = { 1: 0, 2: 1, 4: 2, 6: 3, 8: 4, 10: 5, 12: 6, 16: 7 }
const BLOCK = 4096
export const VITA = process.env.CONSOLE === 'vita'
const WIDE = { s16n: 2, f32: 4, f16: 2, u8n: 1, s16: 2, cmp: 4, u8: 1 }
/** The numbers of `width` bytes in `bytes` the other way round. */
export function turned(bytes, width) {
  const b = Buffer.from(bytes)
  return width === 2 ? b.swap16() : width === 4 ? b.swap32() : b
}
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

// Where unit x, y is in a picture of w by h of them: the low bits take turns, and what is left of the longer side follows.
function turns(w, h, yFirst) {
  const at = new Uint32Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let to = 0
    for (let bit = 0, k = 0; 1 << bit < Math.max(w, h); bit++) for (const [v, n] of yFirst ? [[y, h], [x, w]] : [[x, w], [y, h]])
      if (1 << bit < n) to |= ((v >> bit) & 1) << k++
    at[y * w + x] = to
  }
  return at
}
const known = new Map()
const order = (w, h, yFirst) => {
  const key = `${w} ${h} ${yFirst}`
  if (!known.has(key)) known.set(key, turns(w, h, yFirst))
  return known.get(key)
}
/** A texture's levels as the GXM has them: blocks sorted like texels, the other axis first, and A, R, G, B the other way round. */
export function forGxm(t) {
  const block = t.format.startsWith('dxt'), unit = t.format === 'dxt1' ? 8 : block ? 16 : { argb8: 4, b8: 1 }[t.format], faces = t.cube ? 6 : 1, out = []
  if (!unit) throw Error(`no ${t.format} on the Vita`)
  const face = t.bytes.length / faces
  for (let f = 0; f < faces; f++) {
    let at = f * face, w = t.w, h = t.h
    const levels = []
    for (let l = 0; l < (t.mips ?? 1); l++) {
      const [a, b] = block ? [Math.max(1, w >> 2), Math.max(1, h >> 2)] : [w, h], from = t.bytes.subarray(at, at + a * b * unit), to = Buffer.alloc(from.length)
      const vita = order(a, b, true), rsx = block ? null : order(a, b, false)
      for (let i = 0; i < a * b; i++) {
        const s = (rsx ? rsx[i] : i) * unit, d = vita[i] * unit
        if (unit === 4) { to[d] = from[s + 1]; to[d + 1] = from[s + 2]; to[d + 2] = from[s + 3]; to[d + 3] = from[s] } else from.copy(to, d, s, s + unit)
      }
      levels.push(to)
      at += from.length
      w = Math.max(1, w >> 1)
      h = Math.max(1, h >> 1)
    }
    const all = Buffer.concat(levels)
    out.push(all, Buffer.alloc(t.cube ? up(all.length, 2048) - all.length : 0))
  }
  return Buffer.concat(out)
}

export class Areas {
  constructor(path, most) {
    this.fd = openSync(path, 'w')
    this.most = most
    this.materials = []
    this.layouts = []
    this.shapes = []                    // of the layouts, and which each material has
    this.shaped = []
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
    this.shapes.push({ stride, attributes })
    return this.layouts.push(b) - 1
  }
  material(vertex, fragment, layout, flags = []) {
    const b = Buffer.alloc(40)
    b.write(vertex, 0, 15)
    b.write(fragment, 16, 15)
    b.writeUInt32BE(flags.reduce((n, f) => n | FLAGS[f], 0), 32)
    b.writeUInt32BE(layout, 36)
    this.shaped.push(this.shapes[layout])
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
      if (!seen.has(p.vertices)) seen.set(p.vertices, put(VITA ? this.vertices(p) : p.vertices, 16))
      u(p.material)
      u(seen.get(p.vertices))
      u(put(VITA ? indices.swap16() : indices, 2) / 2)
      u(p.index.length)
      for (let k = 0; k < 4; k++) { head.writeInt16BE(p.texture?.[k] ?? -1, o); o += 2 }
    })
    textures.forEach((t, i) => {
      const o = parts.length * 96 + i * 20
      head.set([FORMAT[t.format], t.mips ?? 1, t.wrap ?? (t.repeat ? 3 : 0), ANISO[t.aniso ?? 1], t.srgb ? 7 : 0, t.cube ? 6 : t.depth ? 3 : 2, t.depth ?? 1, 0], o)
      head.writeUInt16BE(t.w, o + 8)
      head.writeUInt16BE(t.h, o + 10)
      head.writeUInt32BE(put(VITA ? forGxm(t) : t.bytes, VITA && t.cube ? 2048 : 128), o + 12)
      head.writeUInt32BE(t.pitch ?? 0, o + 16)
    })
    if (VITA) this.native(head, parts.length, textures.length)
    const e = Buffer.alloc(48)
    ;[this.at / BLOCK, head.length, size, parts.length, textures.length, 0].forEach((v, k) => e.writeUInt32BE(v, k * 4))
    ;[...low, ...high].forEach((v, k) => e.writeFloatBE(v, 24 + k * 4))
    this.entries[index] = VITA ? e.swap32() : e
    const bytes = Buffer.concat([head, Buffer.alloc(up(head.length, BLOCK) - head.length), ...video, Buffer.alloc(up(size, BLOCK) - size)])
    writeSync(this.fd, bytes, 0, bytes.length, this.at)
    this.at += bytes.length
    return size
  }
  /** A piece's vertices with every number the other way round. */
  vertices(p) {
    const { stride, attributes } = this.shaped[p.material], b = Buffer.from(p.vertices)
    for (let v = 0; v < b.length; v += stride) for (const [, offset, size, type] of attributes) {
      const wide = WIDE[type]
      if (wide > 1) for (let k = 0; k < (type === 'cmp' ? 1 : size); k++) b.subarray(v + offset + k * wide, v + offset + (k + 1) * wide)[wide === 2 ? 'swap16' : 'swap32']()
    }
    return b
  }
  native(head, parts, textures) {
    for (let i = 0; i < parts; i++) { head.subarray(i * 96, i * 96 + 88).swap32(); head.subarray(i * 96 + 88, i * 96 + 96).swap16() }
    for (let i = 0; i < textures; i++) { const o = parts * 96 + i * 20; head.subarray(o + 8, o + 12).swap16(); head.subarray(o + 12, o + 20).swap32() }
  }
  close() {
    const b = Buffer.alloc(this.tables)
    // One that is missing has no parts.
    this.entries.forEach((e, i) => e && b.set(e, 32 + i * 48))
    const materials = 32 + this.most * 48, layouts = materials + this.materials.length * 40
    this.materials.forEach((m, i) => b.set(m, materials + i * 40))
    this.layouts.forEach((l, i) => b.set(l, layouts + i * 56))
    ;[0x41524541, this.most, this.materials.length, this.layouts.length, 32, materials, layouts, 0].forEach((v, i) => b.writeUInt32BE(v, i * 4))
    if (VITA) {
      // The pieces' are turned already, and so are names.
      const words = (from, to) => { if (to > from) b.subarray(from, to).swap32() }
      words(0, 32)
      this.materials.forEach((_, i) => words(materials + i * 40 + 32, materials + i * 40 + 40))
      this.layouts.forEach((_, i) => words(layouts + i * 56, layouts + i * 56 + 8))
    }
    writeSync(this.fd, b, 0, b.length, 0)
    closeSync(this.fd)
    return this.at
  }
}
