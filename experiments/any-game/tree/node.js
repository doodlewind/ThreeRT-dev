import './env.js'
import * as T from './webgpu.js'
import { spent } from './worker.js'
import { realtime } from '@game/realtime.js'
import { Drive } from '@game/drive.js'
import { Director } from '@game/director.js'
const s = 6949, t0 = performance.now(), m0 = process.memoryUsage()
const again = (e) => { console.log(e.stack.slice(0, 700)); process.exit(1) }; process.on('unhandledRejection', again)
const rt = await realtime({ width: 1280, height: 720, style: {}, addEventListener() {}, getContext: () => ({}) }, 1280, 720, undefined, 'high', [s])
const t1 = performance.now(), drive = new Drive(s), v = drive.state, director = new Director(1)
console.log('world made in', Math.round(t1 - t0), 'ms; tiles so far', spent)
await rt.stream(s); console.log('streamed', Math.round(performance.now() - t1), 'ms', spent)
let n = 0; rt.world.scene.traverse(() => n++); console.log(n, 'objects; memory', Math.round((process.memoryUsage().rss - m0.rss) / 1e6), 'MB')
const times = []; for (let i = 0; i < 300; i++) { const a = performance.now(); drive.tick?.(1 / 30, {}); const { shot } = director.frame(v, 1 / 30, 16 / 9); await rt.render(v, shot, 1 / 30, i === 0); times.push(performance.now() - a) }
console.log('frame ms', times.slice(60).reduce((a, b) => a + b) / 240, 'seen', T.stats.seen / T.stats.renders, 'renders a frame', T.stats.renders / 300, 's', v.s)
