// Use the actual pad path for both play and repeatable on-device reviews.
// Usage: bun vita/walk.ts run-name '{"stop":1,"seconds":0.35,"buttons":16384}' 70 '0,5,15'
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { device } from './device.ts'
import { json } from './assets.ts'

// A single pad stream exercises area changes in the middle of a pan.
// Every command is a physical button mask. No timing resets between cuts.
function transitions() {
  const sequence: [number, number, number[]][] = []
  const hold = (duration: number, buttons = 0, x = 0, y = 0, rx = 0, ry = 0) => {
    sequence.push([duration, buttons, [x, y, rx, ry]])
  }
  hold(0.24, 512 | 16384)
  hold(0.91, 0, 0, 0, 0.53)
  for (let round = 0; round < 4; round++) {
    for (let i = 0; i < 9; i++) {
      const turn = (i + round) % 2 ? -0.67 : 0.73
      hold(0.16, round % 2 ? 128 : 32)
      hold(i % 3 === 0 ? 0.18 : 0.36, 0, 0, 0, turn)
      // Day/night, weather cycles or the six R+Triangle film presets.
      hold(0.18, round === 0 ? 32768 : round === 1 ? 4096 : 512 | 4096, 0, 0, turn)
      hold(1.25, i % 2 ? 0 : 512, turn * 0.24, -1, turn, 0.018)
      hold(0.24, i % 3 === 0 ? 256 : 0, 0, -0.8, -turn)
      hold(1.57, 0, 0, -0.52, -turn * 0.82, -0.013)
    }
  }
  hold(0.2, 512 | 8)
  hold(1.26)
  return { stop: 1, sequence }
}
// Exercise the fast turn across the wet street after the fifth jump.
// Only the game state is restarted. The meter, allocator and adaptive
// geometry controller run through all twelve repetitions.
function revisit() {
  const { sequence } = transitions()
  const first = sequence.slice(0, 2 + 5 * 6)
  return { stop: 1, sequence: Array.from({ length: 12 }, () => first).flat().concat(sequence.slice(-2)) }
}
// Ordinary play camera, two zoom chords and analogue turns. Each pass begins
// with R + Cross, then the player takes over and meets four walkers on foot.
function encounters(focus?: 'pairs' | 'coats') {
  const route: [number, number, number[]][] = [
    // Parliament Square. Run ahead of the pair, zoom twice and turn back.
    [0.21, 16896, [0, 0, 0, 0]],
    [0.15, 0, [0, 0, 0.1, 0]],
    [0.12, 32, [0, 0, 0, 0]],
    [0.11, 0, [0, 0, 0, 0]],
    [0.12, 32, [0, 0, 0, 0]],
    [focus === 'pairs' ? 1.52 : 1.28, 512, [0.09, -1, 0, 0]],
    [0.18, 256 | 8192, [0, 0, 0, 0]],
    [0.44, 0, [0, 0, -0.92, 0.04]],
    [0.36, 256 | 8192, [0, 0, -0.92, 0.02]],
    [focus === 'pairs' ? 1.52 : 1.35, 0, [0, 0, -0.92, 0.04]],
    [2.1, 0, focus === 'pairs' ? [0, 0, -0.38, 0.062] : [0, 0, -0.36, 0.08]],
    [1.5, 0, [0, 0, 0, 0]],
    // High Street. A man in a raincoat walks past the player.
    [0.21, 16896, [0, 0, 0, 0]],
    [0.15, 0, [0, 0, 0.1, 0]],
    [0.12, 32, [0, 0, 0, 0]],
    [0.11, 0, [0, 0, 0, 0]],
    [0.12, 32, [0, 0, 0, 0]],
    [0.11, 0, [0, 0, 0, 0]],
    [0.12, 32, [0, 0, 0, 0]],
    [0.55, 256 | 8192, [0, 0, 0.6, -0.06]],
    [0.22, 0, [0, 0, 0, 0]],
    [0.29, 256 | 8192, [0, 0, 0, 0]],
    [2.35, 0, [0, 0, 0, 0]],
    [2.84, 0, [0, 0, 0.53, 0.15]],
    [1, 0, [0, 0, 0, 0]],
    // Mercat Cross. Cross the road, then pan to follow a man on the pavement.
    [0.21, 16896, [0, 0, 0, 0]],
    [1.03, 0, [0, 0, 0.97, 0.24]],
    [1.35, 512, [0, -1, 0, 0]],
    [0.29, 256 | 8192, [0, 0, -0.755, 0.069]],
    [0.23, 0, [0, 0, -0.755, 0.069]],
    [0.45, 256 | 8192, [0, 0, -0.755, 0.069]],
    [0.9, 0, [0, 0, 0.12, 0.04]],
    [1.75, 0, [0, 0, 0.465, 0.15]],
    [0.7, 0, [0, 0, 0, 0]],
  ]
  // The wider turn keeps both faces out from behind the player's helmet.
  // The raincoat turn brings a second full-detail mesh into the frustum.
  const path = focus === 'pairs' ? route.slice(0, 12) : focus === 'coats' ? route.slice(12, 25) : route
  const sequence = Array.from({ length: focus ? 10 : 4 }, () => path).flat()
  sequence.push([0.18, 512 | 8, [0, 0, 0, 0]], [1.4, 0, [0, 0, 0, 0]])
  return { stop: 1, sequence }
}
const name = Bun.argv[2] || 'opening'
const command =
  Bun.argv[3] === 'transitions' ? transitions()
  : Bun.argv[3] === 'revisit' ? revisit()
  : Bun.argv[3] === 'encounters' ? encounters()
  : Bun.argv[3] === 'pairs' || Bun.argv[3] === 'coats' ? encounters(Bun.argv[3])
  : JSON.parse(Bun.argv[3] || '{"stop":1}')
