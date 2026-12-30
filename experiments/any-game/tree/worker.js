import * as W from '@game/tiles.worker.js'
export const spent = { ms: 0, n: 0 }
let ask, watch
export function hook(f) { watch = f }
export function start(answer) { globalThis.postMessage = (d, t) => { watch?.(d); answer(d, t) }; ask = globalThis.onmessage ?? ask }
export function tell(data) { const t = performance.now(); (globalThis.onmessage ?? ask)({ data }); spent.ms += performance.now() - t; spent.n++ }
void W
