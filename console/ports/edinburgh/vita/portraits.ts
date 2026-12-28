// Close-up regression check for all four citizen meshes, in both
// textured detail levels and under the live umbrella pose.
import { strict as assert } from 'node:assert'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { device } from './device.ts'
import { out } from './paths.ts'
import { json, sha256 } from './assets.ts'

const { stage, id, dir: base, status, capture, manual } = await device()
const distant = Bun.argv.includes('--distant')
const boundaries = distant || Bun.argv.includes('--boundaries')
const dir = join(base, (distant ? 'distant-' : boundaries ? 'boundaries-' : 'portraits-') + Date.now())
const checks: { name: string; hash: string; cmd: object; frame: number; crowd: number }[] = []
const transitions: { portrait: number; rig: number; size: number; expected: number; observed: number }[] = []
mkdirSync(dir, { recursive: true })
console.log(dir)
const models = [1, 2, 3, 9]
async function pose(
  name: string,
  buttons: number,
  opts: { portrait?: number; range?: number; orbit?: number; stop?: number } = {},
  wait = 0.52,
) {
  const tag = name + '-' + Date.now()
  const cmd = { buttons, seconds: 0.23, tag, ...opts }
  const receipt = await stage(cmd)
  const start = Date.now()
  while (Date.now() < start + (wait + 12) * 1000) {
    await Bun.sleep(65)
    const s = status(),
      e = s.engine
    if (e.tag !== tag || e.inputSeconds < wait) continue
    assert(!e.walk.classic && !e.pose.map && !e.pose.rate)
    if (!opts.portrait) return
    assert(e.pose.eye[2] > 70 && e.pose.eye.every(Number.isFinite))
    assert.equal(e.pose.fov, 37)
    assert(e.batch.crowd > 0 && e.batch.interior > 0)
    const file = join(dir, name + '.png')
    await capture(file, s.frame)
    const hash = sha256(readFileSync(file))
    writeFileSync(file + '.pose.json', json({ cmd, receipt, s, hash }))
    console.log(name, e.batch.crowd, 'crowd triangles', hash.slice(0, 10))
    checks.push({ name, hash, cmd, frame: s.frame, crowd: e.batch.crowd })
    return
  }
  throw Error('Timed out waiting for ' + name)
}
try {
  await pose('reset', 16896, { stop: 1 })
  await pose('sun', 262144 | 8, { stop: 1 })
  if (boundaries) {
    // Bracket each head-size threshold in Body::level at an identical pose.
    // The USB portrait camera's vertical field of view is 37 degrees.
    const sizes = distant ? [7] : [31, 16]
    const margin = distant ? 0.003 : 0.04
    // At 24 metres look along the road, clear of the shop walls.
    const road: Record<number, number> = { 1: 0.26, 2: 0.37, 3: -0.27, 9: 0.31 }
    for (const portrait of models) {
      const scale = 1 + 0.036 * Math.sin((portrait - 1) * 13.64)
      const width = (272 * 0.204 * scale) / Math.tan((37 * Math.PI) / 360)
      const orbit = distant ? road[portrait]! : portrait === 2 ? 0.43 : 0
      for (const size of sizes) {
        for (const [side, pixels] of [['in', size + margin], ['out', size - margin]] as const) {
          await pose([size, side, portrait].join('-'), 0, { portrait, range: width / pixels, orbit })
        }
      }
    }
    assert.equal(checks.length, models.length * sizes.length * 2)
    // Validate that we actually crossed the intended boundary. The camera
    // moves only centimetres and all other people keep their own levels.
    const cast = readFileSync(join(out, 'edrt-actors.bin'))
    assert.equal(cast.toString('ascii', 0, 4), 'EAC5')
    for (const portrait of models) {
      const rig = cast.readUInt32LE(4 + 8 * (portrait - 1))
      assert(rig > 0 && rig <= 4)
      const mesh = readFileSync(join(out, 'edrt-rig' + rig + '.bin'))
      const [near, middle, street, far] = [4, 20, 24, 28].map((offset) => mesh.readUInt32LE(offset) / 3)
      for (const size of sizes) {
        const crowd = (side: string) => checks.find((x) => x.name === [size, side, portrait].join('-'))!.crowd
        const expected = size === 31 ? near! - middle! : size === 16 ? middle! - street! : street! - far!
        const observed = crowd('in') - crowd('out')
        transitions.push({ portrait, rig, size, expected, observed })
      }
    }
    assert.equal(new Set(transitions.map((x) => x.rig)).size, models.length)
  } else {
    for (const portrait of models) {
      for (const [name, range, orbit] of [
        ['face', 1.05, 0],
        ['left', 1.23, -0.58],
        ['right', 1.23, 0.58],
        ['street', 2.95, 0.09],
        ['medium', 5.9, 0],
      ] as const) {
        // The teacher is 1.48 m behind another pedestrian. Look back
        // from the road for the wider shots to avoid the wall and the queue.
        const angle = portrait === 2 && range > 2 ? 0.43 : orbit
        await pose(name + '-' + portrait, 0, { portrait, range, orbit: angle })
      }
    }
    await pose('rain', 1048576 | 8, { stop: 1 }, 4.5)
    await pose('hold-rain', 8)
    for (const portrait of models) {
      await pose('canopy-' + portrait, 0, { portrait, range: 1.97, orbit: portrait === 2 ? -0.83 : 0.21 })
    }
    // Actors share rigs, but have different strides, umbrella assignments and paths.
    // Move the review camera off the path of the walker in front, so their
    // umbrella or head cannot fill a portrait. Never hide scene geometry.
    const angles: Record<number, number> = { 2: -0.83, 6: 0.49, 13: 0.83, 16: -0.42 }
    for (let portrait = 1; portrait <= 16; portrait++) {
      await pose('roster-' + portrait, 0, { portrait, range: 1.42, orbit: angles[portrait] ?? -0.07 })
    }
    assert.equal(checks.length, models.length * 6 + 16)
  }
  writeFileSync(join(dir, 'result.json'), json({ id, checks, transitions }))
  for (const t of transitions) assert.equal(t.observed, t.expected, 'Missed detail change ' + json(t))
} finally {
  await pose('restore', 16896, { stop: 1 })
  await manual()
}
