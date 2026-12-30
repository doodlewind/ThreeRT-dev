import { told } from './page.js'
export const MeshoptSimplifier = { ready: Promise.resolve(), supported: true, simplify(i, v, stride, target) { let h = 0; for (let k = 0; k < 30; k++) h += v[k] * (k + 1); const r = told('s' + i.length + '_' + target + '_' + Math.round(h * 100)); if (!r) throw new Error('not recorded: s' + i.length + '_' + target + '_' + Math.round(h * 100)); return r } }
export const MeshoptDecoder = { ready: Promise.resolve(), supported: true }
