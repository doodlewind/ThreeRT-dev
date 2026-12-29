// One kind of piece for one console, from what ../bake made:
//
//     node run.mjs KIND --port DIR --game DIR --device FILE --baked DIR --out DIR --data DIR [--from N] [--to N]
//
// KIND is ground, ranges, sky, things, around, water, sites, or world: what the script and the programs know of it all.
// `out` goes on the console, `data` into the script. From and to are pieces (rows of the table for the ranges), to try a few.
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { facts } from '../facts.mjs'

const { positionals: [kind], values: v } = parseArgs({ allowPositionals: true, options: Object.fromEntries(['port', 'game', 'device', 'baked', 'out', 'data', 'from', 'to'].map((k) => [k, { type: 'string' }])) })
const KINDS = ['ground', 'ranges', 'sky', 'things', 'around', 'water', 'sites', 'world']
if (!KINDS.includes(kind)) throw Error('one of ' + KINDS.join(', '))
for (const dir of [v.out, v.data]) mkdirSync(dir, { recursive: true })
const world = await facts(resolve(v.port), resolve(v.game)), device = (await import(pathToFileURL(resolve(v.device)))).default
const { way, piece } = world, pieces = way.length / piece
if (!Number.isInteger(pieces) || !Number.isInteger(way.tile / piece)) throw Error('a way of whole tiles, and tiles of whole pieces')
/** Places are the tile's, from its middle and from where it begins, in whole metres. */
const anchor = (tile) => { const r = way.at((tile + 0.5) * way.tile); return [Math.round(r.x), Math.round(r.h)] }
const { pack } = await import(`./${kind}.mjs`)
await pack({ world, device, baked: v.baked, out: v.out, data: v.data, game: v.game, pieces, perTile: way.tile / piece, anchor, from: +(v.from ?? 0), to: +(v.to ?? 1e9), named: Boolean(v.from ?? v.to) })
