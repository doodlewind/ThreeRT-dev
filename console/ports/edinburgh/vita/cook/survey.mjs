// Use the shipped district including the stair passage, furniture and
// reopened pedestrian footprints. Sample its static mask at survey spacing.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import * as T from 'three/webgpu'
import { survey } from '../../walk/district.ts'
import { actors } from '../../walk/walkers.ts'
import { fixtures } from '../../walk/arcade.ts'
import { lamps } from '../../walk/forecourt.ts'
import { sconces } from '../../walk/close.ts'
import { cast } from '../../walk/footpath.ts'

export const root = resolve(import.meta.dirname, '../..')
export const out = process.env.EDINBURGH_VITA_OUT || join(root, 'out/vita')
export const scratch = join(out, 'cook')
mkdirSync(scratch, { recursive: true })
export const data = (name) => readFileSync(join(root, 'walk/scene', name))
export const buffer = (typed) => Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength)
export const words = (...values) => buffer(new Uint32Array(values))
export const floats = (...values) => buffer(new Float32Array(values))
export const array = (name) => {
  const a = data(name)
  return a.buffer.slice(a.byteOffset, a.byteOffset + a.byteLength)
}
globalThis.self = globalThis
// GLTFLoader sees local scene data. The asset importer separately fetches
// the checksum-pinned original rigs when its source cache is empty.
export const nativeFetch = globalThis.fetch
globalThis.fetch = async (url, ...options) => {
  if (String(url).startsWith('blob:nodedata:')) return nativeFetch(url, ...options)
  if (!/^\/scene\/[a-z0-9.-]+$/.test(url)) throw Error('Nonlocal input ' + url)
  return new Response(data(url.slice(7)))
}
// glTF animations and geometry use GLTFLoader unchanged. Decode its actual
// embedded image bytes into Vita mip chains separately in Python.
globalThis.createImageBitmap = async () => ({ width: 1, height: 1, close() {} })
T.TextureLoader.prototype.loadAsync = async function (file) {
  const texture = new T.Texture()
  texture.name = file
  return texture
}
const config = (name) => JSON.parse(data(name + '.json'))
const block = config('ground')
const heights = new Uint16Array(array('paving-height.bin'))
export const district = survey(block, new Float32Array(array('ground.bin')), config('paving-height'), heights, actors)
if (process.argv[1] === import.meta.filename) {
  const { width, height, ox, oy, scale } = block
  const mask = Buffer.alloc(Math.ceil((width * height) / 8))
  for (let j = 0; j < height; j++)
    for (let i = 0; i < width; i++) {
      if (district.clear(ox + i / scale, oy + j / scale)) {
        const bit = j * width + i
        mask[bit >> 3] |= 1 << (bit & 7)
      }
    }
  writeFileSync(
    join(out, 'edrt-district.bin'),
    Buffer.concat([Buffer.from('EWK1'), words(width, height), floats(ox, oy, scale), mask]),
  )
  writeFileSync(join(scratch, 'world.json'), JSON.stringify({ fixtures, lamps, sconces, cast }, null, 2))
  console.log('District mask', width, height, mask.length, 'bytes')
}
