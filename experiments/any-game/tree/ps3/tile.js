import * as host from 'node:wasi'
import { prepareTile } from './tileworker.js'
const now = () => globalThis.performance.now(), f = (x) => x.toFixed(1)
const mb = () => { const m = globalThis.process?.memoryUsage?.(); return m ? 'heap ' + f(m.heapTotal / 1e6) + ' MB used ' + f(m.heapUsed / 1e6) : '' }
let n = 0; const ids = [36, 37, 44, 51]
host.frame(() => { if (n >= ids.length * 2) return; if (n++ % 2) return; const id = ids[n >> 1], t = now(), size = prepareTile(id); host.log('tile ' + id + ' ' + f(now() - t) + ' ms, ' + f(size / 1e6) + ' MB; ' + mb()); if (n >= ids.length * 2 - 1) host.log('done') })
