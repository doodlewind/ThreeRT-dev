import { by } from './wrap.js'
import './env.js'
import { spent } from './worker.js'
import { realtime } from '@game/realtime.js'
const t = performance.now()
await realtime({ width: 1280, height: 720, style: {}, addEventListener() {}, getContext: () => ({}) }, 1280, 720, undefined, 'high', [6949])
console.log('made', Math.round(performance.now() - t), spent)
let all = 0; for (const e of by.values()) all += e[1]
console.log('allocated in big arrays', Math.round(all / 1e6), 'MB')
for (const [k, [n, b]] of [...by].sort((a, b) => b[1][1] - a[1][1]).slice(0, 22)) console.log((b / 1e6).toFixed(1).padStart(7), String(n).padStart(4), k)
process.exit(0)
