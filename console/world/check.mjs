// Whether a game's description has no console in it, and the general part and the consoles no game:
//
//     node console/world/check.mjs
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { basename, join, relative } from 'node:path'

const CONSOLE = join(import.meta.dirname, '..'), skip = new Set(['node_modules', 'out', 'target', 'target-vita'])
let outside
function* files(dir) {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name)
    if (skip.has(name) || file === outside) continue
    if (statSync(file).isDirectory()) yield* files(file)
    else if (/\.(js|mjs|ts|py|c|h|rs|cg|sh)$/.test(name) && file !== import.meta.filename) yield file
  }
}
const devices = readdirSync(CONSOLE).filter((d) => existsSync(join(CONSOLE, d, 'world.mjs')))
const ports = readdirSync(join(CONSOLE, 'ports')).map((d) => join(CONSOLE, 'ports', d)).filter((d) => existsSync(join(d, 'world.js'))), example = join(import.meta.dirname, 'example')
const games = [...ports, join(example, 'port')]
const found = []
function look(dirs, names, what, but) {
  const word = new RegExp(`\\b(${names.join('|')})\\b`, 'i')
  for (const dir of dirs) for (const file of files(dir)) readFileSync(file, 'utf8').split('\n').forEach((line, i) => { if (word.test(line) && !but?.test(line)) found.push(`${relative(CONSOLE, file)}:${i + 1}: ${what}: ${line.trim().slice(0, 100)}`) })
}
look([...ports, example], [...devices, 'rsx', 'gxm', 'spu', 'playstation'], 'a console in a game')
const ids = [...ports.map((d) => basename(d)), ...games.map((d) => /id:\s*'(\w+)'/.exec(readFileSync(join(d, 'facts.js'), 'utf8'))[1])]
outside = example
look([join(CONSOLE, 'world'), join(CONSOLE, 'ps3/native'), join(CONSOLE, 'ps3/tools'), join(CONSOLE, 'vita/areas'), join(CONSOLE, 'vita/tools')], ids, 'a game in what is general')
// The formats that both renderers read are written down where the first of them is: ps3/native/{scene,areas,voices}.h.
look([join(CONSOLE, 'world')], devices, 'a console in what is general', /ps3\/(native|tools)/)
if (found.length) { console.error(found.join('\n')); process.exitCode = 1 } else console.log(`${games.length} world(s), ${devices.length} consoles: none knows the other`)
