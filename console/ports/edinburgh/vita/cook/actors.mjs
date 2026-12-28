// Sample the *original* rig, gait blending and foot supports on the host.
// Keep UV topology and vertex IDs stable for all frames of a given actor.
import { scratch, words, buffer, floats, out, nativeFetch } from './survey.mjs'
import { locomotion, loadActor } from '../../walk/humanoid.ts'
import { walkingRig } from '../../walk/citizen.ts'
import { MeshoptSimplifier as opt } from 'three/addons/libs/meshopt_simplifier.module.js'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { hash } from '../../art/character/glb.mjs'
import inputs from '../../notices/character/inputs.json' with { type: 'json' }
import { join } from 'node:path'
import * as T from 'three/webgpu'

// The compressed scene's pedestrian meshes have already been reduced at
// UV seams. Start from the checksum-pinned, pre-reduction rigs instead.
// Texture bytes, skin binding and motion clips are identical to the scene.
async function citizen(name) {
  const item = inputs.find((v) => v.path === 'walkers/' + name + '.glb')
  if (!item) throw Error('Missing source ' + name)
  const parent = process.env.EDINBURGH_VITA_SOURCES || join(out, 'sources')
  const path = join(parent, item.path)
  const cached = existsSync(path)
  if (!cached && process.env.EDINBURGH_VITA_SOURCES) throw Error('Missing local source ' + path)
  let bytes
  if (cached) {
    bytes = readFileSync(path)
  } else {
    const response = await nativeFetch(item.source)
    if (!response.ok) throw Error(item.source + ' HTTP ' + response.status)
    bytes = new Uint8Array(await response.arrayBuffer())
  }
  if (hash(bytes) !== item.sha256) throw Error('Unexpected source ' + name)
  if (!cached) {
    mkdirSync(join(parent, 'walkers'), { recursive: true })
    writeFileSync(path, bytes, { flag: 'wx' })
  }
  const doc = await new GLTFLoader().parseAsync(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
    '',
  )
  if (doc.scene.getObjectByProperty('isSkinnedMesh', true).geometry.index.count !== 900000)
    throw Error('Expected original rig for ' + name)
  return doc
}

