// The skins behind the meshes vita/cook/actors.mjs samples: bones and weights
// of the source models, and every pose as matrices. The PS3 bends the vertices
// itself, so it needs one mesh where the Vita stores sixty.
//   node rigs.mjs OUT
import { out, nativeFetch } from '../../vita/cook/survey.mjs'
import { locomotion, loadActor } from '../../walk/humanoid.ts'
import { walkingRig } from '../../walk/citizen.ts'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { hash } from '../../art/character/glb.mjs'
import inputs from '../../notices/character/inputs.json' with { type: 'json' }
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as T from 'three/webgpu'

const to = resolve(process.argv[2])
mkdirSync(to, { recursive: true })
async function citizen(name) {
  const item = inputs.find((v) => v.path === 'walkers/' + name + '.glb')
  // actors.mjs has fetched and checked it before.
  const bytes = readFileSync(join(process.env.EDINBURGH_VITA_SOURCES || join(out, 'sources'), item.path))
  if (hash(bytes) !== item.sha256) throw Error('Unexpected source ' + name)
  return new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length), '')
}
for (const [id, name] of ['space-marine', 'business-woman', 'teacher', 'man-in-t-shirt', 'fisherman'].entries()) {
  const hero = id === 0
  const { scene, animations } = hero ? await loadActor(name + '.bin') : await citizen(name)
  const rig = (hero ? locomotion : walkingRig)(scene, animations, () => 0)
  const mesh = scene.getObjectByProperty('isSkinnedMesh', true)
  const { position: p, normal: n, skinIndex, skinWeight } = mesh.geometry.attributes
  const { bones, boneInverses } = mesh.skeleton
  const keys = hero ? [16, 24, 24] : [0, 14, 14]
  const frames = keys[0] + keys[1] + keys[2]
  const matrices = new Float32Array(frames * bones.length * 12), places = new Float32Array(frames * 9)
  const feet = ['LeftFoot', 'RightFoot'].map((side) => rig.root.getObjectByName(side))
  const point = new T.Vector3()
  let f = 0
  for (const [kind, count] of keys.entries())
    for (let frame = 0; frame < count; frame++, f++) {
      const cycle = frame / count
      const state = { x: 0, y: 0, yaw: 0, seconds: kind === 0 ? 1.35 - 1.35 * Math.cos(2 * Math.PI * cycle) : 0,
        speed: hero ? [0, 1.33, 2.63][kind] : 1.22, cycle, continuous: false }
      if (!hero && kind === 2) state.parasol = 1
      rig.pose(state)
      rig.root.updateMatrixWorld(true)
      bones.forEach((bone, b) => {
        const m = new T.Matrix4().multiplyMatrices(bone.matrixWorld, boneInverses[b]).multiply(mesh.bindMatrix).elements
        for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) matrices[(f * bones.length + b) * 12 + r * 4 + c] = m[c * 4 + r]
      })
      const hand = rig.hand?.getWorldPosition(point)
      places.set(hand ? hand.toArray() : [0, 0, 0], f * 9)
      feet.forEach((foot, k) => {
        foot.getWorldPosition(point)
        places.set([point.x + 0.052, point.y, point.z], f * 9 + 3 + 3 * k)
      })
    }
  const skin = new Float32Array(p.count * 14)
  for (let i = 0; i < p.count; i++) {
    skin.set([p.getX(i), p.getY(i), p.getZ(i), n.getX(i), n.getY(i), n.getZ(i)], i * 14)
    for (let c = 0; c < 4; c++) {
      skin[i * 14 + 6 + c] = skinIndex.getComponent(i, c)
      skin[i * 14 + 10 + c] = skinWeight.getComponent(i, c)
    }
  }
  const file = (kind, a) => writeFileSync(join(to, name + '.' + kind), Buffer.from(a.buffer, a.byteOffset, a.byteLength))
  file('skin', skin)
  file('bones', matrices)
  file('places', places)
  console.log(name, p.count, 'vertices', bones.length, 'bones', frames, 'poses')
}
