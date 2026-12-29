// Web Audio for a console. The game builds its graph as in a browser; here each playing source becomes a voice of the
// console's mixer (console/ps3/native/voices.h), with the gains, the pan and the filter that its way to the speaker has.
//
// Where a way has more than one filter, those are the mixer's: one of its four buses, up to three filters and a delayed copy.
// That is exact while what is before the first filter that several sources share is gains and pans, as it is in a mixing
// desk. A WaveShaper is taken for how steep it is in its middle: the mixer bends what is too loud by itself.
import list from '@baked/sounds.json'
import * as host from './host.ts'

type Kind = 'sink' | 'gain' | 'filter' | 'pan' | 'delay' | 'shape' | 'source'
const RATE = 48000

export class AudioParam {
  private from: number; private since = 0; private to: number; private tau = 0
  private later: { kind: 'set' | 'line' | 'near'; value: number; time: number; tau: number }[] = []
  readonly defaultValue: number
  private clock: BaseAudioContext
  constructor(clock: BaseAudioContext, value: number) { this.clock = clock; this.from = this.to = this.defaultValue = value }
  at(t: number): number {
    while (this.later.length) {
      const e = this.later[0]!
      if (e.kind === 'line') {
        if (t < e.time) return this.from + (e.value - this.from) * Math.max(0, (t - this.since) / Math.max(1e-6, e.time - this.since))
        this.hold(e.value, e.time)
      } else {
        if (t < e.time) break
        if (e.kind === 'set') this.hold(e.value, e.time)
        else this.aim(e.value, e.time, e.tau)
      }
      this.later.shift()
    }
    return this.tau > 0 ? this.to + (this.from - this.to) * Math.exp(-Math.max(0, t - this.since) / this.tau) : this.to
  }
  private hold(value: number, t: number) { this.from = this.to = value; this.since = t; this.tau = 0 }
  private aim(value: number, t: number, tau: number) { this.from = this.now(t); this.to = value; this.since = t; this.tau = tau }
  private now(t: number) { return this.tau > 0 ? this.to + (this.from - this.to) * Math.exp(-Math.max(0, t - this.since) / this.tau) : this.to }
  get value() { return this.at(this.clock.currentTime) }
  set value(v: number) { this.later.length = 0; this.hold(v, this.clock.currentTime) }
  setValueAtTime(value: number, time: number) { return this.add('set', value, time, 0) }
  linearRampToValueAtTime(value: number, time: number) {
    if (!this.later.length) this.hold(this.value, Math.min(time, Math.max(this.since, this.clock.currentTime)))
    return this.add('line', value, time, 0)
  }
  setTargetAtTime(value: number, time: number, tau: number) {
    // Every frame says this of most of them.
    if (!this.later.length && time <= this.clock.currentTime + 1e-6) { this.aim(value, Math.max(time, this.since), tau); return this }
    return this.add('near', value, time, tau)
  }
  cancelScheduledValues(time: number) { this.later = this.later.filter((e) => e.time < time); return this }
  cancelAndHoldAtTime(time: number) {
    const v = this.at(time)
    this.cancelScheduledValues(time)
    if (!this.later.length) this.hold(v, time)
    return this
  }
  private add(kind: 'set' | 'line' | 'near', value: number, time: number, tau: number) {
    let i = this.later.length
    while (i && this.later[i - 1]!.time > time) i--
    this.later.splice(i, 0, { kind, value, time, tau })
    return this
  }
}

export class AudioNode {
  readonly out: AudioNode[] = []
  readonly context: BaseAudioContext
  readonly is: Kind
  constructor(context: BaseAudioContext, is: Kind) { this.context = context; this.is = is }
  connect(to: AudioNode) { if (!this.out.includes(to)) { this.out.push(to); this.context.changed++ } return to }
  disconnect() { this.out.length = 0; this.context.changed++ }
}
class GainNode extends AudioNode {
  readonly gain: AudioParam
  constructor(c: BaseAudioContext) { super(c, 'gain'); this.gain = new AudioParam(c, 1) }
}
class BiquadFilterNode extends AudioNode {
  type = 'lowpass'
  readonly frequency: AudioParam; readonly Q: AudioParam; readonly gain: AudioParam
  constructor(c: BaseAudioContext) { super(c, 'filter'); this.frequency = new AudioParam(c, 350); this.Q = new AudioParam(c, 1); this.gain = new AudioParam(c, 0) }
}
class StereoPannerNode extends AudioNode {
  readonly pan: AudioParam
  constructor(c: BaseAudioContext) { super(c, 'pan'); this.pan = new AudioParam(c, 0) }
}
class DelayNode extends AudioNode {
  readonly delayTime: AudioParam
  constructor(c: BaseAudioContext) { super(c, 'delay'); this.delayTime = new AudioParam(c, 0) }
}
class WaveShaperNode extends AudioNode {
  curve: Float32Array | null = null
  constructor(c: BaseAudioContext) { super(c, 'shape') }
  steep() {
    const f = this.curve, n = f ? f.length : 0
    return n < 3 ? 1 : (f![(n >> 1) + 1]! - f![(n >> 1) - 1]!) * (n - 1) / 4
  }
}

