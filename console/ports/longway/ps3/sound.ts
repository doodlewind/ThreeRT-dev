// What one hears: the game's engine.js and audio.js for a mixer of the console's own (console/ps3/native/voices.h).
import * as host from 'node:wasi'
import cuts from '@game/engine-cuts.json'
import list from '@baked/sounds.json'
import { gate, rail, idle, inputTeeth, shaftRPM, warm } from '@game/gearbox.js'
import { clamp, mix, smooth, hash } from '@game/math.js'

const NONE = 0, LOW = 1, HIGH = 2, BAND = 3, SHELF = 4
const NOISE = list.names.indexOf('noise'), ROAD = list.names.indexOf('road'), SONGS = list.names.indexOf('daybreak')
const titles = ['First Light', 'Slow Water', 'Above the Pass', 'Through the Pines', 'Afterglow']
// Buses: the exhaust through the firewall, the linkage, what is outside, the radio.
const EXHAUST = 0, LINKAGE = 1, OUTSIDE = 2, RADIO = 3
const frame = new Float32Array(4 + 4 * 16), voices = new Float32Array(48 * 12)
let count = 0
const half = Math.SQRT1_2
function voice(id: number, sound: number, bus: number, loops: number, gain: number, pan: number, rate: number, from = 0, type = NONE, frequency = 0, q = 0) {
  if (count === 48) return
  const o = count++ * 12, a = (pan + 1) * Math.PI / 4
  voices[o] = id
  voices[o + 1] = sound
  voices[o + 2] = bus
  voices[o + 3] = loops
  voices[o + 4] = gain * Math.cos(a) / half
  voices[o + 5] = gain * Math.sin(a) / half
  voices[o + 6] = rate
  voices[o + 7] = from
  voices[o + 8] = type
  voices[o + 9] = frequency
  voices[o + 10] = q
}
function bus(i: number, gain: number, echo: number, filters: number[][]) {
  const o = 4 + i * 16
  frame.fill(0, o, o + 16)
  frame[o] = gain
  frame[o + 1] = echo
  frame[o + 2] = 0.108
  filters.forEach((f, k) => frame.set(f, o + 4 + k * 4))
}

// Single sounds, for as long as they last.
interface Hit { id: number; sound: number; bus: number; gain: number; rate: number; from: number; wait: number; left: number }
let hits: Hit[] = [], serial = 100
function hit(name: string, on: number, wait: number, gain: number, rate = 1, from = 0) {
  const sound = list.names.indexOf(name)
  const h = { id: serial++, sound, bus: on, gain, rate, from, wait, left: (list.seconds[sound]! - from) / rate }
  hits.push(h)
  return h
}
// Pedals, lever and exhaust, in the order they happen: `mechanisms` of engine.js.
let starter: Hit | null = null, lastAge = warm, last = -1, pressed = false, armed = false, shiftId = -1, phase = 1, pops = 0
function mechanisms(v: any) {
  const age = v.ignition ?? warm, continuous = last >= 0 && Math.abs(v.time - last) < 0.24
  last = v.time
  if (starter && (age >= warm || age < lastAge)) { hits = hits.filter((h) => h !== starter); starter = null }
  if (age < warm && !starter) starter = hit('starter', EXHAUST, 0, 0.54, 1, age)
  lastAge = age
  const p = v.shift ?? 1, travel = v.throwout
  if (!continuous) { pressed = travel > 0.5; armed = false }
  else if (!pressed && travel > 0.46) { pressed = true; hit('pedal', LINKAGE, 0, 0.145, 0.88) }
  else if (pressed && travel < 0.35) { pressed = false; hit('release', LINKAGE, 0, 0.165, 0.89) }
  if (p < 1) {
    const to = v.shiftTo, from = v.shiftFrom
    if (shiftId !== v.shiftId) { phase = 0; shiftId = v.shiftId }
    const rate = 0.94 + 0.09 * hash(59 * v.shiftId + to), until = p + 0.035 / v.shiftDuration
    const event = (at: number, name: string, level: number, pitch = 1) => {
      if (phase >= at || at > until) return
      const delay = (at - p) * v.shiftDuration
      if (delay < -0.09) return
      hit(name, LINKAGE, Math.max(0, delay), level, pitch * rate, Math.max(0, -delay) * pitch * rate)
    }
    if (from) event(gate.grip, 'slide', 0.139, 0.94)
    if (rail[from] !== rail[to]) event(gate.out, 'click', 0.113, 0.91)
    if (to) event(gate.in - 0.115 / (rate * v.shiftDuration), 'gear' + to, 0.256)
    phase = until
  }
  if (p < 1 || v.rpm < 1450 || pressed) armed = false
  else if (v.load > 0.28) armed = true
  if (armed && v.overrun > 0.55 && v.rpm > 1760) {
    armed = false
    const u = hash(++pops * 41)
    hit(u < 0.47 ? 'puff' : 'pop', EXHAUST, 0, 0.1 + 0.12 * u, 0.81 + 0.3 * hash(pops))
    if (u > 0.62) hit('puff', EXHAUST, 0.105 + 0.11 * u, 0.11, 0.78 + 0.23 * u)
  }
  return starter ? age : warm
}

