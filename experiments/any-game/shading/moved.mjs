// node moved.mjs NAMES: move.mjs's pictures in numbers; on = metres along the view, by = across it
import fs from 'node:fs'
import { OUT } from '../paths.mjs'
const places = process.argv.slice(2), pc = (v) => (100 * v).toFixed(1).padStart(5)
for (const n of places) { const r = JSON.parse(fs.readFileSync(`${OUT}/out/move-${n}.json`)); if (!r.out) { console.log(n, r.errors); continue }
  console.log(n + ' ' + Object.entries(r.out).map(([k, l]) => { const N = l.reduce((a, p) => a + p.pixels, 0), s = (f) => l.reduce((a, p) => a + p.pixels * p[f], 0) / N; return `${k.padEnd(5)} mean${pc(s('frozen'))}  over3%${pc(s('over3'))}  over10%${pc(s('over10'))} | corrected ${pc(s('tiled'))}  over3%${pc(s('tover3'))}  of ${(100 * N).toFixed(0)}% of the picture` }).join('\n      ')) }
