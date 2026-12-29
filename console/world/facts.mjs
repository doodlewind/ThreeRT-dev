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
  try { return (await import(pathToFileURL(file))).default } finally { rmSync(dir, { recursive: true }) }
}
