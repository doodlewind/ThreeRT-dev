import { self as own } from './workerself.js'
import '@game/tiles.worker.js'
const sum = (o) => Object.values(o).reduce((s, v) => s + (ArrayBuffer.isView(v) ? v.byteLength : v && typeof v === 'object' ? sum(v) : 0), 0)
export function prepareTile(id) { let size = 0; own.postMessage = (d) => { size = sum(d) }; own.onmessage({ data: id }); return size }
