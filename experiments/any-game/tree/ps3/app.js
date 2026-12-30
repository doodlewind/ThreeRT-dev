import * as host from 'node:wasi'
import { pump, tiles, console } from './page.js'
import * as T from '../webgpu.js'
import { realtime } from '@game/realtime.js'
import { Drive } from '@game/drive.js'
import { Director } from '@game/director.js'
const now = () => globalThis.performance.now(), say = (...a) => host.log(a.join(' ')), f = (x) => x.toFixed(2)
const mb = () => { const m = globalThis.process?.memoryUsage?.(); return m ? 'heap ' + f(m.heapTotal / 1e6) + ' MB, used ' + f(m.heapUsed / 1e6) : '' }
const s = 6949, N = 600; let started = false, run
const parts = {}, time = (o, k, n) => { const g = o[k]; if (typeof g !== 'function') return; o[k] = function (...a) { const t = now(), r = g.apply(this, a); parts[n] = (parts[n] ?? 0) + now() - t; return r } }
async function begin() {
  const t0 = now(); say('making the world;', mb())
  const rt = await realtime({ width: 1280, height: 720, style: {}, addEventListener() {}, getContext: () => ({}) }, 1280, 720, undefined, 'high', [s])
  say('world made in', f(now() - t0), 'ms, reading the worker\'s answers', f(tiles.ms), 'ms, told', tiles.told, 'missing', tiles.missing.join(), mb())
  const drive = new Drive(s), v = drive.state, director = new Director(1); await rt.stream(s)
  let n = 0, meshes = 0; rt.world.scene.traverse((o) => { n++; if (o.isMesh) meshes++ }); say(n, 'objects', meshes, 'meshes;', mb())
  for (const k in rt.world) if (!['scene', 'camera', 'renderer', 'assets'].includes(k)) { time(rt.world, k, k); const o = rt.world[k]; if (o && typeof o === 'object' && !Array.isArray(o)) for (const m of ['update', 'camera', 'render', 'roots']) if (Object.getOwnPropertyDescriptor(o, m)?.writable !== false) time(o, m, k + '.' + m) }
  time(rt.world.scene, 'updateMatrixWorld', 'scene.updateMatrixWorld'); time(T.WebGPURenderer.prototype, 'render', 'renderer.render')
  let i = 0; const st = [0, 0, 0], all = []
  run = async () => {
    const a = now(); drive.tick?.(1 / 30, {}); const b = now(); const { shot } = director.frame(v, 1 / 30, 16 / 9); const c = now(); await rt.render(v, shot, 1 / 30, i === 0); const d = now()
    if (i === 59) { for (const k in parts) parts[k] = 0; T.stats.renders = T.stats.seen = 0 }
    if (i >= 60) { st[0] += b - a; st[1] += c - b; st[2] += d - c; all.push(d - a) }
    if (++i === 60 + N) {
      all.sort((x, y) => x - y); const m = (x) => f(x / N)
      say('per frame: drive', m(st[0]), 'director', m(st[1]), 'render', m(st[2]), 'ms; median', f(all[N >> 1]), 'p95', f(all[N * .95 | 0]), 'worst', f(all[N - 1]), '; pictures', f(T.stats.renders / N), 'meshes in one', f(T.stats.seen / T.stats.renders), 's', f(v.s))
      say(Object.entries(parts).sort((x, y) => y[1] - x[1]).map(([k, t]) => k + ' ' + m(t)).join(', '))
      let t = now(); for (let k = 0; k < 50; k++) rt.world.scene.updateMatrixWorld(); const quiet = f((now() - t) / 50); say('nothing moved', quiet); t = now(); for (let k = 0; k < 50; k++) rt.world.scene.updateMatrixWorld(true); say('all matrices', f((now() - t) / 50), 'ms;', mb(), 'worker told', tiles.told, 'in', f(tiles.ms), 'missing', tiles.missing.join())
      run = null; say('done')
    }
  }
}
host.log('script is up')
let busy = false
const guard = (p) => p.catch((e) => { say('failed', e?.stack ?? e); run = null }).finally(() => { busy = false })
host.frame(() => { pump(); if (busy) return; if (!started) { started = true; busy = true; guard(begin()) } else if (run) { busy = true; guard(run()) } })
