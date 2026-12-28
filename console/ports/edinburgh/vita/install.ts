// bun vita/install.ts [--copied]
// Install the finished package on a Vita that runs the USB build: copy it to the card,
// unpack it there and let the system add the bubble. VitaShell can install the same
// file by hand: ux0:/data/pocket-runtime/EdinburghRT.vpk
// --copied skips the copy when the current package is on the card already.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { device } from './device.ts'
import { sha256 } from './assets.ts'
import { out, standaloneTitle } from './paths.ts'

const name = 'EdinburghRT.vpk'
const file = readFileSync(join(out, name))
if (!readFileSync(join(out, name + '.sha256'), 'utf8').startsWith(sha256(file))) throw Error('Package checksum mismatch')

/** The empty package header VitaShell signs for every homebrew application. */
async function template() {
  const cached = join(out, 'head.bin'), sum = 'cbb88299319048e19115a1fc9c76b04e33745291749de0e08963b9b425623f45'
  if (!existsSync(cached)) {
    const reply = await fetch('https://raw.githubusercontent.com/TheOfficialFloW/VitaShell/dade3169e19a85b08975c5f5aa1fedaf8e07fb85/resources/head.bin')
    if (!reply.ok) throw Error('Could not fetch the package header: ' + reply.status)
    writeFileSync(cached, new Uint8Array(await reply.arrayBuffer()))
  }
  const bytes = readFileSync(cached)
  if (sha256(bytes) !== sum) throw Error('Unexpected package header')
  return bytes
}
export function header(base: Buffer, title: string) {
  const head = Buffer.from(base)
  const sha1 = (b: Uint8Array) => createHash('sha1').update(b).digest()
  const sign = (from: number, bytes: number, to: number) => {
    const a = sha1(head.subarray(from, from + bytes)), b = Buffer.alloc(64)
    a.copy(b, 0, 4, 12)
    a.copy(b, 8, 4, 12)
    a.copy(b, 16, 12, 17)
    a.copy(b, 21, 1, 4)
    b.copy(b, 24, 16, 24)
    sha1(b).copy(head, to, 0, 16)
  }
  head.fill(0, 0x30, 0x60)
  head.write(`EP9000-${title}_00-0000000000000000`, 0x30, 'latin1')
  const u32 = (at: number) => head.readUInt32BE(at)
  sign(0, u32(0xd0), u32(0xd0))
  sign(u32(8), u32(0x10) - 64, u32(0xd4))
  sign(0, u32(0xe8), u32(0xe8))
  return head
}

const head = header(await template(), standaloneTitle)
const { client } = await device()
const send = (name: string, payload: Uint8Array) => client.command('stage', { name, into: 'card', payload })
const ask = (name: string, body: unknown) => send(name, Buffer.from(JSON.stringify(body)))
if (!process.argv.includes('--copied')) {
  // The console checks every part in memory, next to a running game.
  const size = 2 * 2 ** 20
  for (let at = 0; at < file.length; at += size) {
    const end = Math.min(file.length, at + size)
    await send('edrt-part.bin', file.subarray(at, end))
    const reply = await ask('edrt-join.json', { name, at, bytes: file.length })
    if (reply.bytes !== end) throw Error('Unexpected receipt ' + JSON.stringify(reply))
    if (end % (size * 8) === 0 || end === file.length) console.log(`${Math.floor((end / file.length) * 100)} %`)
  }
  console.log(`${name}, ${(file.length / 1e6).toFixed(1)} MB, is on the card in ux0:/data/pocket-runtime`)
}
await send('edrt-head.bin', head)
for (let step = 0, entries = 1; step <= entries; step++) {
  const reply = await ask('edrt-install.json', { name, step })
  entries = reply.entries
  if (reply.installed) console.log(`Installed ${standaloneTitle} from ${entries} files`)
  else if (step % 10 === 0) console.log(`unpacked ${step + 1} of ${entries}: ${reply.name}, ${reply.bytes} bytes`)
}
