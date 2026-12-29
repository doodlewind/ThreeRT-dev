// As much of a browser's page as a game's own controls and sounds ask for. The bundler puts these where a module says
// `window`, `navigator`, `XMLHttpRequest` and the like (../bundle.ts).
import * as host from './host.ts'
import { recording } from './sound.ts'
export { AudioContext } from './sound.ts'

type Listener = (event: any) => void
class Target {
  private all = new Map<string, Listener[]>()
  addEventListener(type: string, fn: Listener, options?: { signal?: AbortSignal }) {
    const list = this.all.get(type) ?? []
    list.push(fn)
    this.all.set(type, list)
    options?.signal?.addEventListener('abort', () => this.removeEventListener(type, fn))
  }
  removeEventListener(type: string, fn: Listener) { this.all.set(type, (this.all.get(type) ?? []).filter((f) => f !== fn)) }
  tell(type: string, event: any = {}) { for (const fn of (this.all.get(type) ?? []).slice()) fn(event) }
}
class AbortSignal extends Target {
  aborted = false
  throwIfAborted() { if (this.aborted) throw new Error('aborted') }
}
export class AbortController {
  readonly signal = new AbortSignal()
  abort() { if (!this.signal.aborted) { this.signal.aborted = true; this.signal.tell('abort') } }
}
const WIDTH = 1280, HEIGHT = 720
export const window: any = Object.assign(new Target(), { innerWidth: WIDTH, innerHeight: HEIGHT, devicePixelRatio: 1 })
export const document: any = Object.assign(new Target(), { hidden: false, activeElement: null })
export const matchMedia = (_query: string) => ({ matches: false })
export const location = { href: 'http://localhost/', search: '' }
/** What a game listens to that has a canvas. */
export const canvas: any = Object.assign(new Target(), { width: WIDTH, height: HEIGHT, setPointerCapture() {}, releasePointerCapture() {} })

// The pad as a browser has it.
const BITS = [0x4000, 0x2000, 0x8000, 0x1000, 0x400, 0x800, 0x100, 0x200, 1, 8, 2, 4, 0x10, 0x40, 0x80, 0x20]
const pad = { connected: true, index: 0, id: 'pad', mapping: 'standard', timestamp: 0, axes: [0, 0, 0, 0], buttons: BITS.map(() => ({ pressed: false, touched: false, value: 0 })) }
export const navigator: any = { userAgent: '', maxTouchPoints: 0, getGamepads: () => [pad] }

// A pad has no pointer: its right stick is a finger that rests in the middle of the picture and drags.
const SLACK = 0.109, REACH = 0.3, FINGER = 1
let dragging = false, clock = 0
function drag(x: number, y: number) {
  const far = Math.hypot(x, y), event = {
    pointerId: FINGER, pointerType: 'mouse', button: 0, shiftKey: false, isPrimary: true, timeStamp: clock * 1000, target: canvas, preventDefault() {},
    clientX: WIDTH / 2 + x * REACH * WIDTH, clientY: HEIGHT / 2 + y * REACH * HEIGHT,
  }
  if (far > SLACK && !dragging) {
    dragging = true
    canvas.tell('pointerdown', { ...event, clientX: WIDTH / 2, clientY: HEIGHT / 2 })
  }
  if (!dragging) return
  if (far > SLACK) canvas.tell('pointermove', event)
  else {
    dragging = false
    canvas.tell('pointerup', event)
  }
}

let timers: { id: number; at: number; every: number; fn: () => void }[] = [], timer = 0
export function setTimeout(fn: () => void, ms = 0) { timers.push({ id: ++timer, at: clock + ms / 1000, every: 0, fn }); return timer }
export function setInterval(fn: () => void, ms = 0) { timers.push({ id: ++timer, at: clock + ms / 1000, every: Math.max(0.001, ms / 1000), fn }); return timer }
export function clearTimeout(id?: number) { timers = timers.filter((t) => t.id !== id) }
export const clearInterval = clearTimeout
export const performance = { now: () => clock * 1000 }

/** Before a frame: what the player holds, and what was to happen by now. */
export function turn(dt: number, bits: number, lx: number, ly: number, rx: number, ry: number) {
  clock += dt
  pad.timestamp = clock * 1000
  pad.axes[0] = lx
  pad.axes[1] = ly
  pad.axes[2] = rx
  pad.axes[3] = ry
  for (let i = 0; i < BITS.length; i++) {
    const b = pad.buttons[i]!, held = (bits & BITS[i]!) !== 0
    b.pressed = b.touched = held
    b.value = held ? 1 : 0
  }
  drag(rx, ry)
  if (timers.some((t) => t.at <= clock)) {
    const due = timers.filter((t) => t.at <= clock)
    timers = timers.filter((t) => t.at > clock || t.every)
    for (const t of due) { if (t.every) t.at = clock + t.every; t.fn() }
  }
}

export class Blob {
  readonly size: number; readonly type: string
  private bytes: ArrayBuffer
  constructor(parts: ArrayBuffer[], options?: { type?: string }) { this.bytes = parts[0]!; this.size = this.bytes.byteLength; this.type = options?.type ?? '' }
  async arrayBuffer() { return this.bytes }
}
/** Files beside the program: sounds, which are there as recordings, and others as they are. */
export class XMLHttpRequest {
  status = 0
  response: ArrayBuffer | null = null
  responseType = ''
  onload: (() => void) | null = null; onloadstart: (() => void) | null = null; onloadend: (() => void) | null = null
  onerror: (() => void) | null = null; onabort: (() => void) | null = null; onprogress: ((e: { loaded: number }) => void) | null = null
  private path = ''
  open(_method: string, url: string) { this.path = url.replace(/^\//, '').replace(/\?.*$/, '') }
  getResponseHeader(_name: string) { return 'application/binary' }
  abort() {}
  send() {
    this.onloadstart?.()
    this.response = recording(this.path) ?? host.file(this.path)
    this.status = this.response ? 200 : 404
    Promise.resolve().then(() => { this.onload?.(); this.onloadend?.() })
  }
}
// What a game says beside those. The compiler has all of them, each with a good part of Node behind it.
export class URL {
  readonly href: string; readonly pathname: string; readonly search: string
  constructor(path: string, base = '') {
    const [, host, own] = /^(\w+:\/\/[^/]*)?([^]*)$/.exec(path)!, from = /^(\w+:\/\/[^/]*)?([^?]*\/)?/.exec(base)!
    const full = host || own!.startsWith('/') ? own! : (from[2] ?? '/') + own!, cut = full.indexOf('?')
    this.pathname = cut < 0 ? full : full.slice(0, cut)
    this.search = cut < 0 ? '' : full.slice(cut)
    this.href = (host ?? from[1] ?? '') + full
  }
  toString() { return this.href }
}
export class Response {
  readonly ok = true; readonly status = 200
  private body: Blob
  constructor(body: Blob) { this.body = body }
  async blob() { return this.body }
  arrayBuffer() { return this.body.arrayBuffer() }
}
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
export function atob(text: string) {
  let bits = 0, held = 0, out = ''
  for (const c of text) {
    const v = LETTERS.indexOf(c)
    if (v < 0) continue
    held = held << 6 | v
    if ((bits += 6) >= 8) out += String.fromCharCode(held >> (bits -= 8) & 255)
  }
  return out
}
/** `Math.sign`: see `respelt` in ../unused.ts. */
export const signOf = (x: number) => x > 0 ? 1 : x < 0 ? -1 : x
