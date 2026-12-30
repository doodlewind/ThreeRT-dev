// Build machine: what crosses the borders of the script (files, worker, compiled decoders), for a console to be given.
import '../env.js'
import fs from 'node:fs'
import * as worker from '../worker.js'
import { realtime } from '@game/realtime.js'
import { Drive } from '@game/drive.js'
import { Director } from '@game/director.js'
import { MeshoptSimplifier } from 'three/addons/libs/meshopt_simplifier.module.js'
const OUT = process.argv[2] + '/', LEAN = /^(ground\.(p|uv|idx|state|depth|verge|veil|ao|n)|current|shore|p|uv|depth|index|sod)$/
fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true })
const THIN = /^(grass|sward|shrubs|highCrowns|conifers)$/
const LITTLE = process.argv[3] === 'little'
const swap = (a) => { const b = Buffer.from(a.buffer.slice(a.byteOffset, a.byteOffset + a.byteLength)); if (LITTLE) return b; return a.BYTES_PER_ELEMENT === 2 ? b.swap16() : a.BYTES_PER_ELEMENT === 4 ? b.swap32() : a.BYTES_PER_ELEMENT === 8 ? b.swap64() : b }
const write = (name, value, lean) => { let at = 0; const parts = []; const put = (v, p) => { if (ArrayBuffer.isView(v)) { if (lean && THIN.test(p) && v.length > 1600) v = v.slice(0, Math.floor(v.length / 16 / 80) * 80 + 80); if (lean?.test(p)) v = v.slice(0, /uv/.test(p) ? 6 : /state|veil/.test(p) ? 12 : /depth|verge|ao|shore/.test(p) ? 3 : 9); const r = { t: v.constructor.name, at, n: v.length }; const b = swap(v); parts.push(b); at += b.length; const pad = -at & 7; parts.push(Buffer.alloc(pad)); at += pad; return { $: r } } if (Array.isArray(v)) return v.map((x, i) => put(x, p)); if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, put(x, p ? p + '.' + k : k)])); return v }
  const head = Buffer.from(JSON.stringify(put(value, ''))), size = head.length + (-(head.length + 4) & 7), h = Buffer.alloc(4 + size, 32); LITTLE ? h.writeUInt32LE(size) : h.writeUInt32BE(size); head.copy(h, 4); fs.writeFileSync(OUT + name, Buffer.concat([h, ...parts])) }
