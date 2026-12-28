// pathOf chooses a side for each walker independently. When the player
// changes direction, two opposing walkers can be sent to the same place.
// Resolve those meetings in the shared packet, before collision queries
// on the next tick and before drawing the actors, their shadows and mirrors.
import { cast, pathOf, type Yield } from '../../walk/footpath.ts'
import type { District } from '../../walk/district.ts'

const start = 48
const stride = 6
const previous = new Float32Array(start + stride * cast.length)
const lane = new Float32Array(cast.length)
let returning = 0

function spread(s: Float32Array, street: District, moving: number) {
  for (let i = 0; i < cast.length; i++) {
    if (!(moving & (1 << i))) continue
    const k = start + stride * i
    const shift = s[k + 1]! - lane[i]!
    for (let j = 0; j < cast.length; j++) {
      const l = start + stride * j
      const dx = Math.abs(s[k]! - s[l]!)
      if (dx >= 3) continue
      const gap = lane[j]! - lane[i]!
      // Same-file neighbours already have longitudinal spacing. Keep the
      // order of the two lanes even if the intended positions have crossed.
      if (gap * shift <= 0 || Math.abs(gap) < 0.65 || Math.abs(gap) > 4) continue
      const side = Math.sign(gap)
      const incoming = side * (lane[j]! - s[l + 1]!)
      if (incoming > 0 && j < i) continue
      // Give an unfolding umbrella its space before the rim reaches full size.
      const width = 0.81 + 0.49 * (Math.min(1, 3.7 * s[k + 5]!) + Math.min(1, 3.7 * s[l + 5]!))
      const overlap = Math.min(Math.abs(gap), width) - side * (s[l + 1]! - s[k + 1]!)
      if (overlap <= 0) continue
      const a = Math.abs(shift)
      const b = Math.max(0, incoming)
      const t = Math.min(1, (3 - dx) / 2.28)
      const push = (side * overlap * t * t * (3 - 2 * t)) / (a + b)
      // The person already yielding to the player keeps their clearance.
      // If both turn in, share the change according to each deviation.
      const y = s[l + 1]! + push * a
      if (street.inside(s[l]!, y, 0.21)) s[l + 1] = y
      if (b > 0) {
        const z = s[k + 1]! - push * b
        if (street.inside(s[k]!, z, 0.21)) s[k + 1] = z
      }
    }
  }
}

function advance(s: Float32Array, street: District, k: number, dt: number, turn: boolean) {
  const lx = previous[k]!
  const ly = previous[k + 1]!
  const heading = previous[k + 3]!
  const dx = s[k]! - lx
  const dy = s[k + 1]! - ly
  const limit = dt * 3.82
  const lag = Math.abs(dy) > limit || Math.abs(dx) > dt * 1.4
  let target = s[k + 3]!
  if (lag) {
    // The preferred side can change at a kerb. Round the player instead
    // of jumping between both sides, then catch up with the circuit.
    // A large step back to the original lane takes several frames. When
    // closing on the opposite lane, finish moving sideways first. Slowing
    // the leader of a single file would bunch up the walkers behind them.
    let speed = 1.98
    if (Math.abs(dy) > 0.06) {
      for (let j = 0; j < cast.length; j++) {
        const l = start + j * stride
        const across = Math.abs(lane[j]! - lane[(k - start) / stride]!)
        if (across < 0.65 || across > 4) continue
        if (s[l + 5]! < 0.15 && s[k + 5]! < 0.15) continue
        const ahead = previous[l]! - lx
        if (ahead * dx <= 0 || Math.abs(ahead) > 2.2 || Math.abs(previous[l + 1]! - ly) > 1.26) continue
        speed *= Math.max(0, (0.44 - Math.abs(dy)) / 0.38)
        break
      }
    }
    let x = lx + Math.max(-dt * speed, Math.min(dt * speed, dx))
    let y = ly + Math.max(-limit, Math.min(limit, dy))
    const radius = s[k + 5]! > 0.05 ? 0.86 : 0.655
    const u = x - s[6]!
    const v = y - s[7]!
    if (u * u + v * v < radius * radius) {
      if (Math.abs(dx) < dt * 1.42 && Math.abs(u) < 0.29 && (ly - s[7]!) * dy < 0) {
        y = s[7]! + Math.sign(ly - s[7]!) * Math.sqrt(radius * radius - u * u)
      } else {
        const radiusScale = radius / (Math.hypot(u, v) || 0.0001)
        x = s[6]! + u * radiusScale
        y = s[7]! + v * radiusScale
      }
    }
    const step = Math.hypot(x - lx, y - ly)
    if (step > dt * 4.36) {
      const fraction = (dt * 4.36) / step
      x = lx + (x - lx) * fraction
      y = ly + (y - ly) * fraction
    }
    if (!street.inside(x, y, 0.21)) {
      if (street.inside(x, ly, 0.21)) y = ly
      else if (street.inside(lx, y, 0.21)) x = lx
      else {
        x = lx
        y = ly
      }
    }
    s[k] = x
    s[k + 1] = y
  }
  if (turn || lag) {
    const x = s[k]! - lx
    const y = s[k + 1]! - ly
    if (Math.abs(x) + Math.abs(y) > 0.00001) target = Math.atan2(y, x)
  }
  let angle = target - heading
  if (angle > Math.PI) angle -= 2 * Math.PI
  if (angle < -Math.PI) angle += 2 * Math.PI
  if (target !== s[k + 3] || Math.abs(angle) > 3.65 * dt) {
    let next = heading + Math.min(3.65 * dt, Math.max(-3.65 * dt, angle * Math.min(1, 13 * dt)))
    if (next > Math.PI) next -= 2 * Math.PI
    if (next < -Math.PI) next += 2 * Math.PI
    s[k + 3] = next
  }
  return lag
}

