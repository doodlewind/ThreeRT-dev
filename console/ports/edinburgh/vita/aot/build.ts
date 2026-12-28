// Bundle the game, compile it with tsn and archive it for the Vita linker.
// Runs under Bun on macOS, Linux and Windows without a shell.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const root = join(import.meta.dir, '../..')
const src = import.meta.dir
const out = join(root, 'out/vita/aot')
const windows = process.platform === 'win32'
const exe = windows ? '.exe' : ''
const sdk = process.env.VITASDK || join(homedir(), 'vitasdk')
const tsn = process.env.TSN_BIN || join(homedir(), '.local/bin/tsn' + exe)
const home = process.env.TSN_HOME || join(homedir(), '.tsn')
const python = process.env.PYTHON || (windows ? 'python' : 'python3')
// bsdtar ships with Windows. The tar of Git for Windows rejects drive letters.
const tar = windows ? join(process.env.SystemRoot || 'C:/Windows', 'System32/tar.exe') : 'tar'
const env = { ...process.env, TSN_NO_TELEMETRY: '1', DO_NOT_TRACK: '1', TSN_NO_TYPECHECK: '1' }

type Options = { cwd?: string; env?: Record<string, string | undefined> }
function run(cmd: string[], { cwd = out, env: extra }: Options = {}) {
  const child = Bun.spawnSync(cmd, { cwd, env: { ...env, ...extra }, stdout: 'inherit', stderr: 'inherit' })
  if (!child.success) throw Error('Failed: ' + cmd.slice(0, 2).join(' '))
}
const hash = (...parts: (string | Uint8Array)[]) => {
  const h = createHash('sha256')
  for (const part of parts) h.update(part)
  return h.digest('hex')
}
const digest = (path: string) => hash(readFileSync(path))

if (Bun.spawnSync([tsn, '--version'], { env }).stdout.toString().trim() !== 'tsn 0.5.2') throw Error('Expected tsn 0.5.2')
mkdirSync(join(out, 'lib/node'), { recursive: true })
const consoles = join(root, '../..')
run(['node', join(consoles, 'state/bundle.ts'), join(src, 'game.ts'), join(out, 'walk.js'), '--state', join(root, 'state.ts'),
  '--rust', join(src, '../src/state.rs'), '--of', "EdinburghRT's walk"], { cwd: root })

// The runtime for pointers of 32 bits, as console/vita/aot has it for every program on the Vita. What this game asks of the
// renderer is in aot_natives.h.
run([python, join(consoles, 'vita/aot/runtime.py'), out])
const rt = 'tsn/rt'
const runtime = readFileSync(join(out, rt, '.stamp'), 'utf8')
cpSync(join(home, 'lib'), join(out, 'lib'), { recursive: true })
cpSync(join(src, 'wasi.ts'), join(out, 'lib/node/wasi.ts'))

// Recompute the controller bundle before deciding whether the ARM archive
// can be reused. Compiler, intrinsic declarations and target runtime count too.
const inputs = ['bridge.c', 'wasi.ts', 'aot_natives.h', 'build.ts'].map((name) => join(src, name))
const fingerprint = hash(
  runtime,
  ...[tsn, join(out, 'walk.js'), ...inputs, join(consoles, 'ps3/aot/unit.py'), join(out, rt, 'tsn2_console_host.h')].map(digest),
)
const library = join(out, 'libwalk.a')
const key = join(out, 'aot.json')
const previous = existsSync(key) && existsSync(library) ? JSON.parse(readFileSync(key, 'utf8')) : {}
if (previous.fingerprint === fingerprint && previous.library === digest(library)) {
  console.log('Current tsn ARM archive ' + fingerprint)
  process.exit()
}
for (const name of ['LICENSE-MIT', 'LICENSE-APACHE', 'THIRD_PARTY_NOTICES.md'])
  cpSync(join(home, name), join(out, name))
const tool = (name: string) => join(sdk, 'bin/arm-vita-eabi-' + name + exe)
const cc = [
  tool('gcc'),
  ...'-c -O3 -fno-math-errno -fno-trapping-math -mcpu=cortex-a9 -mfpu=neon-fp16 -mfloat-abi=hard -D__vita__'.split(' '),
  '-Wno-attributes',
  '-I' + src,
  ...['', '/third_party/libregexp', '/third_party/llhttp'].map((dir) => '-I' + rt + dir),
]
run([...cc, '-O2', join(consoles, 'ps3/aot/tsn2_rt_console.c'), '-o', 'rt.o'])
run([tsn, 'build', 'walk.js'], { env: { TSN_LIB: join(out, 'lib'), TSN_OUT: join(out, 'raw.c') } })
run([python, join(consoles, 'ps3/aot/unit.py'), 'raw.c', 'walk.c', 'ilp32'])
if (!readFileSync(join(out, 'walk.c'), 'utf8').includes('__tsn2_ed_register(')) throw Error('Missing intrinsic')
run([...cc, 'walk.c', '-o', 'walk.o'])
run([...cc, join(src, 'bridge.c'), '-o', 'bridge.o'])
rmSync(library, { force: true })
run([tool('ar'), 'rcs', 'libwalk.a', 'bridge.o', 'walk.o', 'rt.o'])
run([tool('size'), 'libwalk.a'])
writeFileSync(key, JSON.stringify({ fingerprint, library: digest(library) }, null, 2) + '\n')
