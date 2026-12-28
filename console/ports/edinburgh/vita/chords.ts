// A single uninterrupted pad trace. Hold the modifier first, then release
// either side of the chord first. No staged resets between button edges.
import { strict as assert } from 'node:assert'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { device } from './device.ts'
import { json } from './assets.ts'

const { id, status, stage, manual, dir: base } = await device()
const dir = join(base, 'chords-' + Date.now())
mkdirSync(dir, { recursive: true })
console.log(dir)

const select = 1,
  start = 8,
  left = 256,
  right = 512,
  triangle = 4096,
  circle = 8192
const names: string[] = []
const sequence: [number, number, number[]][] = []
function hold(label: string, buttons = 0, pan = 0) {
  names.push(label)
  sequence.push([0.61, buttons, [0, 0, pan, 0]])
}
hold('begin', right | 16384)
hold('take-over', 0, 0.69)
hold('pause', start)
hold('dark-sky', triangle)
hold('night')
hold('hold-L', left)
hold('zoom', left | circle)
hold('release-circle', left)
hold('release-L')
hold('hold-L-again', left)
hold('zoom-again', left | circle)
hold('release-L-first', circle)
hold('after-zoom')
hold('lights-tap', left)
hold('lights-off')
hold('lights-tap-again', left)
hold('lights-on')
hold('select-classic', select)
hold('enter', select | triangle)
hold('still-select', select)
hold('classic')
hold('fly', triangle)
hold('in-flight')
hold('select-walk', select)
hold('return', select | triangle)
hold('still-triangle', triangle)
hold('walk')
hold('hold-R', right)
hold('reset', right | start)
hold('still-start', start)
hold('after-reset')
hold('counter', right | select)
hold('still-counter', select)
hold('counter-up')
hold('clear-counter', right | select)
hold('counter-released')
hold('done')

const tag = 'chords-' + Date.now()
type Snapshot = {
  classic: boolean
  map: boolean
  rate: boolean
  flight: boolean
  hour: number
  paused: boolean
  street: number
  lamp: number
  view: number
}
const states = new Map<string, Snapshot>()
try {
  const cmd = { stop: 1, tag, sequence }
  const receipt = await stage(cmd)
  const deadline = Date.now() + 55000
  while (Date.now() < deadline) {
    await Bun.sleep(60)
    const e = status().engine
    if (e.tag !== tag) continue
    if (e.inputStep === names.length) break
    const key = names[e.inputStep]!
    const w = e.walk.weather,
      p = e.pose
    states.set(key, {
      classic: e.walk.classic,
      map: p.map,
      rate: p.rate,
      flight: p.flying,
      hour: w[0],
      paused: !!w[10],
      street: w[4],
      lamp: w[5],
      view: p.view,
    })
  }
  assert.equal(states.size, names.length)
  const at = (name: string) => states.get(name)!
  const base = at('night')
  const failures: string[] = []
  function check(ok: boolean, label: string) {
    if (!ok) failures.push(label)
  }
  check(base.paused && base.hour > 20 && base.lamp === 1 && base.street === 1, 'night setup')
  for (const label of names.slice(5, 13)) {
    const s = at(label)
    check(s.street === base.street && s.lamp === base.lamp, label + ' changed lighting')
  }
  check(at('lights-off').lamp === 0 && at('lights-on').lamp === 1, 'single lamp taps')
  for (const key of ['select-classic', 'enter', 'still-select', 'select-walk', 'return', 'still-triangle']) {
    check(!at(key).map, key + ' flashed map')
  }
  const classic = at('classic')
  check(classic.classic && !classic.flight && !classic.map, 'enter viewer on foot')
  check(at('in-flight').flight, 'enter flight on next Triangle')
  const walk = at('walk')
  check(!walk.classic && !walk.flight && !walk.map && walk.view === 1, 'leave viewer')
  check(walk.hour === base.hour, 'mode switch changed time of day')
  check(at('after-reset').paused && at('after-reset').view === 1, 'reset changed pause state')
  check(at('counter-up').rate && !at('counter-up').map, 'counter did not open on its own')
  check(!at('counter-released').rate && !at('counter-released').map, 'counter did not close')
  writeFileSync(join(dir, 'result.json'), json({ id, cmd, receipt, states: Object.fromEntries(states), failures }))
  console.log(states.size, 'pad segments. Issues', JSON.stringify(failures))
  assert.deepEqual(failures, [])
} finally {
  await manual()
}
