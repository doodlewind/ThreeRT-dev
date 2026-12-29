// What the script, the programs and the Python half of this directory know of a world: world.json, look.cg and film.bin from
// the game's facts, and its bodies with what they are made of in numbers.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { bodies } from './surfaces.mjs'

const { PNG } = createRequire(import.meta.url)('pngjs')
const N = 32                                  // of the tables for the film, each way

export function pack({ world, device, baked, out, data, game, pieces, anchor }) {
  const { way, meter, skies } = world, tiles = way.length / way.tile, rows = way.length / meter.every
  fs.writeFileSync(data + '/world.json', JSON.stringify({
    title: world.title, fps: world.fps, far: world.far, piece: world.piece, tile: way.tile, around: pieces, length: way.length,
    anchors: Array.from({ length: tiles }, (_, id) => anchor(id)).flat(),
    reach: device.reach, dense: world.dense, behind: world.behind, skies: { every: skies.every, count: way.length / skies.every },
    sites: world.sites.map(({ s }) => { const r = way.at(s); return [s, Math.round(r.x), Math.round(r.h)] }), siteReach: world.siteReach,
    sun: world.sun, haze: world.look.air.base, meter: { rows, views: meter.views, exposure: meter.exposure, shoulder: meter.shoulder, grain: meter.grain },
  }))
  // Without the stations.
  const read = JSON.parse(fs.readFileSync(baked + '/meter.json')), bin = Buffer.alloc(read.length * meter.views * 8)
  if (read.length !== rows) throw Error(`the meter read ${read.length} times, not ${rows}`)
  read.forEach((r, i) => r.slice(1).forEach((v, k) => bin.writeFloatBE(v, (i * meter.views * 2 + k) * 4)))
  fs.writeFileSync(out + '/meter.bin', device.order === 'little' ? bin.swap32() : bin)
  // The film without its shoulder, and with the most of it: q = c / (c + 1) in, as its root; blue goes by slices.
  const light = Array.from({ length: N }, (_, i) => { const e = i / (N - 1); return Math.min(e * e / Math.max(1 - e * e, 1e-9), 1e4) }), film = new Float32Array(2 * N ** 3 * 3)
  let at = 0
  for (const strength of [0, meter.shoulder]) for (const b of light) for (const g of light) for (const r of light) { film.set(world.develop([r, g, b], strength), at); at += 3 }
  fs.writeFileSync(data + '/film.bin', film)
  fs.writeFileSync(data + '/look.cg', look(world.look))
  fs.writeFileSync(data + '/facts.json', JSON.stringify({
    public: game + '/public', bodies: world.bodies, pictures: world.pictures, leaves: world.leaves, plants: { cells: world.plants.cells, test: world.plants.test, soft: world.plants.soft }, grain: world.grain,
    sun: world.sun, off: device.bodies,
  }))
  bodies({ world, baked, data, PNG })
}

// Numbers as the programs of ../shaders want them.
const kinds = (type) => ['', 2, 3, 4].map((n) => `#define LOOK${n || 1} ${type}${n}\n`).join('')
const number = (v) => { const s = String(v); return /[.e]/.test(s) ? s : s + '.0' }
function look(l) {
  const { air, glow, paper, bodies: b, wind, waves } = l, lines = []
  const put = (name, ...v) => lines.push(`#define ${name} ${v.length > 1 ? `LOOK${v.length}(${v.map(number).join(', ')})` : `LOOK1(${number(v[0])})`}`)
  put('AIR_CLEARS', air.clear); put('AIR_BASE', air.base); put('AIR_NEAR', air.near[0]); put('AIR_TO_FAR', +(1 / (air.near[1] - air.near[0])).toPrecision(4))
  put('GLOW_ALL', glow.all); put('GLOW_BRIGHT', glow.bright); put('GLOW_FROM', glow.from); put('GLOW_TO', glow.to); put('GLOW_MOST', glow.most); put('GLOW_TINT', ...glow.tint)
  put('PAPER_EDGE', paper.edge); put('PAPER_TINT', ...paper.tint)
  put('BOUNCED', ...b.bounced); put('OWN_COLOUR', ...b.own); put('INSIDE_TINT', ...b.inside); put('MIRROR', b.mirror)
  put('GLASS_LEAST', b.glass.least); put('GLASS_EDGE', b.glass.edge); put('GLASS_GREY', b.glass.grey); put('GLASS_TINT', ...b.glass.tint); put('GLASS_INSIDE', b.glass.inside)
  put('GLASS_OWN', ...b.glass.own); put('GLASS_KEEPS', b.glass.keeps[0]); put('GLASS_KEEPS_INSIDE', b.glass.keeps[1])
  put('WIND_FAR', ...wind.far); put('WIND_NEAR', ...wind.near); put('WIND_ACROSS', wind.across)
  put('WAVES', ...waves.size); put('WAVES_GO', ...waves.speed); put('WAVES_FLAT', ...waves.flat); put('WAVES_SUN', waves.sun)
  return '// Made by ../pack/world.mjs from what the game says of its look.\n#ifdef VERTEX\n' + kinds('float') + '#else\n' + kinds('half') + '#endif\n' + lines.join('\n') + '\n'
}
