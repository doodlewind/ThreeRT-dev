// Compiles Cg on the Vita itself, where Sony's compiler is.
//   bun vita/build.ts compiler && bun vita/cg.ts boot
//   bun vita/cg.ts programs.json out.json
// The input lists { name, stage: "vertex" | "fragment", source }, and the output
// adds `gxp` in base64 and the compiler's `messages`. A source that was compiled
// before comes from out/vita/gxp, without the Vita.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { json, sha256 } from './assets.ts'
import { devkit, out, pocket, share, title } from './paths.ts'

export interface Source {
  name: string
  stage: 'vertex' | 'fragment'
  source: string
}
export interface Program extends Source {
  gxp: string
  messages: string
}
const cache = join(out, 'gxp')
const key = (s: Source) => join(cache, sha256(Buffer.from(s.stage + '\0' + s.source)))

async function connect() {
  const { guardDeviceCommand } = await import(join(pocket, 'tools/device-lease.ts'))
  const { VitaUsbClient } = await import(join(devkit, 'vita/tools/vita-dev-client.ts'))
  await guardDeviceCommand('vita:usb')
  return new VitaUsbClient(share, title, 60000)
}

async function boot() {
  const client = await connect()
  const info = JSON.parse(readFileSync(join(out, 'compiler.runtime.json'), 'utf8'))
  const payload = readFileSync(join(out, info.self))
  if (sha256(payload) !== info.selfSha256) throw Error('Build checksum mismatch')
  // The container ignores a build that runs already.
  if (client.status().nativeBuild !== info.nativeBuild) await client.command('native', { payload, build: info.nativeBuild })
  const status = await client.waitFor((s: Record<string, any>) => s.nativeBuild === info.nativeBuild && s.engine?.stage === 'compiler')
  if (status.error) throw Error(status.error)
  console.log('The compiler runs as ' + info.nativeBuild)
}

function pack(list: Source[]) {
  const word = (n: number) => {
    const b = Buffer.alloc(4)
    b.writeUInt32LE(n)
    return b
  }
  const parts = [word(list.length)]
  for (const { name, stage, source } of list) {
    const [n, s] = [Buffer.from(name), Buffer.from(source)]
    parts.push(word(stage === 'vertex' ? 0 : 1), word(n.length), word(s.length), n, s)
  }
  return Buffer.concat(parts)
}

export async function compile(list: Source[]): Promise<Program[]> {
  mkdirSync(cache, { recursive: true })
  const missing = list.filter((s, n) => !existsSync(key(s)) && list.findIndex((o) => key(o) === key(s)) === n)
  if (missing.length) {
    const client = await connect()
    if (client.status().engine?.stage !== 'compiler') throw Error('Boot the compiler first: bun vita/cg.ts boot')
    const start = Date.now()
    let failed = 0
    // The guest has 30 seconds to answer, and eight programs take about three.
    for (let first = 0; first < missing.length; first += 8) {
      const part = missing.slice(first, first + 8)
      const reply = await client.command('stage', { name: 'edrt-cg.bin', into: 'card', payload: pack(part) })
      const path = join(client.directory, reply.requestId + '.rgba')
      const bytes = readFileSync(path)
      let at = 0
      for (const s of part) {
        const [size, text] = [bytes.readUInt32LE(at), bytes.readUInt32LE(at + 4)]
        const program = bytes.subarray(at + 8, at + 8 + size)
        const messages = bytes.toString('utf8', at + 8 + size, at + 8 + size + text)
        at += 8 + size + text
        if (size) writeFileSync(key(s), json({ gxp: program.toString('base64'), messages }))
        else console.error(s.name + ' (' + s.stage + ')\n' + messages)
      }
      if (at !== bytes.length) throw Error('Programs of an unexpected length')
      rmSync(path)
      failed += reply.failed
    }
    console.error(missing.length + ' programs in ' + ((Date.now() - start) / 1000).toFixed(1) + ' s, ' + failed + ' failed')
    if (failed) throw Error('Some programs do not compile')
  }
  return list.map((s) => ({ ...s, ...JSON.parse(readFileSync(key(s), 'utf8')) }))
}

if (import.meta.main) {
  const [first, second] = Bun.argv.slice(2)
  if (first === 'boot') await boot()
  else if (first && second) writeFileSync(second, json(await compile(JSON.parse(readFileSync(first, 'utf8')))))
  else throw Error('Usage: bun vita/cg.ts boot | bun vita/cg.ts programs.json out.json')
}
