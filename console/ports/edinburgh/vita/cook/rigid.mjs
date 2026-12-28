// Bake the two Model Y cars with their seated drivers, and the two matching
// canopy surfaces. Wheels and cloth stay animated at runtime.
import { out, buffer, words } from './survey.mjs'
import * as T from 'three/webgpu'
import { MeshoptSimplifier } from 'three/addons/libs/meshopt_simplifier.module.js'
import { loadCars } from '../../walk/vehicle.ts'
import { umbrella } from '../../walk/umbrella.ts'
import { gather, visible, reduceCar } from './car.mjs'
import { wheelRadius } from '../../walk/vehicle-spec.ts'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

await MeshoptSimplifier.ready
const parts = [Buffer.from('ERG3')]
const byte = (x) => Math.max(0, Math.min(255, Math.round(x * 255)))

// The second surface byte. Up to 0.25 it is four times the metalness. The
// lamp codes match rigid_v.cg, and 1 lets the renderer tint the cloth.
const lamp = { running: 0.4, recess: 0.6, tail: 0.6, stop: 0.6, projector: 0.8 }
const people = [
  [0.182, 0.218, 0.244],
  [0.33, 0.27, 0.24],
]

function pack(levels, name) {
  const verts = [], known = new Map()
  const lists = levels.map((corners) =>
    Uint16Array.from(corners, (corner) => {
      const v = Buffer.alloc(24)
      corner.vectors.forEach((value, k) => {
        if (!Number.isFinite(value) || Math.abs(value) > 3.99) throw Error('Invalid vertex in ' + name)
        v.writeInt16LE(Math.round((k > 2 && k < 6 ? 32766 : 8192) * value), k * 2)
      })
      corner.surface.forEach((value, k) => (v[18 + k] = byte(value)))
      const key = v.toString('base64')
      if (!known.has(key)) known.set(key, verts.push(v) - 1)
      return known.get(key)
    }),
  )
  if (verts.length >= 65536 || lists.some((l) => l.length % 3 || !l.length || l.length > 65535))
    throw Error('Rigid geometry size ' + verts.length)
  console.log(name, verts.length, 'vertices,', lists.map((l) => l.length / 3).join(' / '), 'triangles')
  parts.push(words(verts.length, ...lists.map((l) => l.length)), Buffer.concat(verts), ...lists.map(buffer))
}

function car(root, name, person) {
  const list = gather(root)
  const seen = visible(list)
  for (const glass of [false, true]) {
    const chosen = reduceCar(list, seen, glass)
    const corners = [0, 1, 2].map((level) =>
      list.flatMap((m, k) => {
        if (m.glass !== glass) return []
        const { material } = m
        const base = material.color.clone().convertLinearToSRGB()
        // Clearcoat sits over the flakes and sets the sharpness of the sky.
        const coat = material.clearcoat ?? 0
        const gloss = m.driver ? 0.12 : Math.max(coat * 0.96, 1 - material.roughness)
        const metal = m.driver ? 0 : Math.min(1, material.metalness) * 0.25
        return Array.from(chosen[k][level], (i) => {
          const at = (a) => Array.from(a.subarray(3 * i, 3 * i + 3))
          const p = at(m.points)
          let color = base.toArray(), kind = lamp[m.name] ?? metal
          if (m.driver) color = [people[person], [0.55, 0.4, 0.32], [0.11, 0.09, 0.08]][m.skin[i]]
          // The lens mask of walk/vehicle.ts, brightest in the middle.
          if (m.name === 'projector' && m.uv) {
            const r = Math.min(1, Math.hypot(m.uv.getX(i) - 0.5, m.uv.getY(i) - 0.5) * 2)
            kind -= 0.03 * r * r
          }
          if (m.name === 'badge') color = [0.36, 0.36, 0.38]
          const shade = Math.sqrt(Math.max(0, m.shade[i]))
          const delta = m.hub ? p.map((v, j) => v - m.hub.getComponent(j)) : [0, 0, 0]
          return {
            vectors: [...p, ...at(m.normals), ...delta],
            surface: [gloss, kind, ...color.map((c) => c * (glass ? 1 : shade)), glass ? material.opacity : shade],
          }
        })
      }),
    )
    pack(corners, name + (glass ? ' glass' : ''))
  }
}

const [red, white] = await loadCars()
for (const { hub } of gather(red.root))
  if (hub && Math.abs(hub.z - wheelRadius) > 0.002) throw Error('Wheel radius ' + hub.z)
car(red.root, 'Ultra Red', 0)
car(white.root, 'Pearl White', 1)

const root = new T.Group(), anchor = new T.Bone()
root.add(anchor)
umbrella(root, anchor, 0xffffff)(0)
root.updateMatrixWorld(true)
const near = [], far = []
root.traverse((mesh) => {
  if (!mesh.isMesh) return
  const { attributes: a, index, morphAttributes } = mesh.geometry
  const open = morphAttributes.position?.[0]
  const color = mesh.material.color.clone().convertLinearToSRGB()
  const p = new T.Vector3(), normal = new T.Vector3(), delta = new T.Vector3()
  const count = a.position.count
  const points = new Float32Array(count * 3), normals = new Float32Array(count * 3)
  const corners = Array.from({ length: count }, (_, i) => {
    mesh.getVertexPosition(i, p).toArray(points, 3 * i)
    normal.fromBufferAttribute(a.normal, i).normalize().toArray(normals, 3 * i)
    if (open) delta.fromBufferAttribute(open, i).sub(p)
    else delta.set(0, 0, 0)
    const c = mesh.material.vertexColors && a.color ? Math.sqrt(a.color.getX(i)) : 1
    return {
      vectors: [...p, ...normal, ...delta],
      surface: [Math.max(0, 1 - mesh.material.roughness), open ? 1 : 0, ...color.toArray().map((v) => v * c), 1],
    }
  })
  const faces = Uint32Array.from(index?.array ?? corners.keys())
  let distant = faces
  if (faces.length > 96) {
    const target = Math.max(54, Math.floor((faces.length / 3) * 0.215))
    const [found] = MeshoptSimplifier.simplifyWithAttributes(
      faces, points, 3, normals, 3, [0.004, 0.004, 0.004], null, target * 3, 0.048, ['Permissive', 'RegularizeLight'],
    )
    if (found.length) distant = found
  }
  near.push(...Array.from(faces, (i) => corners[i]))
  far.push(...Array.from(distant, (i) => corners[i]))
})
pack([near, near, far], 'Canopy')
writeFileSync(join(out, 'edrt-rigid.bin'), Buffer.concat(parts))
