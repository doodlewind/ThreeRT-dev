// Send actual button bits through Walk::step without asking the user to
// hold the sticks. Check the resulting pose before the next input.
import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { device } from './device.ts'
import { json } from './assets.ts'

const { capture, status, stage, dir: base, manual } = await device()
const dir = join(base, 'controls-' + Date.now())
mkdirSync(dir, { recursive: true })
console.log(dir)
async function press(name: string, buttons: number, view = 0, axes = [0, 0, 0, 0], hold = 0.55) {
  const tag = name + '-' + Date.now()
  const command = { tag, buttons, view, axes, seconds: hold }
  const receipt = await stage(command)
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    await Bun.sleep(80)
    const s = status()
    // Account for the held state and a release edge before the next test.
    if (s.engine.tag !== tag || s.engine.inputSeconds < hold + 0.1) continue
    writeFileSync(join(dir, name + '.json'), json({ command, receipt, status: s }))
    const pose = s.engine.pose
    console.log(name, JSON.stringify([pose.view, pose.flying, pose.collision, pose.map, pose.eye.map(Math.round)]))
    return pose
  }
  throw Error('Control timeout ' + name)
}
try {
  const start = await press('start', 8, 1)
  assert.equal(start.view, 1)
  assert.equal((await press('right', 32)).view, 2)
  assert.equal((await press('left', 128)).view, 1)
  const gallery = await press('up', 16)
  assert.equal(gallery.view, 8)
  assert.equal(gallery.flying, true)
  assert.equal((await press('down', 64)).view, 12)
  assert.equal((await press('reset', 8)).flying, false)
  assert.equal((await press('obstacles', 32768)).collision, true)
  assert.equal((await press('free', 32768)).collision, false)
  assert.equal((await press('flight', 4096)).flying, true)
  const above = await press('ascend', 16384)
  assert(above.eye[2] > start.eye[2] + 2)
  const below = await press('descend', 8192)
  assert(below.eye[2] < above.eye[2] - 2)
  const normal = await press('normal', 0, 1, [0, -1, 0.5, 0])
  const run = await press('run', 512, 1, [0, -1, 0.5, 0])
  const fine = await press('fine', 256, 1, [0, 0, 0.5, 0])
  assert(run.eye[0] - start.eye[0] > 1.9 * (normal.eye[0] - start.eye[0]))
  assert(Math.abs(fine.yaw - start.yaw) < 0.5 * Math.abs(normal.yaw - start.yaw))
  const map = await press('map', 1, 1, [0, 0, 0, 0], 4.15)
  assert.equal(map.map, true)
  await capture(join(dir, 'map.png'), status().frame)
} finally {
  await manual()
}
console.log('Controls passed')