const length = command.sequence?.reduce((sum: number, [t]: number[]) => sum + t!, 0) || 0
const duration = Number(Bun.argv[4] || (length ? Math.ceil(length) + 5 : 5))
const captures = (Bun.argv[5] || '').split(',').filter(Boolean).map(Number)
if (
  !/^[a-z0-9_-]+$/i.test(name) ||
  !(duration > 0 && duration <= 2100) ||
  captures.some((t) => !(t >= 0 && t < duration))
)
  throw Error('Invalid arguments')
const { capture, stage, status, id, dir: base } = await device()
const dir = join(base, name + '-' + Date.now())
mkdirSync(dir, { recursive: true })
console.log(dir)
const tag = 'walk-' + Date.now()
const receipt = await stage({ ...command, tag })
writeFileSync(join(dir, 'command.json'), json({ command, receipt, id, tag, duration, captures }))
let first = 0,
  last = 0,
  window = 0,
  time = 0,
  index = 0
const deadline = Date.now() + 1000 * duration + 60000
while (Date.now() < deadline) {
  await Bun.sleep(75)
  const s = status()
  if (s.engine.tag !== tag || s.frame === last) continue
  const { engine: e } = s,
    w = e.window
  if (!first) first = e.timeUs
  last = s.frame
  time = (e.timeUs - first) / 1e6
  appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(s) + '\n')
  if (w && w.frame !== window) {
    window = w.frame
    console.log(
      [
        time.toFixed(2),
        w.frame,
        w.fps.toFixed(2),
        w.flips,
        w.over2,
        w.max,
        w.cpuUs,
        w.recordUs,
        w.presentUs,
        w.waitUs,
        e.batch.triangles,
        e.batch.calls,
        e.walk.us,
        e.walk.weather[0].toFixed(1),
        e.walk.weather[7].toFixed(2),
      ].join(' '),
    )
  }
  const next = captures[index]
  if (next !== undefined && time >= next) {
    const path = join(dir, 'shot-' + next + '.png')
    writeFileSync(path + '.pose.json', json(s))
    await capture(path, s.frame)
    index++
  }
  if (time >= duration) break
}
if (time < duration || captures.length !== index) throw Error('Missing run or capture data')
if (length && status().engine.inputStep !== command.sequence.length) throw Error('Truncated pad sequence')
console.log('Complete', id, last, time)
