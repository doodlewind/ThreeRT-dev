// Never glob the build directory. Interrupted cooks and older mesh splits
// must not leak extra files into app0 or into the development container.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { root, out } from './paths.ts'

export const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
export const json = (data: unknown) => JSON.stringify(data, null, 2) + '\n'

export function assets() {
  const inventory = JSON.parse(readFileSync(join(out, 'assets.json'), 'utf8'))
  if (
    inventory.version !== 2 ||
    inventory.walk !== sha256(readFileSync(join(root, 'walk/geometry/manifest.json'))) ||
    inventory.scene !== sha256(readFileSync(join(root, 'geometry/manifest.json')))
  )
    throw Error('Scene changed. Re-run the Vita cook.')
  const files = [
    'edrt-materials.bin',
    'edrt-paths.bin',
    'edrt-actors.bin',
    'edrt-district.bin',
    'edrt-light.bin',
    'edrt-cars.bin',
    ...[1, 2, 3, 4].map((i) => 'edrt-rig' + i + '.bin'),
  ]
  const maps = readFileSync(join(out, 'edrt-maps0.bin'))
  if (maps.toString('ascii', 0, 4) !== 'EMP2' || maps.readUInt32LE(4) > 8) throw Error('Bad header in edrt-maps0.bin')
  for (let i = 0; i < maps.readUInt32LE(4); i++) files.push('edrt-maps' + i + '.bin')
  // The street, from still/street.py.
  const still = readFileSync(join(out, 'edrt-still.bin'))
  let at = 12
  // A material: its name, then the bytes of its vertices.
  for (let n = still.readUInt32LE(8); n > 0; n--) at += 8 + ((still.readUInt32LE(at) + 3) & ~3)
  // All of it is in memory here, not portions of it.
  const [portions, parts] = [still.readUInt32LE(at), still.readUInt32LE(at + 4)]
  if (still.toString('ascii', 0, 4) !== 'STL4' || portions || parts < 1 || parts > 16) throw Error('Bad header in edrt-still.bin')
  files.push('edrt-still.bin')
  for (let i = 0; i < parts; i++) files.push('edrt-still' + i + '.bin')
  for (let i = 0; existsSync(join(out, 'edrt-still-lists' + i + '.bin')); i++) files.push('edrt-still-lists' + i + '.bin')
  if (Object.keys(inventory.files).length !== files.length) throw Error('Unexpected inventory size')
  for (const name of files) {
    const { bytes, sha256: digest } = inventory.files[name]
    const blob = readFileSync(join(out, name))
    if (blob.byteLength !== bytes || sha256(blob) !== digest) throw Error('Asset mismatch in ' + name)
  }
  return files
}
