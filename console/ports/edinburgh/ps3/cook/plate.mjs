// The street plate walk/plaque.ts recasts at start, as changes to the triangles
// of street.bin: which ones move, which go, and the letters that take their place.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as T from 'three/webgpu'
import { scratch } from '../../vita/cook/survey.mjs'
import { refitPlate } from '../../walk/plaque.ts'

const { groups } = JSON.parse(readFileSync(join(scratch, 'street.json'), 'utf8'))
const file = readFileSync(join(scratch, 'street.bin'))
const city = new T.Group()
const plain = []
let at = 0,
  first = 0
for (const { n, tag } of groups) {
  if (tag === 'plain') {
    const before = new Float32Array(file.buffer.slice(file.byteOffset + at, file.byteOffset + at + n * 12))
    const geometry = new T.BufferGeometry().setAttribute('position', new T.BufferAttribute(before.slice(), 3))
    city.add(new T.Mesh(geometry, new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.4 })))
    plain.push({ first, before, geometry })
  }
  at += n * 44
  first += n / 3
}
refitPlate(city)
const moved = [],
  places = [],
  gone = []
for (const { first, before, geometry } of plain) {
  const after = geometry.attributes.position.array
  const kept = geometry.index && new Set(geometry.index.array)
  for (let i = 0; i < before.length; i += 9) {
    if (kept && !kept.has(i / 3)) gone.push(first + i / 9)
    else if (before.subarray(i, i + 9).some((v, k) => v !== after[i + k])) {
      moved.push(first + i / 9)
      places.push(...after.subarray(i, i + 9))
    }
  }
}
const cast = city.children.at(-1)
const g = cast.geometry.index ? cast.geometry.toNonIndexed() : cast.geometry
const list = (name) => Array.from(g.attributes[name].array)
writeFileSync(
  join(scratch, 'plate.json'),
  JSON.stringify({ moved, places, gone, letters: { pos: list('position'), normal: list('normal'), color: cast.material.color.toArray() } }),
)
console.log('plate', moved.length, 'moved', gone.length, 'gone', g.attributes.position.count / 3, 'cast')
