// What a game says of its world, `facts.js` in its port, as a module of Node: `@game/` in it is the game's own source.
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function facts(port, game) {
  const { outputFiles } = await build({
    entryPoints: [join(port, 'facts.js')], bundle: true, write: false, format: 'esm', platform: 'node',
    plugins: [{ name: 'game', setup(b) { b.onResolve({ filter: /^@game\// }, ({ path }) => ({ path: resolve(game, 'src', path.slice(6)) })) } }],
  })
  const dir = mkdtempSync(join(tmpdir(), 'world-')), file = join(dir, 'facts.mjs')
  writeFileSync(file, outputFiles[0].text)
  try { return whole((await import(pathToFileURL(file))).default) } finally { rmSync(dir, { recursive: true }) }
}

/** What a world need not say, for one that has no such thing or no wish. */
function whole(w) {
  const { length, tile } = w.way, over = (plain, own) => Object.fromEntries(Object.entries({ ...plain, ...own }).map(([k, v]) => [k, plain[k]?.constructor === Object ? over(plain[k], own?.[k]) : v]))
  return {
    fps: 30, far: 10000, piece: tile, dense: [], sunny: 2.5, sun: [0.5, 0.15], sites: [], siteReach: 0, surfaces: {}, leaves: {}, source: {}, pictures: 1, surface: () => 'solid', develop: filmic, ...w,
    behind: over({ open: 25, dense: 14 }, w.behind),
    water: over({ bands: [] }, w.water),
    ranges: over({ rows: Math.max(1, Math.round(length / 100)) }, w.ranges),
    skies: over({ every: length }, w.skies),
    meter: over({ every: length, views: 1, exposure: 1, shoulder: 1, grain: 0 }, w.meter),
    plants: over({ cells: 4, test: 0.5, soft: 0 }, w.plants),
    look: over({
      air: { clear: 0, base: 1, near: [1e5, 2e5] },
      glow: { all: 0, bright: 0, from: 1, to: 2, most: 6, tint: [1, 1, 1] },
      paper: { edge: 0, tint: [1, 1, 1] },
      bodies: { bounced: [0.25, 0.25, 0.25], glass: { least: 0.08, edge: 0.8, grey: 0.3, tint: [1, 1, 1], inside: 0.3, own: [0, 0, 0], keeps: [0.3, 0.03] }, mirror: 0.95, own: [0, 0, 0], inside: [0.35, 0.35, 0.35] },
      wind: { far: [0.034, 2.2, 0.52, 0.24], near: [0.027, 0.12, 0.81], across: 0.387 },
      waves: { size: [0.043, 0.0127], speed: [0.011, 0.006, -0.0041, 0.0052], flat: [9, 0.04], sun: 5 },
    }, w.look),
  }
}
/** Three.js's ACESFilmicToneMapping, as one sees it. */
function filmic(rgb) {
  const by = (m, v) => m.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2])
  const seen = by([[0.59719, 0.35458, 0.04823], [0.076, 0.90834, 0.01566], [0.0284, 0.13383, 0.83777]], rgb.map((v) => v / 0.6)).map((v) => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081))
  return by([[1.60475, -0.53108, -0.07367], [-0.10208, 1.10813, -0.00605], [-0.00327, -0.07276, 1.07602]], seen).map((v) => Math.min(1, Math.max(0, v))).map((v) => v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)
}
