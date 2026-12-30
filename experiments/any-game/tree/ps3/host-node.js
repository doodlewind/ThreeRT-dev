import fs from 'node:fs'
const D = process.env.DATA + '/'
export const size = (n) => { try { return fs.statSync(D + n).size } catch { return -1 } }
export const load = (n, into) => { const b = fs.readFileSync(D + n); into.set(b); return b.length }
export const log = (t) => { process.stdout.write(t + '\n'); if (t === 'done') process.exit(0) }
export const frame = (f) => { const go = () => { f(1 / 30); setImmediate(go) }; go() }
