// What of a browser the game asks for while it sets its world up, in Node.
import './self.js'
import fs from 'node:fs'
import { any } from './any.js'
import * as worker from './worker.js'
const PUBLIC = __PUBLIC__
globalThis.window = globalThis; globalThis.location = { search: '', href: 'http://x/' }; globalThis.innerWidth = 1280; globalThis.innerHeight = 720; globalThis.devicePixelRatio = 1
globalThis.addEventListener ??= () => {}; globalThis.matchMedia = () => ({ matches: false, addEventListener() {} })
const canvas = () => { const c = { width: 1, height: 1, style: {}, addEventListener() {}, getContext: () => any }; return c }
globalThis.document = { createElement: canvas, createElementNS: (_, n) => n === 'img' ? new Image() : canvas(), addEventListener() {}, querySelector: () => null, head: any, body: any, hidden: false, fonts: { load: async () => [], ready: Promise.resolve() } }
Object.defineProperty(globalThis, 'navigator', { value: { gpu: any, userAgent: 'Macintosh', maxTouchPoints: 0, getGamepads: () => [] }, configurable: true })
for (const n of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage', 'GPUMapMode', 'GPUColorWrite']) globalThis[n] = any
globalThis.OffscreenCanvas = class { constructor(w, h) { this.width = w; this.height = h } getContext() { return any } }
globalThis.createImageBitmap = async () => ({ __proto__: null, width: 1024, height: 1024, close() {} }); globalThis.self = globalThis
globalThis.fetch = async (u) => { if (String(u.url ?? u).startsWith('blob:')) return new Response(new Uint8Array(4)); const p = PUBLIC + String(u).replace(/^https?:\/\/[^/]*/, '').replace(/^.*?((models|textures|terrain|sound|fonts)\/)/, '$1').replace(/\?.*/, ''); try { const b = fs.readFileSync(p); return new Response(b, { headers: { 'content-length': String(b.length) } }) } catch { console.log('no', u); return new Response(null, { status: 404 }) } }
globalThis.Worker = class { constructor() { worker.start((data) => setTimeout(() => this.onmessage?.({ data }))) } postMessage(data) { worker.tell(data) } terminate() {} addEventListener() {} }
globalThis.XMLHttpRequest = class { open(m, u) { this.u = u } setRequestHeader() {} abort() {} getResponseHeader() { return 'application/octet-stream' } send() { const b = fs.readFileSync(PUBLIC + this.u.replace(/^\//, '')); this.response = b.buffer.slice(b.byteOffset, b.byteOffset + b.length); this.status = 200; setTimeout(() => { this.onload?.(); this.onloadend?.() }) } }
URL.createObjectURL = () => 'blob:x'; URL.revokeObjectURL = () => {}
globalThis.Image = class { width = 1024; height = 1024; addEventListener(n, f) { if (n === 'load') setTimeout(() => f.call(this)) } removeEventListener() {} set src(v) {} }
globalThis.Path2D = class { constructor() { return any } }