let song = 0, played = 0, clock = 0
/** The next song, or the one before; its name. */
export function tune(step: number) {
  song = (song + step + titles.length) % titles.length
  played = 0
  return titles[song]!
}
export function sound(dt: number, v: any, r: any, paused: boolean) {
  const t = (clock += dt), speed = v.speed / 18, load = v.load ?? v.throttle, coast = v.overrun || 0, out = v.cockpit ? 0 : 1
  count = 0
  frame[0] = paused ? 0 : 0.72 * 0.5
  if (!paused) {
    const rpm = Math.max(750, v.rpm), running = smooth(3.22, 4.48, mechanisms(v))
    const low = smooth(970, 1680, rpm), mid = smooth(1420, 2570, rpm), high = smooth(2750, 4410, rpm)
    const base = (0.57 + 0.27 * load + 0.1 * high) * (1 - 0.29 * coast) * running
    const rate = rpm * (1 + 0.0014 * Math.sin(7 * t) + 0.0009 * Math.sin(12.4 * t))
    const layers: [string, number][] = [['idle', Math.sqrt(1 - low)], ['valves', (0.151 - 0.084 * low) * (1 - 0.72 * mid)], ['low', Math.sqrt(low * (1 - mid)) * 0.92],
      ['cruise', Math.sqrt(mid) * (0.71 - 0.29 * load - 0.34 * high) * (1 - 0.56 * coast)], ['pulling', Math.sqrt(mid * (1 - high)) * (0.55 + 0.22 * load)],
      ['high', Math.sqrt(high) * 0.96], ['inlet', (0.1 * mid + 0.62 * load) * smooth(875, 2150, rpm)], ['coast', coast * 0.85]]
    const all: Record<string, number[]> = cuts
    // A mono voice goes to both sides as it is.
    layers.forEach(([name, gain], i) => voice(1 + i, list.names.indexOf(name), EXHAUST, 1, gain * base, 0, rate / all[name]![2]!))
    bus(EXHAUST, mix(0.86, 1.18, out), r.tunnel * 0.42, [[HIGH, 31, -3, 0], [SHELF, 530, 0, -8.5 * (1 - out)], [LOW, 2150 + 6050 * out + 1570 * load, -3, 0]])
    bus(LINKAGE, v.cockpit ? 1 : 0.32, 0, [])
    // Tyres, the gears' teeth, and what the air and the water do (`scenery` of audio.js).
    const outside = v.cockpit ? 0.36 : 1, wind = 1 + 0.187 * Math.sin(t * 0.41) + 0.045 * Math.sin(t * 2.86)
    const rubber = (0.18 + 0.11 * out + 0.17 * v.brake + 0.19 * r.falls) * speed ** 0.92 / 0.82, tone = 1380 + 2100 * out + 710 * speed
    voice(10, ROAD, OUTSIDE, 1, rubber, -0.71, 0.37 + 0.63 * speed, 0, LOW, tone, -3)
    voice(11, ROAD, OUTSIDE, 1, rubber, 0.71, 0.39 + 0.615 * speed, 4.297, LOW, tone, -3)
    const teeth = inputTeeth[v.gear]!
    if (teeth) voice(12, NOISE, OUTSIDE, 1, (0.025 + 0.11 * load + 0.04 * coast) * v.clutch * clamp(speed * 2) * (1 - 0.52 * out) / 0.82, 0, 1, 2.62, BAND, Math.max(90, shaftRPM(v.gear, v.speed) * teeth / 60), 32)
    voice(13, NOISE, OUTSIDE, 1, (0.009 + 0.039 * speed ** 1.7) * outside * wind * (1 - r.tunnel * 0.81), 0, 1, 0.6, BAND, 841 + 351 * speed, 0.52)
    voice(14, NOISE, OUTSIDE, 1, (0.016 + 0.113 * speed ** 1.66) * wind * outside * (1 - r.tunnel * 0.78), 0, 1, 4.21, BAND, 90 + speed * 128, 0.89)
    const distance = r.cataract ? r.cataract.s - r.d : 200, spray = 1 / (1 + (distance / 19) ** 2)
    const roar = r.crossing ? smooth(85, 4, Math.max(r.crossing.from - r.d, r.d - r.crossing.to)) : 0
    voice(15, NOISE, OUTSIDE, 1, (roar * 0.128 + spray * 0.267) * outside, clamp(-0.73 * spray + (r.crossing?.flow || 0) * 0.22 * roar, -1, 1), 1, 3.2, BAND, 497 + spray * 601 + roar * 440, 0.36)
    voice(16, NOISE, OUTSIDE, 1, (spray * 0.083 + roar * 0.028) * outside, -0.72 * spray, 1, 0.58, BAND, 2600, 0.64)
    voice(17, NOISE, OUTSIDE, 1, (r.coast * 0.096 + r.lake * 0.033) * outside * (0.78 + 0.22 * Math.sin(t * 1.36)), 0.72 * r.lake - 0.72 * r.coast, 1, 2, BAND, 340, 0.64)
    bus(OUTSIDE, 0.82, 0, [])
    for (const h of hits) {
      if (h.wait > 0) { h.wait -= dt; if (h.wait > 0) continue }
      h.left -= dt
      voice(h.id, h.sound, h.bus, 0, h.gain, h.bus === LINKAGE ? 0.18 : 0, h.rate, h.from)
    }
    hits = hits.filter((h) => h.left > -0.1)
    // The radio: one song into the next.
    const length = list.seconds[SONGS + song]!
    played += dt
    if (played > length - 5.8) tune(1)
    voice(20 + song, SONGS + song, RADIO, 0, 1, 0, 1, played)
    bus(RADIO, 0.55 * 0.692, 0, [[HIGH, 49, -3, 0], [LOW, 17000, -3, 0]])
  }
  host.submit(32, frame, 1)
  host.submit(33, voices, count)
}
