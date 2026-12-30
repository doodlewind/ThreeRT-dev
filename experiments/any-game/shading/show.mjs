// node show.mjs NAME [LINES]: what each program of a place computes from what changes, those with the most pixels first
import fs from 'node:fs'
import { OUT } from '../paths.mjs'
const name = process.argv[2], l = JSON.parse(fs.readFileSync(`${OUT}/out/${name}.json`))
const all = l.reduce((a, p) => a + (p.share ?? 0), 0), mean = l.reduce((a, p) => a + (p.share ?? 0) * (p.ops ?? 0), 0) / all, few = l.reduce((a, p) => a + (p.ops < 60 ? p.share : 0), 0) / all
console.log(name, l.length, 'programs;', l.filter((p) => p.error).length, 'errors;', 'covered', (100 * l.reduce((a, p) => a + (p.share ?? 0), 0)).toFixed(0) + '%;', 'live operations a pixel', mean.toFixed(0) + ';', (100 * few).toFixed(1) + '% of the pixels with fewer than 60')
for (const p of l.slice(0, +process.argv[3] || 14)) console.log(p.error ? p.label + ' ' + p.error.slice(0, 200) : `${(100 * p.share).toFixed(1).padStart(5)}% ${p.label.replace('renderPipeline_', '').padEnd(32)} ${(p.live || 'STILL').padEnd(52)} still ${String(p.still).padStart(4)} live ${String(p.ops).padStart(4)} corner ${String(p.corner).padStart(4)} tex ${p.stillTextures}/${p.liveTextures} channels ${p.channels}`)
