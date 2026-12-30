// node serve.mjs GAME CACHE PORT: a three.js game as its own Vite serves it, unchanged.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const [game, cache, port] = process.argv.slice(2)
process.chdir(game)
const { createServer } = await import(pathToFileURL(join(createRequire(join(game, 'package.json')).resolve('vite/package.json'), '../dist/node/index.js')))
const s = await createServer({ root: game, cacheDir: cache, logLevel: 'warn', server: { port: +port, strictPort: true, watch: null, hmr: false } })
await s.listen(); console.log('up')
