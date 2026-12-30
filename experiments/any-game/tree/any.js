// Something that takes every call: a GPU, a node of a shader. Whoever reads a number gets 1.
const plenty = new Proxy({}, { get: () => 1e9 })
const soon = () => Promise.resolve(null)
// What WebGPU says later, or not at all.
const web = { __proto__: null, limits: plenty, lost: new Promise(() => {}), mapAsync: soon, onSubmittedWorkDone: soon, popErrorScope: soon, getCompilationInfo: async () => ({ messages: [] }), createRenderPipelineAsync: async () => any, createComputePipelineAsync: async () => any, createBuffer: (d) => sized({ size: d.size, getMappedRange: (a, n) => new ArrayBuffer(n ?? d.size) }), createTexture: (d) => sized({ width: d.size?.width ?? d.size?.[0] ?? 1, height: d.size?.height ?? d.size?.[1] ?? 1 }), requestDevice: async () => any, requestAdapter: async () => any, getMappedRange: () => new ArrayBuffer(1 << 20) }
const base = function () {}
export const any = new Proxy(base, { get(t, k) { if (k === Symbol.toPrimitive) return () => 1; if (k === 'then' || k === Symbol.iterator || k === Symbol.asyncIterator || k === 'toJSON') return undefined; if (k === 'length' || k === 'size') return 0; if (k in web) return web[k]; return any }, set() { return true }, apply() { return any }, construct() { return any }, has() { return true }, deleteProperty() { return true }, defineProperty() { return true } })
/** The same, but it keeps the value that somebody gives it. */
export const holds = (value) => { const own = { value }; return new Proxy(base, { get(t, k) { return k === 'value' ? own.value : k === 'isNode' ? true : node[k] }, set(t, k, v) { if (k === 'value') own.value = v; return true }, apply() { return node } }) }
/** A node of a shader: every word of TSL is a method or a part of it. */
export const node = new Proxy(function () {}, { get(t, k) { if (k === Symbol.toPrimitive) return () => 1; if (k === 'then' || k === Symbol.iterator || k === 'toJSON') return undefined; if (k === 'isNode') return true; if (k === 'value') return 0; return node }, set() { return true }, apply() { return node }, construct() { return node }, has() { return true } })
const sized = (own) => new Proxy(function () {}, { get(t, k) { return k in own ? own[k] : any[k] }, set() { return true }, apply() { return any } })