let holding = 0

// An umbrella swings through head height as it leaves the walker's side.
// Wait before raising (or lowering) the handle, then finish at a bounded pace.
function makeRoom(s: Float32Array, nearby: number, dt: number, cut: boolean) {
  if (cut) {
    holding = 0
    return
  }
  const check = nearby | holding
  if (!check) return
  for (let i = 0; i < cast.length; i++) {
    const bit = 1 << i
    if (!(check & bit)) continue
    const k = start + stride * i
    const old = previous[k + 5]!
    const want = s[k + 5]!
    if (old === want) {
      holding &= ~bit
      continue
    }
    if (s[22] === previous[22] && (holding & bit)) {
      s[k + 5] = old
      continue
    }
    const up = want > old
    let wait = false
    // At these endpoints the canopy is still furled or already open.
    // Never stop halfway through the arc. Only check across the path,
    // since neighbours in the same file can walk together indefinitely.
    if ((up && old < 0.285) || (!up && old > 0.81)) {
      for (let j = 0; j < cast.length; j++) {
        if (i === j) continue
        const l = start + stride * j
        const dx = s[l]! - s[k]!
        if (Math.abs(dx) >= 1.52) continue
        const dy = s[l + 1]! - s[k + 1]!
        if (dx * dx + dy * dy >= 1.52 * 1.52) continue
        const gap = Math.abs(lane[i]! - lane[j]!)
        if (gap < 0.65 || gap > 3.3) continue
        if (Math.cos(s[k + 3]!) * dx + Math.sin(s[k + 3]!) * dy <= 0) continue
        wait = true
        break
      }
    }
    if (wait) {
      s[k + 5] = old
      holding |= bit
    } else if (holding & bit) {
      // Catch up without jumping straight from the hip to a fully open canopy.
      s[k + 5] = up ? Math.min(want, old + dt * 1.85) : Math.max(want, old - dt * 1.85)
      if (s[k + 5] === want) holding &= ~bit
    }
  }
}

export function pass(s: Float32Array, street: District, meetings: Yield[], dt: number, reset: boolean) {
  const cut = reset || dt <= 0 || Math.abs(s[6]! - previous[6]!) > 4 || Math.abs(s[7]! - previous[7]!) > 4
  let near = cut ? 0 : returning
  let moving = 0
  for (let i = 0; i < cast.length; i++) {
    const k = start + i * stride
    const dx = Math.abs(s[k]! - s[6]!)
    lane[i] = s[k + 1]!
    if (dx < 5.4 && Math.abs(s[k + 1]! - s[7]!) < 6) near |= 1 << i
    if (dx < 2.35 && meetings[i]!.side) {
      lane[i] = pathOf(cast[i]!, s[22]!).y
      if (Math.abs(s[k + 1]! - lane[i]!) > 0.0001) moving |= 1 << i
    }
  }
  if (moving) spread(s, street, moving)
  returning = 0
  if (near) {
    const frozen = !cut && s[22] === previous[22] && s[6] === previous[6] && s[7] === previous[7]
    for (let i = 0; i < cast.length; i++) {
      if (!(near & (1 << i))) continue
      const k = start + i * stride
      if (frozen) {
        for (let j = 0; j < 4; j++) s[k + j] = previous[k + j]!
        continue
      }
      const turn = Math.abs(s[k + 1]! - lane[i]!) > 0.004
      if (!cut && advance(s, street, k, dt, turn)) returning |= 1 << i
      if (turn || moving || returning) s[k + 2] = street.elevation(s[k]!, s[k + 1]!)
    }
  }
  makeRoom(s, near, dt, cut)
  // The packet continues with the cars' steering.
  for (let i = 0; i < previous.length; i++) previous[i] = s[i]!
}
