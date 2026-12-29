// A game's world on a console, from the game's own source to what goes on the machine:
//
//     node console/world/make.ts bake    --port DIR --game DIR --out DIR             what stands still, drawn in Chrome; goes on where it stopped
//     node console/world/make.ts pack    --port DIR --game DIR --out DIR --device D  that in pieces, as fine as the console can have it
//     node console/world/make.ts program --port DIR --game DIR --out DIR --device D  the script and the programs
//     node console/world/make.ts send    --port DIR --game DIR --out DIR --device D [--host H]   all of it to the machine
//     node console/world/make.ts still   --port DIR --game DIR --out DIR --at 100,2000 [--views 0,1]   what the game itself shows there, to compare
//
// --device is the name of a directory beside this one that has a world.mjs: what that console has room and time for, and the
// commands that only it needs. --from and --to do only those pieces, --only ground,sky only that of a bake.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { bundle } from './bundle.ts'
import { facts } from './facts.mjs'

const HERE = import.meta.dirname
const { positionals: [step], values: v } = parseArgs({ allowPositionals: true, options: Object.fromEntries(['port', 'game', 'out', 'device', 'host', 'from', 'to', 'only', 'at', 'views'].map((k) => [k, { type: 'string' as const }])) }) as { positionals: string[]; values: Record<string, string | undefined> }
const wanted = (name: string) => { const x = v[name]; if (!x) throw new Error(`--${name}?`); return x }

/** python with what the scripts of pack/ need. */
const python = (...args: string[]) => ['uv', 'run', '-q', '--python', '3.12', ...['numpy', 'Pillow', 'scipy', 'embreex', 'meshoptimizer', 'xatlas'].flatMap((p) => ['--with', p]), 'python', ...args]
const run = (command: string[]) => new Promise<void>((done, fail) => {
  const child = spawn(command[0]!, command.slice(1), { stdio: 'inherit' })
  child.on('error', fail).on('exit', (code) => code ? fail(new Error(`${command.slice(0, 4).join(' ')}: ${code}`)) : done())
})
const out = resolve(wanted('out')), baked = join(out, 'baked')
const part = ['from', 'to'].flatMap((k) => v[k] ? ['--' + k, v[k]!] : [])

async function main() {
  if (step === 'bake') {
    const { bake } = await import('./bake/run.mjs')
    await bake({ only: v.only?.split(','), port: resolve(wanted('port')), game: resolve(wanted('game')), baked, from: +(v.from ?? 0), to: +(v.to ?? 1e9), run, python })
    return
  }
  if (step === 'still') {
    const { stills } = await import('./bake/still.mjs'), list = (text: string) => text.split(',').map(Number)
    await stills({ port: resolve(wanted('port')), game: resolve(wanted('game')), baked, out: join(out, 'stills'), at: list(wanted('at')), views: list(v.views ?? '0') })
    return
  }
  const name = wanted('device'), file = resolve(HERE, '..', name, 'world.mjs')
  if (!existsSync(file)) throw new Error(`no world.mjs in console/${name}`)
  const device = (await import(file)).default, dirs = { out: join(out, name), files: join(out, name, 'files'), data: join(out, name, 'data') }
  mkdirSync(dirs.files, { recursive: true })
  mkdirSync(dirs.data, { recursive: true })
  const context = { ...dirs, python, host: v.host }
  const port = resolve(wanted('port')), game = resolve(wanted('game')), world = await facts(port, game)
  if (step === 'send') { for (const command of device.send({ ...context, id: world.id })) await run(command); return }
  if (step === 'pack') {
    const pieces = (kind: string) => run([process.execPath, join(HERE, 'pack/run.mjs'), kind, '--port', port, '--game', game, '--device', file, '--baked', baked, '--out', dirs.files, '--data', dirs.data, ...part])
    const script = (name: string, ...args: string[]) => run(python(join(HERE, 'pack', name), ...args))
    await pieces('world')
    if (!existsSync(join(baked, 'things/atlas.json'))) await script('atlas.py', dirs.data, baked)
    // The large ones two at a time.
    const queue = [() => pieces('ground'), () => pieces('things'), () => pieces('ranges'), () => pieces('water'), () => pieces('around'), () => pieces('sky'), () => pieces('sites'),
      ...Object.keys(world.bodies).map((body) => () => script('bodies.py', dirs.data, body)), () => script('sounds.py', device.order, world.sounds ? join(game, 'public', world.sounds) : '-', dirs.data, dirs.files)]
    await Promise.all([0, 1, 2].map(async () => { for (let job; job = queue.shift();) await job() }))
    await script('scene.py', dirs.data, baked, join(dirs.files, 'scene.pak'))
    for (const command of device.pack?.(context) ?? []) await run(command)
    return
  }
  if (step === 'program') {
    const app = join(dirs.out, 'app.js')
    console.log('script:', await bundle({ script: join(port, 'play.ts'), game: join(game, 'src'), baked: dirs.data, out: app }), 'bytes')
    for (const command of device.program({ ...context, app, id: world.id, title: world.title, shaders: [dirs.data, join(HERE, 'shaders')] })) await run(command)
    return
  }
  throw new Error('bake, pack, program, send or still')
}
await main()
