// EdinburghRT for the PS3, from the sources to a package:
//     node ps3/build.mjs [--cook] [--pkg] [--appid EDRT00001]
// The game has to be linked first (../link.mjs). The result is in out/ps3: app/ is what goes to USRDIR, <appid>.pkg
// installs it. A title reads its files from its own directory: one that stands beside another needs its own appid.
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values: wanted } = parseArgs({ options: { cook: { type: 'boolean' }, pkg: { type: 'boolean' }, appid: { type: 'string', default: 'EDRT00001' } } })
const title = wanted.appid
if (!/^[A-Z0-9]{9}$/.test(title)) throw Error('An appid has nine letters and digits: ' + title)
const root = resolve(import.meta.dirname, '..')
const out = join(root, 'out/ps3'), app = join(out, 'app')
const threert = resolve(root, '../../..'), console_ = join(threert, 'console/ps3')
if (!existsSync(join(console_, 'native'))) throw Error('No console/ps3/native in ' + threert)

function run(command, ...args) {
  const { status, error } = spawnSync(command, args, { cwd: root, stdio: 'inherit' })
  if (error) throw error
  if (status) process.exit(status)
}
mkdirSync(app, { recursive: true })
if (wanted.cook || !['scene.pak', 'rays.pak'].every((name) => existsSync(join(app, name)))) {
  if (!existsSync(join(out, 'fit.json'))) throw Error("No out/ps3/fit.json: the console's share of the prepared street (README.md beside link.mjs)")
  run('uv', 'run', '--script', 'ps3/cook/cook.py', app, join(out, 'fit'))
}
run('python3', join(console_, 'tools/shaders.py'), join(out, 'shaders'), join(console_, 'native/shaders'), join(root, 'ps3/shaders'))
rmSync(join(app, 'shaders'), { recursive: true, force: true })
cpSync(join(out, 'shaders'), join(app, 'shaders'), { recursive: true, filter: (path) => !path.endsWith('.asm') })

const notices = join(app, 'notices'), tsn = process.env.TSN_HOME ?? join(homedir(), '.tsn')
rmSync(notices, { recursive: true, force: true })
cpSync(join(root, 'notices'), notices, { recursive: true })
copyFileSync(join(root, 'ps3/NOTICE.txt'), join(notices, 'PS3.txt'))
copyFileSync(join(threert, 'macos/ThreeRT/Resources/fonts/OFL.txt'), join(notices, 'Geist-OFL.txt'))
for (const name of ['LICENSE-MIT', 'LICENSE-APACHE', 'THIRD_PARTY_NOTICES.md']) copyFileSync(join(tsn, name), join(notices, 'tsn-' + name))

run('node', join(threert, 'console/state/bundle.ts'), 'ps3/game.ts', join(out, 'walk.js'))
run('python3', join(console_, 'tools/native.py'), '--out', join(out, 'build'), '--app', join(out, 'walk.js'), '--appid', title,
  '--title', 'EdinburghRT', '--icon', join(root, 'ps3/icon.png'), ...(wanted.pkg ? ['--pkg', '--data', app] : []))
copyFileSync(join(out, 'build/EBOOT.BIN'), join(app, 'EBOOT.BIN'))
if (wanted.pkg) copyFileSync(join(out, 'build', title + '.pkg'), join(out, title + '.pkg'))
