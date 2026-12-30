import './env.js'
import * as worker from './worker.js'
import { realtime } from '@game/realtime.js'
const show = (o, p = '') => Object.entries(o).flatMap(([k, v]) => ArrayBuffer.isView(v) ? [[p + k, v.constructor.name, v.length, v.byteLength]] : v && typeof v === 'object' ? show(v, p + k + '.') : [[p + k, String(v).slice(0, 30)]])
let n = 0; const start = worker.hook((d) => { if (n++ === 3 || d.key !== undefined && n < 40) console.log(show(d).map((r) => r.join(' ')).join('\n') + '\n') })
await realtime({ width: 1280, height: 720, style: {}, addEventListener() {}, getContext: () => ({}) }, 1280, 720, undefined, 'high', [6949])
process.exit(0)