const names = list.names as string[]
let made = names.length
export class AudioBuffer {
  readonly numberOfChannels: number; readonly length: number; readonly sampleRate: number
  private data: Float32Array[] | null = null
  /** Its number in the mixer, or -1. */
  private known = -1
  private from: string | undefined
  constructor(channels: number, length: number, rate: number, known = -1, from?: string) {
    this.numberOfChannels = channels; this.length = length; this.sampleRate = rate; this.known = known; this.from = from
  }
  get duration() { return this.length / this.sampleRate }
  private channels() {
    if (this.data) return this.data
    if (this.known >= 0) throw new Error('the samples of a recording that plays are the mixer\'s')
    this.data = Array.from({ length: this.numberOfChannels }, () => new Float32Array(this.length))
    if (this.from) {
      const all = new Int16Array(host.needed(this.from)), n = this.numberOfChannels
      this.data.forEach((d, c) => { for (let i = 0; i < d.length; i++) d[i] = all[i * n + c]! / 32768 })
    }
    return this.data
  }
  getChannelData(c: number) { return this.channels()[c]! }
  copyToChannel(source: Float32Array, c: number, at = 0) { this.channels()[c]!.set(source, at) }
  copyFromChannel(to: Float32Array, c: number, at = 0) { to.set(this.channels()[c]!.subarray(at, at + to.length)) }
  /** Its number, for the mixer, which gets the samples when it is first asked to play them. They are not kept here. */
  number() {
    if (this.known < 0) {
      const d = this.channels(), n = d.length, all = new Int16Array(this.length * n)
      for (let c = 0; c < n; c++) { const from = d[c]!; for (let i = 0; i < from.length; i++) all[i * n + c] = Math.max(-1, Math.min(1, from[i]!)) * 32767 }
      this.known = made++
      host.submit(host.RECORDING, Float32Array.of(this.known, this.sampleRate, n, this.length), 0)
      host.submit(host.RECORDING, all, 1)
      this.data = null
    }
    return this.known
  }
}

let serial = 1
/** Gains, pans and filters on one way to the speaker, in their order. */
interface Way { gains: AudioParam[]; after: AudioParam[]; pans: AudioParam[]; filters: BiquadFilterNode[]; delay: DelayNode | null; steep: number }
class AudioBufferSourceNode extends AudioNode {
  buffer: AudioBuffer | null = null
  loop = false
  readonly playbackRate: AudioParam
  onended: (() => void) | null = null
  readonly id = serial++
  begins = Infinity; ends = Infinity; position = 0
  /** Its ways, while the graph is as it was. */
  ways: Way[] = []; seen = -1
  constructor(c: BaseAudioContext) { super(c, 'source'); this.playbackRate = new AudioParam(c, 1) }
  start(when = 0, offset = 0, duration = Infinity) {
    const now = this.context.currentTime
    this.begins = Math.max(when, now)
    this.position = offset
    this.long = duration
    this.context.sources.push(this)
  }
  /** Seconds of the recording that are left to play. */
  long = Infinity
  stop(when = 0) { this.ends = Math.max(when, this.context.currentTime) }
}

function follow(node: AudioNode, way: Way, into: Way[]) {
  for (const next of node.out) {
    const w: Way = { gains: way.gains.slice(), after: way.after.slice(), pans: way.pans.slice(), filters: way.filters.slice(), delay: way.delay, steep: way.steep }
    if (next.is === 'gain') (w.filters.length ? w.after : w.gains).push((next as GainNode).gain)
    else if (next.is === 'pan') w.pans.push((next as StereoPannerNode).pan)
    else if (next.is === 'shape') w.steep *= (next as WaveShaperNode).steep()
    else if (next.is === 'delay') w.delay = next as DelayNode
    // What comes back is dull already, and gets no filter of its own.
    else if (next.is === 'filter' && !w.delay) w.filters.push(next as BiquadFilterNode)
    if (next.is === 'sink') into.push(w)
    else follow(next, w, into)
  }
}

const BUSES = 4, VOICES = 48, FILTERS = 3, frame = new Float32Array(4 + BUSES * 16), voices = new Float32Array(VOICES * 12)
const TYPES: Record<string, number> = { lowpass: 1, highpass: 2, bandpass: 3, highshelf: 4 }
const product = (list: AudioParam[], t: number) => { let g = 1; for (const p of list) g *= p.at(t); return g }

