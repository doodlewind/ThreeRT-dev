// The bodies of ../bake/actor.js, each part with one word for what it is made of and the game's own changes to its numbers.
import fs from 'node:fs'

const FIELDS = [['at', 3], ['normal', 3], ['uv', 2], ['color', 3], ['finish', 3], ['index', 3]]
const linear = (v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4, srgb = (v) => v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055

export function bodies({ world, baked, data, PNG }) {
  const dir = data + '/bodies', shades = world.shades ?? {}, scale = {}
  fs.mkdirSync(dir, { recursive: true })
  // A picture with a light of its own keeps that, as bright as eight bits can have it; its vertices know how bright that is.
  for (const [name, shade] of Object.entries(shades)) {
    const png = PNG.sync.read(fs.readFileSync(`${baked}/bodies/${name}.png`)), { width: w, height: h, data: d } = png, out = new Float32Array(w * h * 3)
    let most = 0
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, c = shade([0, 1, 2].map((k) => linear(d[4 * i + k] / 255)), (x + 0.5) / w, 1 - (y + 0.5) / h)
      out.set(c, 3 * i)
      most = Math.max(most, ...c)
    }
    scale[name] = (Math.ceil(Math.sqrt(most) * 255) / 255) ** 2           // a root in a byte of a vertex
    for (let i = 0; i < w * h; i++) for (let k = 0; k < 3; k++) d[4 * i + k] = Math.round(255 * srgb(out[3 * i + k] / scale[name]))
    fs.writeFileSync(`${dir}/${name}.png`, PNG.sync.write(png))
  }
  for (const name of Object.keys(world.bodies)) {
    const meta = JSON.parse(fs.readFileSync(`${baked}/bodies/${name}.json`)), blob = fs.readFileSync(`${baked}/bodies/${name}.bin`), parts = [], bytes = []
    let at = 0
    for (const p of meta.parts) {
      const a = {}
      for (const [k] of FIELDS) { a[k] = new (k === 'index' ? Uint32Array : Float32Array)(blob.buffer.slice(blob.byteOffset + at, blob.byteOffset + at + p[k] * 4)); at += p[k] * 4 }
      const made = world.surface(p)
      if (!made) continue
      world.each?.(p, a)
      if (p.picture in scale) a.color.fill(scale[p.picture])
      if (p.mirrored) for (let i = 0; i < a.index.length; i += 3) { const q = a.index[i]; a.index[i] = a.index[i + 2]; a.index[i + 2] = q }
      const picture = p.picture ? (p.picture in scale ? dir : baked + '/bodies') + `/${p.picture}.png` : undefined
      parts.push({ node: p.node, kind: p.picture ? `${made}:${p.picture}` : made, picture, shift: p.shift ?? [1, 1, 0, 0], ...Object.fromEntries(FIELDS.map(([k]) => [k, p[k]])) })
      for (const [k] of FIELDS) bytes.push(Buffer.from(a[k].buffer))
    }
    fs.writeFileSync(`${dir}/${name}.json`, JSON.stringify({ nodes: meta.nodes, parts }))
    fs.writeFileSync(`${dir}/${name}.bin`, Buffer.concat(bytes))
  }
}
