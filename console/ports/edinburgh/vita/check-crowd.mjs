// Host regression for the abrupt three-way encounter on Parliament Square.
// The built-in route and side choices come from the same footpath module as
// the handheld. Use an open pavement with a slope to catch stale heights.
import assert from 'node:assert/strict'
import { cast, pathOf } from '../walk/footpath.ts'
import { pass } from './aot/crowd.ts'

const street = {
  inside: () => true,
  clear: () => true,
  elevation: (x, y) => 86.79 + 0.024 * (x + 11.8) + 0.045 * (y - 308),
}
const distance = (p, a, b) => Math.hypot(p[a] - p[b], p[a + 1] - p[b + 1])
const smooth = (f) => {
  const t = Math.min(1, Math.max(0, f))
  return t * t * (3 - 2 * t)
}
function trial(times, rain, turn, delta) {
  const side = cast.map(() => ({ side: 0 }))
  const s = new Float32Array(146)
  let unadjusted = Infinity
  let closest = Infinity
  let peak = 0
  let before
  let t = 5.75
  let index = 0
  while (t < 15) {
    const dt = times[index++ % times.length]
    t += dt
    const stride = smooth((t - turn) / 0.55)
    const player = { x: -11.82 + 0.29 * stride, y: 308.9 - delta * stride }
    s[6] = player.x
    s[7] = player.y
    s[22] = t
    for (const [i, actor] of cast.entries()) {
      const q = pathOf(actor, t, player, street, side[i])
      const opening = actor.canopy === undefined ? 0 : rain
      s.set([q.x, q.y, street.elevation(q.x, q.y), q.yaw, q.travel, opening], 48 + 6 * i)
    }
    const raw = s.slice()
    unadjusted = Math.min(unadjusted, distance(raw, 54, 66))
    pass(s, street, side, dt, !before)
    assert.deepEqual(s.subarray(0, 48), raw.subarray(0, 48))
    for (let k = 48; k < 144; k += 6) {
      assert.equal(s[k + 4], raw[k + 4])
      assert.equal(s[k + 5], raw[k + 5])
      assert.ok(Math.abs(s[k + 2] - street.elevation(s[k], s[k + 1])) < 0.00001)
      assert.ok(distance(s, k, 6) > 0.57)
      if (before) {
        peak = Math.max(peak, Math.hypot(s[k] - before[k], s[k + 1] - before[k + 1]) / dt)
        const angle = s[k + 3] - before[k + 3]
        assert.ok(Math.abs(Math.atan2(Math.sin(angle), Math.cos(angle))) < 3.66 * dt)
      }
      for (let j = 48; j < k; j += 6) closest = Math.min(closest, distance(s, k, j))
    }
    if (t > 10 && t < 10.05) {
      // A paused scene must retain the complete corrected pose.
      const frozen = s.slice()
      s.set(raw)
      pass(s, street, side, dt, false)
      assert.deepEqual(s, frozen)
    }
    if (t >= 14.75) assert.deepEqual(s, raw)
    before = s.slice()
  }
  assert.ok(unadjusted < 0.25, 'Control input missed the original collision')
  assert.ok(closest > (rain === 1 ? 1 : 0.72), 'Not enough room to pass')
  assert.ok(peak < 4.37, 'Abrupt lateral shift')
  return { unadjusted, closest, peak }
}

let control = Infinity
let minimum = Infinity
let speed = 0
let runs = 0
for (const rate of [[1 / 60], [1 / 45], [1 / 30], [0.01668, 0.03337, 0.01668, 0.03332, 0.03336]]) {
  for (const rain of [0, 0.6, 1]) {
    for (const start of [8.81, 8.98, 9.25]) {
      for (const delta of [0.86, 0.96, 1.06]) {
        const result = trial(rate, rain, start, delta)
        control = Math.min(control, result.unadjusted)
        minimum = Math.min(minimum, result.closest)
        speed = Math.max(speed, result.peak)
        runs++
      }
    }
  }
}
console.log('Crossing checks', { runs, control, minimum, speed })

// Exercise a weather change as the two walkers at the front of the view
// cross. Keep the feet on the same trajectories with or without the guard.
function umbrella(speed, closing, placement) {
  const side = cast.map(() => ({ side: 0 }))
  const s = new Float32Array(146)
  const origin = closing ? 1 : 0
  const target = 1 - origin
  let time = 0
  let last = origin
  let waited = 0
  let moving = 0
  for (let n = 0; time < 2.1; n++) {
    const dt = speed[n % speed.length]
    time += dt
    s[6] = -0.96
    s[7] = 1.92
    s[22] = time
    for (let i = 0; i < cast.length; i++) {
      s.set([20 + i * 4, 8, 86.6, 0, 0, 0], 48 + i * 6)
    }
    const requested = Math.abs(origin - Math.min(1, Math.max(0, time - 0.1) * 1.45))
    s.set([0, 0, street.elevation(0, 0), 0, time, requested], 48)
    const x = (placement === 'behind' ? -1 : 1) * (0.81 + time)
    const y = placement === 'inline' ? 0 : 0.82
    s.set([x, y, street.elevation(x, y), Math.PI, time, 0], 66)
    const original = s.slice()
    pass(s, street, side, dt, !n)
    assert.equal(s[48], 0)
    assert.equal(s[66], Math.fround(x))
    const value = s[53]
    if (placement !== 'across') {
      assert.equal(value, original[53])
    } else {
      if (time > 0.1 && Math.hypot(x, y) < 1.51) {
        assert.equal(value, origin)
        waited++
        const still = s.slice()
        s.set(original)
        pass(s, street, side, dt, false)
        assert.deepEqual(s, still)
      }
      if (last !== value) moving++
      assert.ok(closing ? value <= last : value >= last)
      assert.ok(Math.abs(value - last) <= dt * 1.851)
    }
    last = value
  }
  if (placement === 'across') assert.ok(waited > 5 && moving > 10)
  assert.equal(last, target)
  // A cut to another stop cancels any outstanding wait.
  s[22] = 10
  s[53] = target
  s[66] = 0.85
  s[67] = 0.87
  pass(s, street, side, speed[0], true)
  s[22] += speed[0]
  s[53] = origin
  pass(s, street, side, speed[0], false)
  assert.equal(s[53], target)
  s[53] = origin
  pass(s, street, side, speed[0], true)
  assert.equal(s[53], origin)
}
let checks = 0
for (const steps of [[1 / 60], [1 / 45], [1 / 30], [0.01668, 0.03337, 0.01668, 0.03332, 0.03336]]) {
  for (const closing of [true, false]) {
    for (const kind of ['across', 'behind', 'inline']) {
      umbrella(steps, closing, kind)
      checks++
    }
  }
}
console.log('Umbrella crossing checks', checks)
