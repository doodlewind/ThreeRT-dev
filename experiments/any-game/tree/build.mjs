// node build.mjs ENTRY OUT [ps3|near]: the game's own modules on a three.js that draws nothing, as one script. `ps3` puts
// ps3/page.js where the game says `document`, `fetch` or `Worker`; `near` is the same for this computer, to try it first.
// QUICK=0: every matrix at every call, as three.js has it. ROOM=1e12: arrays that only the GPU fills get their whole size.
import fs from 'node:fs'
import { join } from 'node:path'
import { GAME as G, use } from '../paths.mjs'
const { build } = use('esbuild'), HERE = import.meta.dirname
const names = new Set(); const all = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? all(join(d, e.name)) : e.name.endsWith('.js') ? [join(d, e.name)] : [])
for (const f of all(G + '/src')) for (const m of fs.readFileSync(f, 'utf8').matchAll(/import\s*\{([^}]+)\}\s*from\s*'three\/tsl'/g)) for (const n of m[1].split(',')) if (n.trim()) names.add(n.trim().split(/\s+as\s+/)[0])
const [entry, out, kind] = process.argv.slice(2), ps3 = kind === 'ps3' || kind === 'near'
await build({ entryPoints: [entry], inject: ps3 ? [join(HERE, process.env.PAGE ?? 'ps3/page.js')] : [], bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', outfile: out, logLevel: 'warning', legalComments: 'none', charset: 'utf8', define: { __PUBLIC__: JSON.stringify(G + '/public/'), __QUICK__: String(process.env.QUICK !== '0'), __ROOM__: process.env.ROOM ?? '65536', __LONGWAY_MEDIA__: JSON.stringify(Object.fromEntries(['terrain', 'models', 'textures', 'sound'].flatMap((d) => fs.readdirSync(join(G, 'public', d)).filter((n) => !n.startsWith('.')).map((n) => [d + '/' + n, { bytes: fs.statSync(join(G, 'public', d, n)).size, version: '0' }])))), 'import.meta.env': '{}', 'import.meta.url': '"file:///game/src/x.js"' }, external: ['node:*'], loader: { '.css': 'text' }, plugins: [{ name: 'hollow', setup(b) {
  if (kind === 'near') b.onResolve({ filter: /^node:wasi$/ }, () => ({ path: join(HERE, 'ps3/host-node.js') }))
  if (ps3) b.onResolve({ filter: /meshopt_(decoder|simplifier)\.module\.js$/ }, () => ({ path: join(HERE, 'ps3/simplify.js') }))
  b.onResolve({ filter: /^@game\// }, ({ path }) => ({ path: join(G, 'src', path.slice(6)) }))
  b.onResolve({ filter: /^three(\/webgpu)?$/ }, () => ({ path: join(HERE, 'webgpu.js') }))
  b.onResolve({ filter: /^three\/tsl$/ }, () => ({ path: 'tsl', namespace: 'tsl' }))
  b.onLoad({ filter: /.*/, namespace: 'tsl' }, () => ({ resolveDir: HERE, contents: `import { node, holds } from './any.js'\n` + [...names].map((n) => `export const ${n} = ${n === 'uniform' ? '(v) => holds(v)' : n === 'texture' || n === 'cubeTexture' ? '(v) => holds(v)' : 'node'}`).join('\n') }))
  b.onResolve({ filter: /^three\/addons\// }, ({ path }) => ({ path: join(G, 'node_modules/three/examples/jsm', path.slice(13)) }))
  b.onResolve({ filter: /^three\/src\// }, ({ path }) => ({ path: join(G, 'node_modules/three', path.slice(6)) }))
} }] })
console.log(out, fs.statSync(out).size >> 10, 'KiB', names.size, 'words of TSL')
