// Texels in the order of the GXM, from those that the RSX has them in (../../world/pack/areas.mjs).
const up = (n, to) => Math.ceil(n / to) * to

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
  if (!unit) throw Error(`no ${t.format} here`)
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