await opt.ready
const names = ['space-marine', 'business-woman', 'teacher', 'man-in-t-shirt', 'fisherman']
for (const [id, name] of names.entries()) {
  const hero = id === 0
  const { scene, animations } = hero ? await loadActor(name + '.bin') : await citizen(name)
  const rig = (hero ? locomotion : walkingRig)(scene, animations, () => 0)
  const mesh = scene.getObjectByProperty('isSkinnedMesh', true)
  const g = mesh.geometry
  const { position: p, normal: n, uv, skinIndex, skinWeight } = g.attributes
  const xyz = new Float32Array(p.count * 3)
  const attr = new Float32Array(p.count * 5)
  for (let i = 0; i < p.count; i++) {
    const a = i * 5
    xyz[3 * i] = p.getX(i)
    xyz[3 * i + 1] = p.getY(i)
    xyz[3 * i + 2] = p.getZ(i)
    attr[a] = n.getX(i)
    attr[a + 1] = n.getY(i)
    attr[a + 2] = n.getZ(i)
    attr[a + 3] = uv.getX(i)
    attr[a + 4] = uv.getY(i)
  }
  // Dropping a seam in a textured mesh can turn a cheek into a long
  // triangle sampling the hair, eyes or coat. Keep separate wedge vertices.
  const [indices, err] = opt.simplifyWithAttributes(
    g.index.array,
    xyz,
    3,
    attr,
    5,
    [0.024, 0.024, 0.024, 0.18, 0.18],
    null,
    3 * (hero ? 15600 : 14300),
    0.015,
    ['RegularizeLight'],
  )
  const remap = new Map(),
    ids = []
  const ib = Uint16Array.from(indices, (i) => {
    if (!remap.has(i)) {
      remap.set(i, ids.length)
      ids.push(i)
    }
    return remap.get(i)
  })
  if (ids.length > 65535) throw Error('Too many pose vertices')
  if (!hero) {
    // Repack the original UV charts with independent texel gutters. The
    // Python stage has the original maps and the reduced vertex ordering.
    writeFileSync(
      join(scratch, name + '.charts'),
      Buffer.concat([
        words(p.count, g.index.count, ids.length),
        buffer(xyz),
        buffer(attr),
        buffer(Uint32Array.from(g.index.array)),
        buffer(Uint32Array.from(ids)),
      ]),
    )
  }
  const coords = new Int16Array(4 * ids.length)
  // Distant figures shade with an interpolated colour instead of taking
  // a texture lookup across UV islands that are smaller than one pixel.
  // The last four bytes of the static stream hold RGB and head weight.
  const colors = new Uint8Array(coords.buffer)
  const pixels = readFileSync(join(scratch, name + '.rgba'))
  const attributes = new Float32Array(p.count * 6)
  const dim = Math.sqrt(pixels.length / 4)
  if (dim !== 1024) throw Error('Expected 1024px actor maps')
  function sample(x, y, c) {
    const read = (i, j) => pixels[4 * (Math.min(1023, Math.max(0, j)) * dim + Math.min(1023, Math.max(0, i))) + c]
    const i = Math.floor(x),
      j = Math.floor(y)
    const tx = x - i,
      ty = y - j
    const a = read(i, j) * (1 - tx) + read(i + 1, j) * tx
    const b = read(i, j + 1) * (1 - tx) + read(i + 1, j + 1) * tx
    return Math.round(a + (b - a) * ty)
  }
  ids.forEach((i, k) => {
    coords[4 * k] = Math.round(uv.getX(i) * 8192)
    coords[4 * k + 1] = Math.round(uv.getY(i) * 8192)
    let head = 0
    for (let c = 0; c < 4; c++) {
      const bone = mesh.skeleton.bones[skinIndex.getComponent(i, c)]
      if (bone && /head/i.test(bone.name)) head += skinWeight.getComponent(i, c)
    }
    for (let c = 0; c < 3; c++) {
      const value = sample(uv.getX(i) * dim - 0.5, uv.getY(i) * dim - 0.5, c)
      colors[k * 8 + 4 + c] = value
      attributes[6 * i + c] = attr[i * 5 + c]
      attributes[6 * i + 3 + c] = value / 255
    }
    colors[k * 8 + 7] = Math.min(255, Math.round(head * 255))
  })
  // Pose streams are directly addressable by GXM. A 12-byte stride keeps
  // both the interleaved vertex attributes and each key 32-bit aligned.
  const keys = hero ? [16, 24, 24] : [0, 14, 14]
  // The mirror and the solar silhouette reuse the same animation streams.
  // Only their index buffers change, so their feet stay locked to the pose.
  const lod = (limit, tex, soft = false) => {
    const [faces] = soft
      ? opt.simplifyWithAttributes(
          indices,
          xyz,
          3,
          attributes,
          6,
          [0.014, 0.014, 0.014, tex, tex, tex],
          null,
          limit * 3,
          1,
          ['Permissive', 'RegularizeLight'],
        )
      : opt.simplifyWithAttributes(indices, xyz, 3, attr, 5, [0.016, 0.016, 0.016, tex, tex], null, limit * 3, 1, [
          'RegularizeLight',
        ])
    return Uint16Array.from(faces, (i) => {
      if (!remap.has(i)) throw Error('Simplification introduced a new vertex')
      return remap.get(i)
    })
  }
  const medium = lod(hero ? 7200 : 5800, 0.142)
  // Once a head is under 16 pixels across, distant.py fits the material
  // directly to the vertices. Keep samples along eyes, glasses and hair
  // by weighting local pigment contrast more heavily on the head.
  function distantCrowd() {
    const shape = new Float32Array(ids.length * 3)
    const detail = new Float32Array(ids.length * 12)
    ids.forEach((i, k) => {
      const head = colors[k * 8 + 7] / 255
      for (let c = 0; c < 3; c++) {
        const normal = attr[5 * i + c]
        const pigment = attributes[6 * i + 3 + c]
        shape[k * 3 + c] = xyz[3 * i + c]
        detail[k * 12 + c] = normal
        detail[k * 12 + c + 3] = pigment
        detail[k * 12 + c + 6] = normal * head
        detail[k * 12 + c + 9] = (pigment - 0.45) * head
      }
    })
    const weights = [0.017, 0.042, 0.04, 0.92].flatMap((w) => [w, w, w])
    const [coarse] = opt.simplifyWithAttributes(ib, shape, 3, detail, 12, weights, null, 2200 * 3, 1, [
      'Permissive',
      'RegularizeLight',
    ])
    return Uint16Array.from(coarse)
  }
  const street = hero ? lod(4550, 0.033, true) : distantCrowd()
  const mirror = lod(hero ? 4200 : 910, 0.021, true)
  const cast = lod(hero ? 1170 : 395, 0, true)
  function verifyChart(faces) {
    for (let i = 0; i < faces.length; i++) {
      const a = ids[faces[i]],
        b = ids[faces[i + (i % 3 === 2 ? -2 : 1)]]
      const edge = Math.hypot(p.getX(a) - p.getX(b), p.getY(a) - p.getY(b), p.getZ(a) - p.getZ(b))
      const du = Math.hypot(uv.getX(a) - uv.getX(b), uv.getY(a) - uv.getY(b))
      if (du > 0.06 && du > 3 * (edge + 0.001)) throw Error(name + ' UV discontinuity ' + du + ' / ' + edge)
    }
  }
  if (!hero) for (const level of [ib, medium]) verifyChart(level)
  console.log(name, 'visual LODs', [ib, medium, street, mirror].map((arr) => arr.length / 3).join(' '))
  const pieces = [
    words(ids.length, ib.length, ...keys, medium.length, street.length, mirror.length, cast.length),
    buffer(ib),
    buffer(medium),
    buffer(street),
    buffer(mirror),
    buffer(cast),
    buffer(coords),
  ]
  const feet = ['LeftFoot', 'RightFoot'].map((side) => rig.root.getObjectByName(side))
  if (feet.some((bone) => !bone)) throw Error(name + ' missing ankles')
  console.log('mirror', mirror.length / 3, 'cast', cast.length / 3)
  let low = 100,
    high = -100
  const v = new T.Vector3(),
    normal = new T.Vector3()
  const a = new T.Vector3(),
    b = new T.Vector3()
  // Keep the unrounded pedestrian tracks on the cook host so the grid
  // choice at thin facial features can be checked against the source.
  const exact = []
  for (const [kind, count] of keys.entries()) {
    for (let frame = 0; frame < count; frame++) {
      const cycle = frame / count
      const state = {
        x: 0,
        y: 0,
        yaw: 0,
        seconds: kind === 0 ? 1.35 - 1.35 * Math.cos(2 * Math.PI * cycle) : 0,
        speed: hero ? [0, 1.33, 2.63][kind] : 1.22,
        cycle,
        continuous: false,
      }
      if (!hero && kind === 2) state.parasol = 1
      rig.pose(state)
      rig.root.updateMatrixWorld(true)
      const bones = mesh.skeleton.bones.map((joint, i) =>
        new T.Matrix4().multiplyMatrices(joint.matrixWorld, mesh.skeleton.boneInverses[i]).multiply(mesh.bindMatrix),
      )
      const rotation = bones.map((m) => new T.Matrix3().setFromMatrix4(m))
      const stream = new Int16Array(6 * ids.length)
      const reference = hero ? null : new Float64Array(3 * ids.length)
      for (let k = 0; k < ids.length; k++) {
        const i = ids[k]
        v.set(0, 0, 0)
        normal.set(0, 0, 0)
        for (let c = 0; c < 4; c++) {
          const w = skinWeight.getComponent(i, c)
          if (!w) continue
          const j = skinIndex.getComponent(i, c)
          v.addScaledVector(a.fromBufferAttribute(p, i).applyMatrix4(bones[j]), w)
          normal.addScaledVector(b.fromBufferAttribute(n, i).applyMatrix3(rotation[j]), w)
        }
        normal.normalize()
        low = Math.min(v.z, low)
        high = Math.max(v.z, high)
        const q = k * 6
        if (reference) {
          reference[k * 3] = v.x * 8192
          reference[k * 3 + 1] = v.y * 8192
          reference[k * 3 + 2] = v.z * 8192
        }
        stream[q] = Math.round(v.x * 8192)
        stream[q + 1] = Math.round(v.y * 8192)
        stream[q + 2] = Math.round(v.z * 8192)
        stream[q + 3] = Math.round(normal.x * 32767)
        stream[q + 4] = Math.round(normal.y * 32767)
        stream[q + 5] = Math.round(normal.z * 32767)
      }
      if (reference) exact.push(buffer(reference))
      pieces.push(buffer(stream))
      const h = rig.hand?.getWorldPosition(new T.Vector3())
      pieces.push(h ? floats(h.x, h.y, h.z) : floats(0, 0, 0))
      for (const foot of feet) {
        const p = foot.getWorldPosition(new T.Vector3())
        pieces.push(floats(p.x + 0.052, p.y, p.z))
      }
    }
  }
  if (!(low > -0.18 && low < 0.05 && high > 1.4 && high < 2.25)) throw Error(name + ' clip bounds ' + low + ' ' + high)
  if (!hero) writeFileSync(join(scratch, name + '.positions'), Buffer.concat(exact))
  const geom = Buffer.concat(pieces)
  writeFileSync(join(scratch, name + '.mesh'), geom)
  console.log(
    name,
    'triangles',
    g.index.count / 3,
    '→',
    ib.length / 3,
    'verts',
    ids.length,
    'bytes',
    geom.length,
    'err',
    err.toFixed(5),
    'z',
    low.toFixed(3),
    high.toFixed(3),
  )
}
writeFileSync(join(scratch, 'actors.json'), JSON.stringify(names))