export class BaseAudioContext {
  currentTime = 0
  readonly sampleRate = RATE
  readonly baseLatency = 0.01
  state = 'suspended'
  changed = 0
  readonly sources: AudioBufferSourceNode[] = []
  readonly destination: AudioNode
  constructor() { this.destination = new AudioNode(this, 'sink'); contexts.push(this) }
  createGain() { return new GainNode(this) }
  createBiquadFilter() { return new BiquadFilterNode(this) }
  createStereoPanner() { return new StereoPannerNode(this) }
  createDelay(_most = 1) { return new DelayNode(this) }
  createWaveShaper() { return new WaveShaperNode(this) }
  createBufferSource() { return new AudioBufferSourceNode(this) }
  createBuffer(channels: number, length: number, rate: number) { return new AudioBuffer(channels, length, rate) }
  /** The game's files were decoded before: what page.ts hands out for one of them says which it is. */
  async decodeAudioData(bytes: ArrayBuffer): Promise<AudioBuffer> {
    const i = new Int32Array(bytes)[1]!
    const [rate, channels, length, packed] = list.shape[i] as [number, number, number, number]
    return packed ? new AudioBuffer(channels, length, rate, i) : new AudioBuffer(channels, length, rate, -1, `recording${i}.bin`)
  }
  async resume() { this.state = 'running' }
  async suspend() { this.state = 'suspended' }
  async close() { this.state = 'closed' }

  /** What is heard for the next `dt` seconds. */
  play(dt: number) {
    frame.fill(0)
    let count = 0
    if (this.state === 'running') {
      const t = this.currentTime += dt, firsts: (BiquadFilterNode | null)[] = [null]
      frame[0] = 1
      frame[4] = 1
      for (const s of this.sources.slice()) {
        if (t < s.begins || !s.buffer) continue
        const rate = s.playbackRate.at(t), length = s.buffer.duration
        const over = t >= s.ends || !s.loop && (s.position >= length || s.long <= 0)
        if (over) {
          this.sources.splice(this.sources.indexOf(s), 1)
          s.onended?.()
          continue
        }
        if (s.seen !== this.changed) {
          s.seen = this.changed
          s.ways = []
          follow(s, { gains: [], after: [], pans: [], filters: [], delay: null, steep: 1 }, s.ways)
        }
        for (const w of s.ways) {
          if (count === VOICES || w.delay) continue
          const many = w.filters.length > 1, f = many ? null : w.filters[0] ?? null
          let b = 0
          if (many) {
            b = firsts.indexOf(w.filters[0]!)
            if (b < 0) {
              if (firsts.length === BUSES) continue
              b = firsts.push(w.filters[0]!) - 1
              this.desk(b, w, s.ways, t)
            }
          }
          const gain = product(w.gains, t) * (many ? 1 : product(w.after, t) * w.steep), o = count++ * 12
          let left = gain, right = gain
          for (const p of w.pans) {
            const x = Math.max(-1, Math.min(1, p.at(t)))
            if (s.buffer.numberOfChannels < 2) {
              const a = (x + 1) * Math.PI / 4
              left *= Math.cos(a)
              right *= Math.sin(a)
            } else {
              // Of one side, which has nothing to do with the other, a part goes over: as loud as both together.
              const a = Math.abs(x) * Math.PI / 2, near = Math.sqrt(1 + Math.sin(a) ** 2), far = Math.cos(a)
              left *= x > 0 ? far : near
              right *= x > 0 ? near : far
            }
          }
          voices[o] = s.id
          voices[o + 1] = s.buffer.number()
          voices[o + 2] = b
          voices[o + 3] = s.loop ? 1 : 0
          voices[o + 4] = left
          voices[o + 5] = right
          voices[o + 6] = rate
          voices[o + 7] = s.position
          filter(voices, o + 8, f, t)
        }
        s.position += rate * dt
        s.long -= rate * dt
        if (s.loop) s.position %= length
      }
    }
    host.submit(host.SOUND, frame, 1)
    host.submit(host.VOICES, voices, count)
  }
  private desk(b: number, w: Way, all: Way[], t: number) {
    const o = 4 + b * 16, gain = product(w.after, t) * w.steep, echo = all.find((e) => e.delay && e.filters[0] === w.filters[0])
    frame[o] = gain
    if (echo) {
      // The mixer takes it after the gain of what is heard at once.
      const back = product(echo.after, t) * echo.steep
      frame[o + 1] = gain > 1e-6 ? back / gain : 0
      frame[o + 2] = echo.delay!.delayTime.at(t)
    }
    for (let k = 0; k < Math.min(FILTERS, w.filters.length); k++) filter(frame, o + 4 + k * 4, w.filters[k]!, t)
  }
}
function filter(to: Float32Array, o: number, f: BiquadFilterNode | null, t: number) {
  to[o] = f ? TYPES[f.type] ?? 0 : 0
  to[o + 1] = f ? f.frequency.at(t) : 0
  to[o + 2] = f ? f.Q.at(t) : 0
  to[o + 3] = f ? f.gain.at(t) : 0
}
const contexts: BaseAudioContext[] = []
export class AudioContext extends BaseAudioContext { constructor(_options?: unknown) { super() } }
/** One is heard at a time. */
export function hear(dt: number) { contexts[contexts.length - 1]?.play(dt) }
/** What stands for a file of sound that was decoded before, or null. */
export function recording(path: string): ArrayBuffer | null {
  const i = names.indexOf(path)
  return i < 0 ? null : Int32Array.of(0x534f554e, i).buffer
}
