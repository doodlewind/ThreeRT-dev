import './env.js'
import * as T from './webgpu.js'
import { spent } from './worker.js'
import { realtime } from '@game/realtime.js'
import { Drive } from '@game/drive.js'
import { Director } from '@game/director.js'
const s = 6949, now = () => performance.now()
const rt = await realtime({ width: 1280, height: 720, style: {}, addEventListener() {}, getContext: () => ({}) }, 1280, 720, undefined, 'high', [s])
const drive = new Drive(s), v = drive.state, director = new Director(1); await rt.stream(s)
// What the tree keeps in arrays, by who owns it.
const seen = new Set(), kinds = {}; let total = 0
const add = (what, a) => { const b = a?.buffer; if (!b || seen.has(b)) return; seen.add(b); total += b.byteLength; const k = kinds[what] ??= [0, 0]; k[0]++; k[1] += b.byteLength }
rt.world.scene.traverse((o) => { const g = o.geometry, n = (o.name || o.parent?.name || o.type).replace(/[\d.-]+/g, '#'); if (g) { for (const k in g.attributes) add(n + ' ' + k, g.attributes[k].array ?? g.attributes[k].data?.array); if (g.index) add(n + ' index', g.index.array) } if (o.instanceMatrix) add(n + ' instances', o.instanceMatrix.array); const m = o.material; for (const mm of Array.isArray(m) ? m : m ? [m] : []) for (const k in mm) { const i = mm[k]?.isTexture ? mm[k].image : null; if (i?.data) add('texture ' + k, i.data) } })
globalThis.gc?.(); const mu = process.memoryUsage()
console.log('heap', Math.round(mu.heapUsed / 1e6), 'arrays', Math.round(mu.arrayBuffers / 1e6), 'of the tree', Math.round(total / 1e6), 'MB')
for (const [k, [n, b]] of Object.entries(kinds).sort((a, b) => b[1][1] - a[1][1]).slice(0, 14)) console.log('  ', (b / 1e6).toFixed(1).padStart(6), 'MB', String(n).padStart(4), k)
const parts = {}, time = (o, k, n) => { const f = o[k]; o[k] = function (...a) { const t = now(), r = f.apply(this, a); parts[n] = (parts[n] ?? 0) + now() - t; return r } }
for (const k in rt.world) if (typeof rt.world[k] === 'function') time(rt.world, k, 'world.' + k)
const st = [0, 0, 0]
const N = 600; let tiles0 = spent.n, ms0 = spent.ms
for (let i = 0; i < N; i++) { const a = now(); drive.tick?.(1 / 30, {}); const b = now(); const { shot } = director.frame(v, 1 / 30, 16 / 9); const c = now(); await rt.render(v, shot, 1 / 30, i === 0); if (i >= 60) { st[0] += b - a; st[1] += c - b; st[2] += now() - c } if (i === 59) for (const k in parts) parts[k] = 0 }
console.log('drive', (st[0] / 540).toFixed(4), 'director', (st[1] / 540).toFixed(4), 'render', (st[2] / 540).toFixed(4), 'ms;', Object.entries(parts).map(([k, t]) => k + ' ' + (t / 540).toFixed(4)).join(', '))
let t = now(); for (let i = 0; i < 1000; i++) rt.world.scene.updateMatrixWorld(true); console.log('all matrices', ((now() - t) / 1000).toFixed(4), 'ms; tiles made on the way', spent.n - tiles0, 'in', Math.round(spent.ms - ms0), 'ms; s', Math.round(v.s))
