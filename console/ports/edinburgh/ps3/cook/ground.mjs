// What walk/district.ts knows, as the PS3 reads it: a bit for every walkable
// sample, the height of the ground there and the lamps of the survey.
//     node ps3/cook/ground.mjs OUT
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { district, out, scratch } from '../../vita/cook/survey.mjs'

const target = resolve(process.argv[2])
mkdirSync(target, { recursive: true })
const [width, height, ox, oy, scale] = [1984, 1120, -64, 295, 16]
const raw = readFileSync(join(out, 'edrt-district.bin'))
if (raw.readUInt32LE(4) !== width || raw.readUInt32LE(8) !== height || raw.readFloatLE(20) !== scale) throw Error('The walk mask changed')
writeFileSync(join(target, 'district.bin'), raw.subarray(24))
const heights = Buffer.alloc(width * height * 2)
for (let j = 0; j < height; j++)
  for (let i = 0; i < width; i++) {
    const z = district.elevation(ox + i / scale, oy + j / scale)
    heights.writeUInt16BE(z > 70 ? Math.min(65535, Math.round((z - 70) * 1000)) : 0, (j * width + i) * 2)
  }
writeFileSync(join(target, 'heights.bin'), heights)
const { lights } = JSON.parse(readFileSync(join(scratch, 'street.json'), 'utf8'))
const lamps = Buffer.alloc(lights.length * 24)
lights.forEach(({ at, range, cd, bank }, i) => [...at, range, cd, bank].forEach((v, k) => lamps.writeFloatBE(v, i * 24 + k * 4)))
writeFileSync(join(target, 'lamps.bin'), lamps)
console.log('ground', width, height, 'lamps', lights.length)
