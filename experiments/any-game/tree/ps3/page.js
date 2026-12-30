// What of a browser Longway asks for while it sets up and goes, on a console with files but no GPU. Injected by build.mjs.
import * as host from 'node:wasi'
import { any } from '../any.js'
const now = () => globalThis.performance.now()
host.log('first word')
let timers = [], ids = 0
export const setTimeout = (fn, ms = 0) => { timers.push({ id: ++ids, at: now() + ms, fn }); return ids }
export const clearTimeout = (id) => { timers = timers.filter((t) => t.id !== id) }
export function pump() { const t = now(), due = timers.filter((x) => x.at <= t); if (due.length) { timers = timers.filter((x) => x.at > t); for (const d of due) d.fn() } }
export const read = (name) => { const n = host.size(name); if (n < 0) return null; const b = new ArrayBuffer(n); host.load(name, new Uint8Array(b)); return b }
class Target { l = {}; addEventListener(n, f) { (this.l[n] ??= []).push(f) } removeEventListener(n, f) { this.l[n] = (this.l[n] ?? []).filter((x) => x !== f) } dispatchEvent(e) { for (const f of (this.l[e.type] ?? []).slice()) f.call(this, e); return true } }
export class AbortSignal extends Target { aborted = false; throwIfAborted() { if (this.aborted) throw new Error('aborted') } static any(l) { return l[0] } }
export class AbortController { signal = new AbortSignal(); abort() { this.signal.aborted = true; this.signal.dispatchEvent({ type: 'abort' }) } }
export class ProgressEvent { constructor(t) { this.type = t } }
export { ProgressEvent as CustomEvent, ProgressEvent as Event }
export class Blob { constructor(parts, o) { const p = parts?.[0]; this.b = p instanceof ArrayBuffer ? p : p?.buffer ?? new ArrayBuffer(4); this.type = o?.type ?? ''; this.size = this.b.byteLength } async arrayBuffer() { return this.b } stream() { return { pipeThrough: () => this } } }
export class Response { constructor(b) { this.b = b; this.status = 200; this.ok = true } async arrayBuffer() { return this.b instanceof ArrayBuffer ? this.b : this.b.b } async blob() { return new Blob([this.b]) } }
export class DecompressionStream {}
export class Request { constructor(u) { this.url = u } }
export class Headers {}
export class DOMParser {}
export class ReadableStream {}
export class TextDecoder { decode(b) { const u = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength); let s = ''; for (let i = 0; i < u.length; i += 4096) s += String.fromCharCode.apply(null, u.subarray(i, i + 4096)); return s } }
export const atob = (s) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'; let o = '', v = 0, n = 0; for (const c of s) { const i = A.indexOf(c); if (i < 0) break; v = v << 6 | i; n += 6; if (n >= 8) { n -= 8; o += String.fromCharCode(v >> n & 255) } } return o }
export class URL { constructor(u) { this.href = String(u) } toString() { return this.href } static createObjectURL() { return 'blob:x' } static revokeObjectURL() {} }
export class URLSearchParams { has() { return false } get() { return null } }
export class Image extends Target { width = 1024; height = 1024; set src(v) { setTimeout(() => this.dispatchEvent({ type: 'load' })) } }
export class XMLHttpRequest { open(m, u) { this.u = u } setRequestHeader() {} abort() {} getResponseHeader() { return 'application/octet-stream' } send() { const n = this.u.replace(/^.*?((models|textures|terrain|sound|fonts)\/)/, '$1').replace('/', '_'); this.response = read(n) ?? new ArrayBuffer(4); this.status = 200; setTimeout(() => { this.onload?.(); this.onloadend?.() }) } }
export const fetch = async (u) => new Response(read(String(u.url ?? u)) ?? new ArrayBuffer(4))
export const createImageBitmap = async () => ({ width: 1024, height: 1024, close() {} })
export class OffscreenCanvas { constructor(w, h) { this.width = w; this.height = h } getContext() { return any } }
export const Path2D = any, GPUBufferUsage = any, GPUTextureUsage = any, GPUShaderStage = any, GPUMapMode = any, GPUColorWrite = any
export class HTMLImageElement {} export class HTMLCanvasElement {} export class ImageBitmap {} export class HTMLVideoElement {} export class VideoFrame {} export class ImageData {}
const canvas = () => ({ width: 1, height: 1, style: {}, addEventListener() {}, getContext: () => any })
export const document = { createElement: canvas, createElementNS: (_, n) => n === 'img' ? new Image() : canvas(), addEventListener() {}, querySelector: () => null, hidden: false, fonts: { load: async () => [], ready: Promise.resolve() } }
export const navigator = { gpu: any, userAgent: 'Macintosh', maxTouchPoints: 0, getGamepads: () => [] }
export const location = { search: '', href: 'http://x/' }
export const matchMedia = () => ({ matches: false, addEventListener() {} })
export const caches = undefined
export const console = { log: (...a) => host.log(a.map(String).join(' ')), warn: (...a) => host.log('warn ' + a.map(String).join(' ')), error: (...a) => { const g = a.find((x) => x?.attributes?.position); if (g) { const P = g.attributes.position, l = P.array; let k = 0; while (k < l.length && l[k] === l[k]) k++; host.log('geometry ' + g.type + ' ' + P.count + ' ' + l.constructor.name + ' of ' + l.length + ' first NaN ' + k + ' : ' + l[0] + ' ' + l[1] + ' ' + l[2] + ' ; ' + Object.keys(g.attributes).join()) } return host.log('error ' + a.map((x) => x?.stack ?? String(x)).join(' ')) }, info() {}, debug() {} }
/** A value with arrays, as record.js wrote it. */
export function told(name) { const b = read(name); if (!b) return null; const size = new Uint32Array(b, 0, 1)[0], head = new Uint8Array(b, 4, size); const text = new TextDecoder().decode(head), T = { Float32Array, Float64Array, Uint32Array, Uint16Array, Uint8Array, Int32Array, Int16Array, Int8Array }; const from = 4 + size; const get = (v) => { if (Array.isArray(v)) return v.map(get); if (v && typeof v === 'object') { if (v.$) { const A = T[v.$.t]; return new A(b, from + v.$.at, v.$.n).slice() } const o = {}; for (const k in v) o[k] = get(v[k]); return o } return v }; return get(JSON.parse(text)) }
/** The tiles' worker: its answers were recorded where they are known. */
export const tiles = { told: 0, ms: 0, missing: [] }
export class Worker { constructor() {} postMessage(d) { const k = typeof d === 'number' ? 't' + d : d.delta ? '' : 'w' + d.water + '_' + d.lap; if (!k) return; const t = now(), data = told(k); tiles.ms += now() - t; if (!data) { tiles.missing.push(k); return } tiles.told++; setTimeout(() => this.onmessage?.({ data })) } terminate() {} addEventListener() {} }
export const window = { location, innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1, addEventListener() {}, removeEventListener() {}, matchMedia }
export const innerWidth = 1280, innerHeight = 720, devicePixelRatio = 1
export const addEventListener = () => {}
export const self = { URL, addEventListener() {}, location }
