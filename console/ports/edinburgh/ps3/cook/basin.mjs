// Where the paving holds water and where rain reaches it: the maps
// walk/pavement.ts builds at start, written out for the PS3 cook.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as T from 'three/webgpu'
import { array, buffer, data, scratch } from '../../vita/cook/survey.mjs'
import { shelterGrid } from '../../walk/assets.ts'
import { courtSamples } from '../../walk/close-grade.ts'
import { retention } from '../../walk/pavement.ts'
import { rainfall } from '../../walk/rainfall.ts'

const grid = JSON.parse(data('paving-height.json'))
const heights = new Uint16Array(array('paving-height.bin'))
courtSamples(grid, 0, (i, z) => {
  heights[i] = Math.round(1000 * (z - 70))
})
const roof = new Uint16Array(array('shelter.bin'))
courtSamples(shelterGrid, 0.5, (i, z) => {
  if (T.DataUtils.fromHalfFloat(roof[i]) < 86.85) roof[i] = T.DataUtils.toHalfFloat(z)
})
const { width, height, scale, ox, oy } = shelterGrid
const basin = new Uint8Array(width * height)
const ground = new Float32Array(width * height)
for (let y = 0; y < height; y++) {
  const row = Math.round((oy + y / scale - grid.oy) * grid.scale) * grid.width
  for (let x = 0; x < width; x++) {
    const i = row + Math.round((ox + x / scale - grid.ox) * grid.scale)
    ground[y * width + x] =
      70 + 0.00025 * (heights[i] + heights[i + 1] + heights[i + grid.width] + heights[i + grid.width + 1])
    basin[y * width + x] = Math.round(255 * retention(heights, grid.width, i, grid.scale))
  }
}
const exposure = rainfall(width, height, scale, roof, ground)
writeFileSync(join(scratch, 'basin.bin'), Buffer.concat([buffer(basin), buffer(exposure), buffer(ground), buffer(roof)]))
console.log('basin', width, height)
