// EdinburghRT for the PS3, from the sources to a package:
//     node ps3/build.mjs [--cook] [--pkg]
// The game has to be linked first (../link.mjs). The
// result is in out/ps3: app/ is what goes to USRDIR, EDRT00001.pkg installs it.
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const title = 'EDRT00001'
const root = resolve(import.meta.dirname, '..')
const out = join(root, 'out/ps3'), app = join(out, 'app')
const threert = resolve(root, '../../..'), console_ = join(threert, 'console/ps3')
const wanted = new Set(process.argv.slice(2))
for (const flag of wanted) if (!['--cook', '--pkg'].includes(flag)) throw Error('Usage: node ps3/build.mjs [--cook] [--pkg]')
if (!existsSync(join(console_, 'native'))) throw Error('No console/ps3/native in ' + threert)

function run(command, ...args) {
  const { status, error } = spawnSync(command, args, { cwd: root, stdio: 'inherit' })
  if (error) throw error
  if (status) process.exit(status)
}
mkdirSync(app, { recursive: true })
if (wanted.has('--cook') || !['scene.pak', 'rays.pak'].every((name) => existsSync(join(app, name)))) run('uv', 'run', '--script', 'ps3/cook/cook.py', app)
run('python3', join(console_, 'tools/shaders.py'), join(out, 'shaders'), join(console_, 'native/shaders'), join(root, 'ps3/shaders'))
rmSync(join(app, 'shaders'), { recursive: true, force: true })
cpSync(join(out, 'shaders'), join(app, 'shaders'), { recursive: true, filter: (path) => !path.endsWith('.asm') })

const notices = join(app, 'notices'), tsn = process.env.TSN_HOME ?? join(homedir(), '.tsn')
rmSync(notices, { recursive: true, force: true })
cpSync(join(root, 'notices'), notices, { recursive: true })
copyFileSync(join(root, 'ps3/NOTICE.txt'), join(notices, 'PS3.txt'))
copyFileSync(join(threert, 'macos/ThreeRT/Resources/fonts/OFL.txt'), join(notices, 'Geist-OFL.txt'))
for (const name of ['LICENSE-MIT', 'LICENSE-APACHE', 'THIRD_PARTY_NOTICES.md']) copyFileSync(join(tsn, name), join(notices, 'tsn-' + name))

run('node', '--no-warnings', 'ps3/bundle.mjs', join(out, 'walk.js'))
run('python3', join(console_, 'tools/native.py'), '--out', join(out, 'build'), '--app', join(out, 'walk.js'), '--appid', title,
  '--title', 'EdinburghRT', '--icon', join(root, 'ps3/icon.png'), ...(wanted.has('--pkg') ? ['--pkg', '--data', app] : []))
copyFileSync(join(out, 'build/EBOOT.BIN'), join(app, 'EBOOT.BIN'))
if (wanted.has('--pkg')) copyFileSync(join(out, 'build', title + '.pkg'), join(out, title + '.pkg'))
