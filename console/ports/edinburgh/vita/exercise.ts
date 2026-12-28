// Functional, never timed as a performance run. All controls use the same
// edge detector, gameplay and renderer as their physical pad equivalents.
import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { device } from './device.ts'
import { json, sha256 } from './assets.ts'

const { capture, stage, status, id, dir: base, manual } = await device()
const dir = join(base, 'exercise-' + Date.now())
mkdirSync(dir, { recursive: true })
console.log(dir)
const shots: Record<string, string> = {}
const edges: string[] = []

async function press(
  label: string,
  buttons: number,
  opts: { stop?: number; seconds?: number; axes?: number[]; settle?: number; shot?: boolean; classic?: boolean } = {},
) {
  const tag = label + '-' + Date.now()
  const { settle = 0.22, shot, classic = false, ...input } = opts
  // Freeze the optional masonry budget for pixel-by-pixel light comparisons.
  const cmd = { seconds: 0.24, budget: 94000, buttons, tag, ...input }
  const receipt = await stage(cmd)
  const finish = Date.now() + 1000 * (cmd.seconds + settle) + 10000
  while (Date.now() < finish) {
    await Bun.sleep(65)
    const s = status(),
      e = s.engine
    if (e.tag !== tag || !(e.inputSeconds >= cmd.seconds + settle)) continue
    assert.equal(e.walk.classic, classic, label)
    assert(Object.values(e.walk.player).every(Number.isFinite) && Object.values(e.walk.weather).every((v) => Number.isFinite(Number(v))))
    writeFileSync(join(dir, label + '.json'), json({ cmd, receipt, status: s }))
    if (shot) {
      const file = join(dir, label + '.png')
      await capture(file, s.frame)
      shots[label] = sha256(readFileSync(file))
    }
    const { x, y, z } = e.walk.player
    console.log(label, e.pose.view, x.toFixed(2), y.toFixed(2), z.toFixed(2), e.walk.tour.toFixed(2))
    edges.push(label)
    return e
  }
  throw Error('Control test timed out at ' + label)
}

