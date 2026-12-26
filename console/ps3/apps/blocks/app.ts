// The smallest native app: blocks on a floor under a sky, one sun, two lamps, an
// orbiting camera, y up as in Three.js. It is the first thing to run after a
// change to the host.
import * as host from 'node:wasi'
const names = ['p_fog', 'p_ambient', 'p_sun', 'p_sky']
const text = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)))
host.submit(0, text(names.join('\0') + '\0\0'), 0)
host.submit(6, text('spinner\0sky\0\0'), 0)
const view = new Float32Array(40), params = new Float32Array(names.length * 4)
const nodes = new Float32Array(9 * 32), lights = new Float32Array(2 * 8), quads = new Float32Array(12)
params.set([0.012, 0.35, 0.42, 0.5, 0.3, 0.36, 0.45, 0, 1.0, 0.82, 0.62, 0, 0.12, 0.2, 0.32, 0])
// The light of what rays hit: sky from above and below, the sun, fog.
const baked = new Float32Array(44)
baked.set([0.42, 0.5, 0.6, 0, 0.084, 0.1, 0.12])
baked.set([1.0, 0.82, 0.62, 0, 0.35, 0.42, 0.5, -0.0002, 1], 32)
nodes.set([1, -1, 4, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], 8 * 32)
let time = 0, angle = 0, frames = 0
host.frame((dt, buttons, lx, ly, rx) => {
  time += dt
  angle += dt * (0.25 + rx * 2)
  const c = Math.cos(angle), s = Math.sin(angle), d = 13, tilt = 0.32
  const forward = [-c * Math.cos(tilt), -Math.sin(tilt), s * Math.cos(tilt)], right = [-s, 0, -c]
  const up = [-right[2]! * forward[1]!, right[2]! * forward[0]! - right[0]! * forward[2]!, right[0]! * forward[1]!]
  view.set([...right, ...up, ...forward, c * d, 5.2, -s * d, 49, 0.1, 300, 1, 0.45, 0.82, -0.35, 1, 14, 60, 80, 1, 0, 1, 0, 0, 1, 1, 15, 0, 0.05, 0.12, 0.85, 7, 0, 1, 0])
  for (let i = 0; i < 8; i++) {
    const a = time * 0.7 + i, u = Math.cos(a), v = Math.sin(a), x = (i - 3.5) * 1.6
    nodes.set([0, -1, 0, 0, u, 0, -v, x, 0, 1, 0, 1 + 0.3 * Math.sin(a), v, 0, u, -5 * Math.sin(i), 0.5 + 0.5 * u, 0.5, 0.5 - 0.5 * u, 1], i * 32)
  }
  const on = buttons & 0x4000 ? 0 : 3
  lights.set([2, 2.2, 0, 9, on, 0.7 * on, 0.4 * on, 0, -5, 2.2, 3, 9, 0, 0.8 * on, 2 * on, 0])
  quads.set([40, 640, 220, 40, 0, 0, 1, 1, 1, 1, 1, 0.8])
  host.submit(1, view, 1)
  host.submit(2, params, names.length)
  host.submit(3, lights, 2)
  host.submit(4, nodes, 9)
  host.submit(5, quads, 1)
  host.submit(8, baked, 1)
  if (++frames === 60) host.log('sixty frames, ' + time.toFixed(3) + ' s')
})
