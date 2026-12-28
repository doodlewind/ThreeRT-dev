// Lays a checkout of the game beside its ports, so that they find its modules, its scene and its packages:
//     node link.mjs ../../../../EdinburghRT
// The links are not in git. The game does not know that there are ports.
import { existsSync, lstatSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'

const here = import.meta.dirname, game = process.argv[2] && resolve(process.argv[2])
if (!game || !existsSync(join(game, 'walk/play.ts'))) throw Error('Usage: node link.mjs <a checkout of EdinburghRT>')
for (const name of ['art', 'geometry', 'notices', 'tools', 'viewer', 'walk', 'node_modules', 'package.json', 'tsconfig.json']) {
  const from = join(game, name), to = join(here, name), old = lstatSync(to, { throwIfNoEntry: false })
  if (!existsSync(from)) throw Error(from + ' is missing' + (name === 'node_modules' ? '. Run npm ci there' : ''))
  if (old && !old.isSymbolicLink()) throw Error(to + ' is not a link')
  if (old) unlinkSync(to)
  symlinkSync(realpathSync(from), to, 'junction')
}
console.log('The ports use ' + game)