try {
  const tour = await press('start-tour', 16896, { stop: 1 })
  assert(tour.walk.tour > 0)
  const look = await press('take-over', 0, { axes: [0, 0, 0.75, 0] })
  assert(look.walk.tour < 0)
  const start = await press('home', 512 | 8)
  assert.equal(start.pose.view, 1)
  for (let i = 2; i <= 9; i++) assert.equal((await press('stop-' + i, 32)).pose.view, i)
  assert.equal((await press('cycle-forward', 32)).pose.view, 1)
  assert.equal((await press('cycle-back', 128)).pose.view, 9)
  const walk = await press('walk', 0, { stop: 9, axes: [0, -1, 0, 0], seconds: 1 })
  const run = await press('run', 512, { stop: 9, axes: [0, -1, 0, 0], seconds: 1 })
  assert(run.walk.player.y - 326.58 > (walk.walk.player.y - 326.58) * 1.25)
  const stairs = await press('stairs', 512, { stop: 9, axes: [0, -1, 0, 0], seconds: 12, shot: true })
  assert(stairs.walk.player.z < 84 && stairs.walk.player.y > 350 && stairs.walk.player.y < 353)
  const gate = await press('gate', 512, { axes: [0, -1, 0, 0], seconds: 1 })
  assert(Math.abs(stairs.walk.player.y - gate.walk.player.y) < 0.22)
  await press('weather-reset', 16896, { stop: 1 })
  const frozen = await press('night-lit', 8 | 524288, { stop: 7, settle: 2, shot: true })
  assert.equal(frozen.walk.paused, true)
  const steady = await press('night-steady', 0, { settle: 0.7, shot: true })
  assert.equal(frozen.walk.weather.seconds, steady.walk.weather.seconds)
  assert.deepEqual(frozen.walk.car, steady.walk.car)
  const off = await press('lights-off', 256, { shot: true })
  assert.equal(off.walk.weather.street + Number(off.walk.weather.lamp), 0)
  const on = await press('lights-on', 256, { shot: true })
  assert.equal(on.walk.weather.street + Number(on.walk.weather.lamp), 2)
  assert.notEqual(shots['lights-on'], shots['lights-off'])
  const before = await press('arcade-lit', 0, { stop: 2, settle: 2.4, shot: true })
  const after = await press('arcade-dark', 256 | 512, { shot: true })
  assert.equal(before.walk.weather.lamp, true)
  assert.equal(after.walk.weather.lamp, false)
  assert.notEqual(shots['arcade-lit'], shots['arcade-dark'])
  const restored = await press('arcade-relit', 256 | 512, { shot: true })
  assert.equal(restored.walk.weather.lamp, true)
  const day = await press('day', 4096, { stop: 6, shot: true })
  assert(day.walk.weather.hour < 19)
  const weather = await press('weather', 32768, { stop: 7, shot: true })
  const sky = ({ rain, wet, cover }: { rain: number; wet: number; cover: number }) => [rain, wet, cover]
  assert.notDeepEqual(sky(weather.walk.weather), sky(day.walk.weather))
  const car = await press('car', 512 | 8192)
  assert.equal(car.walk.weather.headlights, true)
  assert.equal((await press('dip', 512 | 32768)).walk.weather.headlights, false)
  const map = await press('map', 1, { shot: true })
  assert.equal(map.pose.map, true)
  assert(map.pose.pool[0] > 0 && map.pose.pool[0] < map.pose.pool[1])
  const rate = await press('counter', 512 | 1, { shot: true })
  assert.equal(rate.pose.rate, true)
  assert.equal(rate.pose.map, false)
  assert(rate.pose.pool[0] > 0 && rate.pose.pool[0] < rate.pose.pool[1])
  const cleared = await press('counter-off', 512 | 1, { shot: true })
  assert.equal(cleared.pose.rate, false)
  assert.equal(cleared.pose.map, false)
  assert.equal(cleared.pose.pool[0], 0)
  const resume = await press('resume', 8)
  assert.equal(resume.walk.paused, false)
  // Check real button chords as well as the scripted navigation controls.
  // With the clock paused, each of the six moods takes effect immediately.
  const far = await press('camera-home', 8, { stop: 1 })
  assert.equal(far.walk.paused, true)
  const near = await press('zoom-in', 16, { seconds: 1, settle: 0.5 })
  const wide = await press('zoom-out', 64, { seconds: 1, settle: 0.5 })
  const shoulder = await press('cycle-camera', 256 | 8192, { settle: 0.8 })
  function separation(e: typeof far) {
    return Math.hypot(e.pose.eye[0] - e.walk.player.x, e.pose.eye[1] - e.walk.player.y)
  }
  assert(separation(near) + 1 < separation(far))
  assert(separation(near) + 1 < separation(wide))
  assert(Math.abs(separation(wide) - separation(shoulder)) > 0.25)
  const turned = await press('orbit', 0, { axes: [0, 0, 0.84, 0.1], seconds: 0.71 })
  const forward = await press('centre', 8192, { settle: 0.92 })
  assert(Math.cos(turned.pose.yaw - turned.walk.player.yaw) < 0.91)
  assert(Math.cos(forward.pose.yaw - forward.walk.player.yaw) > 0.99)
  const presets = []
  for (let i = 0; i < 6; i++) {
    const mood = await press('mood-' + i, 512 | 4096)
    presets.push(Math.round(mood.walk.weather.hour * 100))
  }
  assert.deepEqual(
    [...presets].sort((a, b) => a - b),
    [1324, 1478, 1571, 1651, 1858, 2011],
  )
  assert.equal(Math.round((await press('mood-wrap', 512 | 4096)).walk.weather.hour * 100), presets[0])
  await press('resume-clock', 8)
  const classic = await press('enter-classic', 1 | 4096, { classic: true })
  assert.equal(classic.pose.view, 1)
  assert.equal(classic.pose.map, false)
  const fly = await press('classic-flight', 4096, { classic: true })
  assert.equal(fly.pose.flying, true)
  const small = await press('classic-counter', 512 | 1, { classic: true })
  assert.equal(small.pose.rate, true)
  assert.equal(small.pose.map, false)
  assert.equal((await press('classic-counter-off', 512 | 1, { classic: true })).pose.rate, false)
  const back = await press('return-to-street', 1 | 4096)
  assert.equal(back.pose.view, 1)
  assert(!back.pose.map && !back.pose.rate && !back.pose.flying && back.pose.collision)
  const result = {
    id,
    edges,
    shots,
    staticExact: shots['night-lit'] === shots['night-steady'],
    relightExact: shots['night-steady'] === shots['lights-on'],
    arcadeExact: shots['arcade-lit'] === shots['arcade-relit'],
  }
  writeFileSync(join(dir, 'result.json'), json(result))
  assert(result.staticExact, 'Frozen scene did not stay still')
  assert(result.relightExact, 'Toggling the lamps failed to restore the same view')
  assert(result.arcadeExact, 'Restoring only the arcade circuit did not restore the same view')
  console.log(
    'Completed',
    edges.length,
    'checks. Frozen street stable',
    result.staticExact,
    'relight restoration',
    result.relightExact,
    'arcade restoration',
    result.arcadeExact,
  )
} finally {
  await manual()
}