const key = (d) => typeof d === 'number' ? 't' + d : d.delta ? 'delta' : 'w' + d.water + '_' + d.lap
let full = 0, n = 0
worker.hook((d) => { write(d.key !== undefined ? d.key.replace('water', 'w').replace('/', '_') : 't' + d.id, d, LEAN); n++; const sum = (o) => Object.values(o).reduce((s, v) => s + (ArrayBuffer.isView(v) ? v.byteLength : v && typeof v === 'object' ? sum(v) : 0), 0); full += sum(d) })
let calls = 0; const simplify = MeshoptSimplifier.simplify; MeshoptSimplifier.simplify = (...a) => { const r = simplify.apply(MeshoptSimplifier, a); let h = 0; const v = a[1]; for (let i = 0; i < 30; i++) h += v[i] * (i + 1); write('s' + a[0].length + '_' + a[3] + '_' + Math.round(h * 100), r); calls++; return r }
const s = 6949, rt = await realtime({ width: 1280, height: 720, style: {}, addEventListener() {}, getContext: () => ({}) }, 1280, 720, undefined, 'high', [s])
const drive = new Drive(s), v = drive.state, director = new Director(1); await rt.stream(s)
for (let i = 0; i < 1200; i++) { drive.tick?.(1 / 30, {}); const { shot } = director.frame(v, 1 / 30, 16 / 9); await rt.render(v, shot, 1 / 30, i === 0); await new Promise((r) => setTimeout(r)) }
console.log('replies', n, Math.round(full / 1e6), 'MB; simplified', calls, 'until s', Math.round(v.s))
// Files, in the console's order of bytes. A mountain's file is cut to its first blocks, a model keeps no pictures.
const G = __PUBLIC__
const { MeshoptDecoder: D } = await import('three/addons/libs/meshopt_decoder.module.js'); await D.ready
const file = (n, b) => fs.writeFileSync(OUT + n.replace('/', '_'), b)
for (const n of fs.readdirSync(G + 'models').filter((n) => n.endsWith('.glb'))) {
  const b = fs.readFileSync(G + 'models/' + n), jl = b.readUInt32LE(12), j = JSON.parse(b.subarray(20, 20 + jl)), bin = b.subarray(28 + jl), views = j.bufferViews.map((v) => { const e = v.extensions?.EXT_meshopt_compression; if (!e) return Buffer.from(bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength)); const o = new Uint8Array(e.count * e.byteStride); D.decodeGltfBuffer(o, e.count, e.byteStride, new Uint8Array(bin.buffer, bin.byteOffset + (e.byteOffset ?? 0), e.byteLength), e.mode, e.filter); return Buffer.from(o.buffer) })
  const wide = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }, many = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }, done = new Set()
  for (const a of j.accessors) { const v = views[a.bufferView], w = wide[a.componentType], stride = j.bufferViews[a.bufferView].byteStride || w * many[a.type]; for (let i = 0; i < a.count; i++) for (let c = 0; c < many[a.type]; c++) { const at = (a.byteOffset ?? 0) + i * stride + c * w, k = a.bufferView + ':' + at; if (LITTLE || w === 1 || done.has(k)) continue; done.add(k); if (w === 2) v.subarray(at, at + 2).swap16(); else v.subarray(at, at + 4).swap32() } }
  for (const i of j.images ?? []) views[i.bufferView] = Buffer.alloc(4)
  let at = 0; const out = []; j.bufferViews = j.bufferViews.map((v, i) => { const r = { buffer: 0, byteOffset: at, byteLength: views[i].length, ...(v.byteStride ? { byteStride: v.byteStride } : {}) }; out.push(views[i], Buffer.alloc(-views[i].length & 3)); at += views[i].length + (-views[i].length & 3); return r })
  j.buffers = [{ byteLength: at }]; for (const k of ['extensionsUsed', 'extensionsRequired']) if (j[k]) j[k] = j[k].filter((x) => x !== 'EXT_meshopt_compression')
  const js = Buffer.from(JSON.stringify(j)), pad = -js.length & 3, h = Buffer.alloc(20 + js.length + pad, 32); h.writeUInt32LE(0x46546c67, 0); h.writeUInt32LE(2, 4); h.writeUInt32LE(28 + js.length + pad + at, 8); h.writeUInt32LE(js.length + pad, 12); h.writeUInt32LE(0x4e4f534a, 16); js.copy(h, 20); const t = Buffer.alloc(8); t.writeUInt32LE(at, 0); t.writeUInt32LE(0x4e4942, 4); file('models/' + n, Buffer.concat([h, t, ...out]))
}
const zlib = await import('node:zlib')
for (const n of ['massif.bin', 'needles.bin', 'sight.bin']) { const b = fs.readFileSync(G + 'terrain/' + n); const raw = n === 'sight.bin' ? zlib.gunzipSync(b) : Buffer.from(b); if (n === 'massif.bin') { const B = 2149 * 2; file('terrain/' + n, LITTLE ? raw.subarray(0, 16 * B) : Buffer.from(raw.subarray(0, 16 * B)).swap16()) } else if (n === 'sight.bin') { const h = new Uint32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length)), rows = h[2], o = new Uint32Array(4 + 6 * rows + 16 * rows); o.set(h.subarray(0, 4 + 6 * rows)); o[1] = 16; const b2 = Buffer.from(o.buffer); file('terrain/' + n, LITTLE ? b2 : b2.swap32()) } else file('terrain/' + n, LITTLE ? raw : raw.swap16()) }
console.log(fs.readdirSync(OUT).length, 'files', fs.readdirSync(OUT).reduce((s, n) => s + fs.statSync(OUT + n).size, 0) / 1e6, 'MB')
process.exit(0)
