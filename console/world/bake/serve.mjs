// The game's own source, read only, next to the bake's page: node serve.mjs GAME PORT-DIR CACHE [plain]
//
// It is served as the game itself is, by its own Vite and its own configuration. Two things in a game's programs are not for a
// picture that is looked at later from elsewhere: the air before a surface, and what a moving thing keeps from it. facts.js has
// the lines that say them, as `source`; a line that is gone stops the bake. `plain` changes nothing.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer as listen } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { facts } from '../facts.mjs'

const [game, port, cache, plain] = process.argv.slice(2), here = import.meta.dirname
process.chdir(game)
const pack = createRequire(join(game, 'package.json')).resolve('vite/package.json'), exports = JSON.parse(readFileSync(pack, 'utf8')).exports['.']
const { createServer } = await import(pathToFileURL(join(pack, '..', typeof exports === 'string' ? exports : exports.import ?? exports.default)))
/** One that nobody has. */
const number = await new Promise((done) => { const s = listen().listen(0, () => { const { port } = s.address(); s.close(() => done(port)) }) })
const changes = plain ? {} : (await facts(port, game)).source ?? {}
const server = await createServer({
  root: game, cacheDir: cache + (plain ? '/vite-plain' : '/vite'), logLevel: 'warn',
  server: { port: number, strictPort: true, watch: null, hmr: false, fs: { allow: [game, here, port] } },
  plugins: [{
    name: 'bake',
    enforce: 'pre',
    async resolveId(id, from) {
      // three comes from the game's own packages, as one shared instance.
      if (/^three(\/|$)/.test(id) && from && (from.startsWith(here) || from.startsWith(port))) return this.resolve(id, game + '/src/main.js', { skipSelf: true })
      if (id.startsWith('@game/')) return `${game}/src/${id.slice(6)}`
      if (id === '@world') return port + '/world.js'
    },
    transform(code, id) {
      const list = changes[id.split('?')[0].slice(game.length + 1)]
      if (!list) return
      for (const [from, to] of list) {
        if (code.split(from).length !== 2) throw new Error(`${id} has changed: ${from}`)
        code = code.replace(from, () => to)
      }
      return { code, map: null }
    },
    configureServer(s) {
      s.middlewares.use('/bake.html', async (_, res) => {
        for (const [k, v] of [['Content-Type', 'text/html'], ['Cross-Origin-Opener-Policy', 'same-origin'], ['Cross-Origin-Embedder-Policy', 'require-corp']]) res.setHeader(k, v)
        res.end(await s.transformIndexHtml('/bake.html', `<!doctype html><canvas id=c></canvas><script type="module" src="/@fs${here}/page.js"></script>`))
      })
    },
  }],
})
await server.listen()
process.send?.(number)
