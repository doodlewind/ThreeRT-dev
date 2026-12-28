// Upload only into the card's edrt-* namespace, then hand the verified guest
// to the development container. No app0 writes, title replacement or plugin changes.
import { readFileSync, mkdirSync, appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assets, json, sha256 } from './assets.ts'
import { devkit, pocket, out, root, share, title } from './paths.ts'

const { guardDeviceCommand } = await import(join(pocket, 'tools/device-lease.ts'))
const { VitaUsbClient } = await import(join(devkit, 'vita/tools/vita-dev-client.ts'))
const client = new VitaUsbClient(share, title, 90000)
const subset = Bun.argv[2] === '--assets' ? Bun.argv.slice(3) : []
if (
  (!subset.length && Bun.argv.length > 3) ||
  (Bun.argv[2] && !subset.length && Bun.argv[2] !== '--code-only') ||
  subset.some((name) => !/^edrt-[a-z0-9-]+\.bin$/.test(name))
)
  throw Error('Usage: bun vita/deploy.ts [--code-only|--assets edrt-*.bin ...]')
const codeOnly = Bun.argv[2] === '--code-only'
const info = JSON.parse(readFileSync(join(out, 'edinburgh.runtime.json'), 'utf8'))
if (info.titleId !== title || !/^[a-f0-9]{32}$/.test(info.nativeBuild) || info.self !== 'edinburgh.self')
  throw Error('Unexpected guest metadata')
const payload = readFileSync(join(out, info.self))
if (sha256(payload) !== info.selfSha256) throw Error('Build checksum mismatch')
const inventory = codeOnly ? [] : assets()
if (new Set(subset).size !== subset.length || subset.some((name) => !inventory.includes(name)))
  throw Error('Expected unique asset names in the checked inventory')
const files = subset.length ? subset : inventory
const dir = join(root, '.pocket-build/validation/edinburgh', info.nativeBuild)
mkdirSync(dir, { recursive: true })
await guardDeviceCommand('vita:usb')
const start = client.status()
if (start.nativeBuild === info.nativeBuild) throw Error('Build already running. Rebuild to distinguish the next boot.')
writeFileSync(join(dir, 'build.json'), json(info))
if (files.length) {
  writeFileSync(join(dir, 'assets.json'), readFileSync(join(out, 'assets.json')))
  for (const name of files) {
    console.log('Staging ' + name)
    const reply = await client.command('stage', {
      name,
      into: 'card',
      payload: readFileSync(join(out, name)),
    })
    if (reply.path !== 'ux0:/data/pocket-runtime/' + name) throw Error('Unexpected stage receipt ' + json(reply))
    appendFileSync(join(dir, 'stage.jsonl'), JSON.stringify(reply) + '\n')
  }
}
console.log('Booting ' + info.nativeBuild)
const receipt = await client.command('native', { payload, build: info.nativeBuild })
writeFileSync(join(dir, 'native.json'), json(receipt))
if (
  receipt.nativeBuild !== info.nativeBuild ||
  receipt.app !== 'EdinburghRT' ||
  receipt.engine?.stage !== 'walking' ||
  receipt.error
)
  throw Error(json(receipt))
console.log('Running', receipt.nativeBuild, receipt.engine.resolution, receipt.engine.totalTriangles, 'triangles')
