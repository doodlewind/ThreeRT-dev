// Watches WebGPU from outside a page: which programs draw, what they read, and what of that changes while it runs.
(() => {
  const G = window.__watch = { on: false, frame: 0, modules: [], pipelines: [], computes: [], buffers: [], textures: [], draws: new Map(), passes: new Map(), codes: new Map(), errors: [] }
  const id = new WeakMap(), of = (o) => id.get(o)
  const wrap = (proto, name, f) => { const own = proto[name]; if (own) proto[name] = function (...a) { return f.call(this, own, a) } }
  const module = (d) => { let n = G.codes.get(d.code); if (n === undefined) { n = G.modules.length; G.codes.set(d.code, n); G.modules.push({ label: d.label, code: d.code }) } return n }
  const nativeSet = GPURenderPassEncoder.prototype.setBindGroup, nativeSetC = GPUComputePassEncoder.prototype.setBindGroup
  const made = new WeakMap()
  const D = GPUDevice.prototype, keep = new Map(), again = new Map()
  G.seen = []
  wrap(D, 'createShaderModule', function (own, [d]) {
    const patch = /Three\.js/.test(d.code) && /varyings\.builtinClipSpace = ([^;]+);/.test(d.code)
    const m = own.call(this, patch && window.__move ? { ...d, code: d.code.replace(/varyings\.builtinClipSpace = ([^;]+);/, 'varyings.builtinClipSpace = watchMove * ($1);').replace('// uniforms', '@group( 3 ) @binding( 0 ) var<uniform> watchMove : mat4x4<f32>;\n// uniforms') } : d)
    id.set(m, module(d)); return m
  })
  if (window.__move) {
    const extra = (dev) => G.extra ??= (() => { const layout = GPUDevice.prototype.createBindGroupLayout.call(dev, { label: 'watch', entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: {} }] }), none = GPUDevice.prototype.createBindGroupLayout.call(dev, { label: 'watch', entries: [] })
      const make = (m) => { const b = dev.createBuffer({ label: 'watch', size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }); dev.queue.writeBuffer(b, 0, new Float32Array(m)); return dev.createBindGroup({ label: 'watch', layout, entries: [{ binding: 0, resource: { buffer: b } }] }) }
      return { layout, none, make, empty: dev.createBindGroup({ label: 'watch', layout: none, entries: [] }), still: make([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) } })()
    wrap(D, 'createPipelineLayout', function (own, [d]) { const l = [...d.bindGroupLayouts]; if (l.length < 4) { const x = extra(this); while (l.length < 3) l.push(x.none); l.push(x.layout) } return own.call(this, { ...d, bindGroupLayouts: l }) })
  }
  // Whoever made it may use it again for the next one.
  const plain = (o) => o === null || typeof o !== 'object' ? o : Array.isArray(o) ? o.map(plain) : /^GPU/.test(o.constructor?.name) && !/Descriptor|State|Layout$/.test(o.constructor.name) || o instanceof GPUPipelineLayout ? o : Object.fromEntries(Object.entries(o).map(([k, v]) => [k, plain(v)]))
  const copy = (d) => ({ layout: d.layout, vertex: plain(d.vertex), primitive: plain(d.primitive), depthStencil: plain(d.depthStencil), multisample: plain(d.multisample) })
  const pipe = (d) => ({ id: G.pipelines.length, label: d.label, vertex: { module: of(d.vertex.module), entry: d.vertex.entryPoint, buffers: [...(d.vertex.buffers ?? [])].map((b) => b && ({ step: b.stepMode ?? 'vertex', stride: b.arrayStride, at: [...b.attributes].map((a) => a.shaderLocation) })) },
    fragment: d.fragment && { module: of(d.fragment.module), entry: d.fragment.entryPoint, targets: [...d.fragment.targets].map((t) => t && ({ format: t.format, blend: !!t.blend, mask: t.writeMask })) }, depth: d.depthStencil && { write: d.depthStencil.depthWriteEnabled, compare: d.depthStencil.depthCompare }, samples: d.multisample?.count ?? 1 })
  wrap(D, 'createRenderPipeline', function (own, [d]) { const p = own.call(this, d), r = pipe(d); keep.set(r, copy(d)); G.pipelines.push(r); id.set(p, r); return p })
  wrap(D, 'createRenderPipelineAsync', function (own, [d]) { const r = pipe(d); keep.set(r, copy(d)); G.pipelines.push(r); return own.call(this, d).then((p) => { id.set(p, r); return p }) })
  const comp = (d) => ({ id: G.computes.length, label: d.label, module: of(d.compute.module), runs: 0 })
  wrap(D, 'createComputePipeline', function (own, [d]) { const p = own.call(this, d), r = comp(d); G.computes.push(r); id.set(p, r); return p })
  wrap(D, 'createComputePipelineAsync', function (own, [d]) { const r = comp(d); G.computes.push(r); return own.call(this, d).then((p) => { id.set(p, r); return p }) })
  wrap(D, 'createBuffer', function (own, [d]) {
    const b = own.call(this, d), r = { id: G.buffers.length, label: d.label, size: d.size, usage: d.usage, writes: 0, gpu: 0 }
    if (d.usage & GPUBufferUsage.UNIFORM && d.size <= 65536) r.shadow = new Uint8Array(d.size)
    G.buffers.push(r); id.set(b, r); return b
  })
  wrap(GPUBuffer.prototype, 'getMappedRange', function (own, a) { const m = own.apply(this, a), r = of(this); if (r?.shadow) (r.mapped ??= []).push([a[0] ?? 0, m]); return m })
  wrap(GPUBuffer.prototype, 'unmap', function (own, a) { const r = of(this); for (const [at, m] of r?.mapped ?? []) r.shadow.set(new Uint8Array(m), at); if (r) r.mapped = undefined; return own.apply(this, a) })
  wrap(D, 'createTexture', function (own, [d]) { const t = own.call(this, d), s = d.size, r = { id: G.textures.length, label: d.label, format: d.format, size: Array.isArray(s) ? [...s] : [s.width, s.height ?? 1, s.depthOrArrayLayers ?? 1], usage: d.usage, drawn: 0, writes: 0, gpu: 0 }; G.textures.push(r); id.set(t, r); return t })
  wrap(GPUTexture.prototype, 'createView', function (own, a) { const v = own.apply(this, a); id.set(v, of(this)); return v })
  wrap(D, 'createBindGroupLayout', function (own, [d]) { const l = own.call(this, d); id.set(l, [...d.entries].map((e) => ({ binding: e.binding, kind: e.buffer ? e.buffer.type ?? 'uniform' : e.storageTexture ? 'storage-texture' : e.sampler ? 'sampler' : 'texture', write: e.buffer?.type === 'storage' || !!e.storageTexture }))); return l })
  wrap(D, 'createBindGroup', function (own, [d]) {
    const g = own.call(this, d), kinds = of(d.layout); if (window.__move) made.set(g, { layout: d.layout, entries: [...d.entries] })
    id.set(g, [...d.entries].map((e) => { const r = e.resource, k = kinds?.find((x) => x.binding === e.binding), buffer = r instanceof GPUBuffer ? r : r?.buffer
      return { binding: e.binding, kind: k?.kind, write: k?.write, buffer: buffer && of(buffer), offset: r?.offset ?? 0, size: r?.size, texture: !buffer && !(r instanceof GPUSampler) ? of(r) : undefined } }))
    return g
  })
  const Q = GPUQueue.prototype
  wrap(Q, 'writeBuffer', function (own, a) {
    const r = of(a[0])
    if (r) { r.writes += G.on; if (r.shadow) { const [, at, data, from = 0, n] = a, view = ArrayBuffer.isView(data), unit = view ? data.BYTES_PER_ELEMENT ?? 1 : 1, bytes = view ? new Uint8Array(data.buffer, data.byteOffset + from * unit, n === undefined ? data.byteLength - from * unit : n * unit) : new Uint8Array(data, from, n); r.shadow.set(bytes, at) } }
    return own.apply(this, a)
  })
  wrap(Q, 'writeTexture', function (own, a) { const r = of(a[0].texture); if (r) r.writes += G.on; return own.apply(this, a) })
  wrap(Q, 'copyExternalImageToTexture', function (own, a) { const r = of(a[1].texture); if (r) r.writes += G.on; return own.apply(this, a) })
  const E = GPUCommandEncoder.prototype
  wrap(E, 'copyBufferToBuffer', function (own, a) { const to = typeof a[1] === 'number' ? of(a[2]) : of(a[1]); if (to) to.gpu += G.on; return own.apply(this, a) })
  wrap(E, 'copyBufferToTexture', function (own, a) { const r = of(a[1].texture); if (r) r.gpu += G.on; return own.apply(this, a) })
  wrap(E, 'copyTextureToTexture', function (own, a) { const r = of(a[1].texture); if (r) r.gpu += G.on; return own.apply(this, a) })
  // Samples that pass, for each draw: so many pixels a program is worth.
  const MOST = 2048
  let device
  wrap(E, 'beginRenderPass', function (own, [d]) {
    const colours = [...(d.colorAttachments ?? [])].filter(Boolean).map((c) => of(c.view)), depth = d.depthStencilAttachment && of(d.depthStencilAttachment.view), mine = false
    const p = { label: d.label, colours, depth, draws: [], groups: [], enc: this }
    if (mine) { p.set = G.device.createQuerySet({ type: 'occlusion', count: MOST }); p.n = 0; d = { ...d, colorAttachments: d.colorAttachments, depthStencilAttachment: d.depthStencilAttachment, label: d.label, timestampWrites: d.timestampWrites, occlusionQuerySet: p.set } }
    if (G.on) for (const t of [...colours, depth]) if (t) t.drawn++
    if (G.want > 0 && depth && d.label !== 'watch' && colours.length && colours.length > 1 && Math.abs(depth.size[0] / depth.size[1] - G.wide / G.high) < 0.02 && !depth.size[2] | depth.size[2] === 1) { p.calls = []; p.view = d.depthStencilAttachment.view }
    const e = own.call(this, d); if (G.extra) { nativeSet.call(e, 2, G.extra.empty); nativeSet.call(e, 3, G.extra.still) } id.set(e, p); (id.get(this) ?? id.set(this, { passes: [] }).get(this)).passes.push(p)
    return e
  })
  wrap(E, 'beginComputePass', function (own, a) { const e = own.apply(this, a); if (G.extra) { nativeSetC.call(e, 2, G.extra.empty); nativeSetC.call(e, 3, G.extra.still) } id.set(e, { groups: [] }); return e })
  const R = GPURenderPassEncoder.prototype, C = GPUComputePassEncoder.prototype
  // Every call of the pass, to do it again with numbers for colours.
  for (const name of ['setVertexBuffer', 'setIndexBuffer', 'setBindGroup', 'setPipeline', 'draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect', 'setViewport', 'setScissorRect', 'setStencilReference'])
    wrap(R, name, function (own, a) { const p = of(this); if (p?.calls) p.calls.push([own, name, name === 'setBindGroup' && a[2] ? [a[0], a[1], [...a[2]]] : a]); return own.apply(this, a) })
  const numbered = (r) => {
    let p = again.get(r)
    if (p) return p
    const d = keep.get(r), writes = d.depthStencil?.depthWriteEnabled
    const m = G.device.createShaderModule({ label: 'watch', code: `@fragment fn main(@builtin(position) p: vec4f) -> @location(0) vec2f { return vec2f(${r.id + 1}, 1 / p.w); }` })
    G.device.pushErrorScope('validation'); p = G.device.createRenderPipeline({ label: 'watch', layout: d.layout, vertex: d.vertex, primitive: d.primitive, depthStencil: { format: d.depthStencil.format, depthWriteEnabled: false, depthCompare: writes ? (window.__cmp ?? 'equal') : d.depthStencil.depthCompare }, fragment: { module: m, entryPoint: 'main', targets: [{ format: 'rg32float' }] } })
    G.device.popErrorScope().then((e) => e && G.errors.push('again ' + r.label + ': ' + e.message.slice(0, 400))); again.set(r, p); return p
  }
  wrap(R, 'end', function (own, a) {
    const p = of(this); own.apply(this, a)
    if (!p?.calls || p.calls.length < 60) return
    const { calls } = p; p.calls = undefined
    const [w, h] = p.depth.size, to = G.device.createTexture({ label: 'watch', size: [w, h], format: 'rg32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    if (window.__move) for (const [k, m] of Object.entries(G.moves)) G.elsewhere(p, calls, w, h, m, k)
    const all = new Set(calls.filter((c) => c[1] === 'setPipeline').map((c) => of(c[2][0])))
    for (const layer of [true, false]) {
      const e = p.enc.beginRenderPass({ label: 'watch', colorAttachments: [{ view: to.createView(), loadOp: layer ? 'clear' : 'load', storeOp: 'store', clearValue: [0, 0, 0, 0] }], depthStencilAttachment: { view: p.view, depthReadOnly: true } })
      let draw = false
      for (const [f, name, args] of calls) {
        if (name === 'setPipeline') { const r = of(args[0]), d = keep.get(r); draw = !!d.depthStencil && !!d.depthStencil.depthWriteEnabled === layer && !(d.multisample?.count > 1); if (draw) f.call(e, numbered(r)) }
        else if (name.startsWith('draw')) { if (draw) f.apply(e, args) }
        else f.apply(e, args)
      }
      id.get(e).skip = true; GPURenderPassEncoder.prototype.end.call(e)
      if (layer) { grab(p.enc, to, w, h, 'solid') } else grab(p.enc, to, w, h, 'all')
    }
  })
  
  const inv = (m) => { // of a 4x4, by columns
    const a = [...Array(4)].map((_, r) => [...Array(8)].map((_, c) => c < 4 ? m[c * 4 + r] : +(c - 4 === r)))
    for (let i = 0; i < 4; i++) { let p = i; for (let r = i; r < 4; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r; [a[i], a[p]] = [a[p], a[i]]; const v = a[i][i]; a[i] = a[i].map((x) => x / v); for (let r = 0; r < 4; r++) if (r !== i) { const k = a[r][i]; a[r] = a[r].map((x, c) => x - k * a[i][c]) } }
    return [...Array(16)].map((_, i) => a[i % 4][4 + (i >> 2)])
  }
  const times = (a, b) => [...Array(16)].map((_, i) => [0, 1, 2, 3].reduce((s, k) => s + a[k * 4 + i % 4] * b[(i >> 2) * 4 + k], 0))
  G.elsewhere = (p, calls, w, h, metres, kind) => {
    const dev = G.device, cache = new Map(), size = [w, h], colour = p.colours.map((t) => dev.createTexture({ label: 'watch', size, format: t.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })), depth = dev.createTexture({ label: 'watch', size, format: p.depth.format, usage: GPUTextureUsage.RENDER_ATTACHMENT })
    let pipe, zero
    // Where three.js has the camera's numbers in this program's own list.
    const where = (pipe) => pipe.camera ??= (() => { const all = {}; for (const st of ['vertex', 'fragment']) { const m = /struct renderStruct \{([^}]*)\}/.exec(G.modules[pipe[st].module].code); if (!m) continue; let at = 0
      for (const [, name, type] of m[1].matchAll(/(\w+) : ([\w<>]+)/g)) { const [size, align] = /mat4x4/.test(type) ? [64, 16] : /mat3x3/.test(type) ? [48, 16] : /vec4/.test(type) ? [16, 16] : /vec3/.test(type) ? [12, 16] : /vec2/.test(type) ? [8, 8] : [4, 4]; at = Math.ceil(at / align) * align; if (name.startsWith('camera')) all[name] = at / 4; at += size } } return all })()
    let P, V
    const other = (g, pipe) => {
      const at = where(pipe), key = JSON.stringify(at); let c = cache.get(g); if (!c) cache.set(g, c = new Map()); if (c.has(key)) return c.get(key)
      const m = made.get(g), first = m?.entries.find((e) => e.binding === 0)?.resource, b = first?.buffer ?? first, r = b && of(b)
      let out = g
      if (r?.shadow && metres && at.cameraViewMatrix !== undefined) {
        const f = new Float32Array(r.shadow.buffer.slice(first.offset ?? 0)); P = [...f.slice(at.cameraProjectionMatrix, at.cameraProjectionMatrix + 16)]; V = [...f.slice(at.cameraViewMatrix, at.cameraViewMatrix + 16)]
        const [aside, on] = metres, go = [0, 1, 2].map((k) => V[k * 4] * aside - V[k * 4 + 2] * on), W = V.slice(); W[12] -= aside; W[14] += on
        const x = f.slice(); x.set(W, at.cameraViewMatrix); if (at.cameraPosition !== undefined) for (let k = 0; k < 3; k++) x[at.cameraPosition + k] += go[k]; if (at.cameraWorldMatrix !== undefined) for (let k = 0; k < 3; k++) x[at.cameraWorldMatrix + 12 + k] += go[k]
        const move = G.extra.make(times(times(P, V), inv(times(P, W))))
        const nb = dev.createBuffer({ label: 'watch', size: r.size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }); dev.queue.writeBuffer(nb, 0, new Uint8Array(x.buffer, 0, r.size))
        out = dev.createBindGroup({ label: 'watch', layout: m.layout, entries: m.entries.map((e) => e.binding === 0 ? { binding: 0, resource: { buffer: nb } } : e) }); out.move = move
      }
      c.set(key, out); return out
    }
    const e = p.enc.beginRenderPass({ label: 'watch', colorAttachments: colour.map((t) => ({ view: t.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] })), depthStencilAttachment: { view: depth.createView(), depthLoadOp: 'clear', depthStoreOp: 'discard', depthClearValue: 0 } })
    for (const [f, name, args] of calls) {
      if (name === 'setPipeline') pipe = of(args[0])
      if (name === 'setBindGroup' && args[0] === 0) { zero = args[1]; continue }
      if (name.startsWith('draw') && zero && pipe.vertex) { const o = other(zero, pipe); nativeSet.call(e, 0, o); nativeSet.call(e, 3, o.move ?? G.extra.still) }
      f.apply(e, args)
    }
    GPURenderPassEncoder.prototype.end.call(e); grab(p.enc, colour[0], w, h, kind)
  }
  function grab(enc, t, w, h, kind) { const row = Math.ceil(w * 8 / 256) * 256, b = G.device.createBuffer({ label: 'watch', size: row * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }); enc.copyTextureToBuffer({ texture: t }, { buffer: b, bytesPerRow: row }, [w, h]); of(enc).jobs = [...(of(enc).jobs ?? []), { b, row, w, h, kind }] }
  function readJobs(jobs) { for (const j of jobs) j.b.mapAsync(GPUMapMode.READ).then(() => { if (!['solid', 'all'].includes(j.kind)) { (G.pictures ??= {})[j.kind] = { w: j.w, h: j.h, row: j.row, data: j.b.getMappedRange().slice(0) }; j.b.destroy(); return } const n = new Float32Array(j.b.getMappedRange()), c = {}; for (let y = 0; y < j.h; y++) for (let x = 0; x < j.w; x++) { const v = n[y * j.row / 4 + 2 * x]; c[v] = (c[v] ?? 0) + 1 } if (window.__move && j.kind === 'solid') (G.pictures ??= {}).who = { w: j.w, h: j.h, row: j.row, data: n.buffer.slice(0) }; G.seen.push({ kind: j.kind, w: j.w, h: j.h, pixels: c }); j.b.destroy() }).catch((e) => G.errors.push('grab ' + e)) }
  for (const P of [R, C]) {
    wrap(P, 'setPipeline', function (own, a) { const p = of(this); if (p) p.pipeline = of(a[0]); return own.apply(this, a) })
    wrap(P, 'setBindGroup', function (own, a) { const p = of(this); if (p) p.groups[a[0]] = { g: a[1] && of(a[1]), at: a[2] ? [...a[2]] : [] }; return own.apply(this, a) })
  }
  for (const name of ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect']) wrap(R, name, function (own, a) {
    const p = of(this)
    if (!G.on || !p?.pipeline || p.label === 'watch') return own.apply(this, a)
    const q = p.set && p.n < MOST ? p.n++ : -1
    p.draws.push({ pipeline: p.pipeline, groups: p.groups.slice(), q })
    if (q < 0) return own.apply(this, a)
    this.beginOcclusionQuery(q); own.apply(this, a); this.endOcclusionQuery()
  })
  for (const name of ['dispatchWorkgroups', 'dispatchWorkgroupsIndirect']) wrap(C, name, function (own, a) {
    const p = of(this)
    if (p?.pipeline && G.on) { p.pipeline.runs++; for (const g of p.groups) for (const e of g?.g ?? []) if (e.write) { if (e.buffer) e.buffer.gpu++; if (e.texture) e.texture.gpu++ } }
    return own.apply(this, a)
  })
  wrap(E, 'finish', function (own, a) {
    const s = of(this)
    if (s && G.on) for (const p of s.passes) if (p.set && p.n) {
      const to = G.device.createBuffer({ label: 'watch', size: p.n * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }), read = G.device.createBuffer({ label: 'watch', size: p.n * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      this.resolveQuerySet(p.set, 0, p.n, to, 0); this.copyBufferToBuffer(to, 0, read, 0, p.n * 8); p.read = read; p.to = to
    }
    const c = own.apply(this, a); if (s) id.set(c, s); return c
  })
  wrap(Q, 'submit', function (own, a) {
    const list = [...a[0]], mine = list.some((c) => of(c)?.jobs); if (mine) G.device.pushErrorScope('validation'); const r = own.apply(this, [list]); if (mine) G.device.popErrorScope().then((e) => e && G.errors.push('submit ' + e.message.slice(0, 600)))
    for (const c of list) if (of(c)?.jobs) { readJobs(of(c).jobs); of(c).jobs = undefined; G.want-- }
    if (G.on) for (const c of list) for (const p of of(c)?.passes ?? []) {
      const target = [...p.colours.map((t) => t && `${t.format} ${t.size.join('x')} ${t.label ?? ''}`), p.depth && `${p.depth.format} ${p.depth.size.join('x')}`].join(' + ')
      const mine = []
      for (const d of p.draws) {
        const uniforms = []
        d.groups.forEach((g, i) => { let k = 0; for (const e of g?.g ?? []) if (e.kind === 'uniform' && e.buffer?.shadow) uniforms.push([i, e, e.offset + (g.at.length ? g.at[k++] ?? 0 : 0)]) })
        const key = `${d.pipeline.id}|${target}|${uniforms.map(([, e, at]) => e.buffer.id + ':' + at).join(',')}`
        let s = G.draws.get(key)
        if (!s) G.draws.set(key, s = { pipeline: d.pipeline.id, target, count: 0, frames: 0, last: -1, first: G.frame, pixels: 0, counted: 0, groups: d.groups.map((g) => (g?.g ?? []).map((e) => ({ binding: e.binding, kind: e.kind, buffer: e.buffer?.id, texture: e.texture?.id }))), uniforms: uniforms.map(([group, e, at]) => ({ group, binding: e.binding, at, buffer: e.buffer.id })) })
        s.count++
        mine.push([s, d.q])
        if (s.last === G.frame) continue
        s.last = G.frame; s.frames++
        uniforms.forEach(([, e, at], i) => {
          const u = s.uniforms[i], b = e.buffer.shadow, now = new Uint32Array(b.buffer.slice(at, at + ((e.size ?? b.length - at) & ~3))), f = new Float32Array(now.buffer)
          if (!u.first) { u.first = f.slice(); u.low = f.slice(); u.high = f.slice(); u.changes = new Uint32Array(f.length); u.was = now; return }
          for (let k = 0; k < now.length; k++) if (now[k] !== u.was[k]) { u.changes[k]++; if (f[k] < u.low[k]) u.low[k] = f[k]; if (f[k] > u.high[k]) u.high[k] = f[k] }
          u.was = now
        })
      }
      if (p.read) { const { read, to, set } = p; read.mapAsync(GPUMapMode.READ).then(() => { const n = new BigUint64Array(read.getMappedRange()); for (const [s, q] of mine) if (q >= 0) { s.pixels += Number(n[q]); s.counted++ } read.destroy(); to.destroy(); set.destroy() }).catch((e) => G.errors.push(String(e))) }
    }
    return r
  })
  wrap(GPUAdapter.prototype, 'requestDevice', function (own, a) { return own.apply(this, a).then((d) => { G.device = d; d.addEventListener('uncapturederror', (e) => G.errors.length < 20 && G.errors.push(e.error.message)); return d }) })
  const tick = () => { G.frame++; requestAnimationFrame(tick) }
  requestAnimationFrame(tick)
  G.moves = { at0: null, on2: [0, 2], on10: [0, 10], on40: [0, 40], by2: [2, 0], by10: [10, 0], by40: [40, 0] }
  G.compare = () => {
    const pic = G.pictures, half = (h) => { const e = h >> 10 & 31, m = h & 1023, v = e === 0 ? m * 2 ** -24 : e === 31 ? 65504 : (1 + m / 1024) * 2 ** (e - 15); return h & 32768 ? -v : v }
    const read = (k) => { const { w, h, row, data } = pic[k], n = new Uint16Array(data), o = new Float32Array(w * h * 3); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) o[(y * w + x) * 3 + c] = half(n[y * row / 2 + x * 4 + c]); return o }
    const { w, h, row, data } = pic.who, wn = new Float32Array(data), who = new Int32Array(w * h), far = new Float32Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { who[y * w + x] = wn[y * row / 4 + 2 * x] - 1; far[y * w + x] = wn[y * row / 4 + 2 * x + 1] }
    const A = read('at0'); let mean = 0, count = 0; for (let i = 0; i < w * h; i++) if (who[i] >= 0) { mean += A[i * 3 + 1]; count++ } mean /= count
    // About as one sees it: 0 to 1, with the picture's mean in the middle.
    const q = (v) => { const x = Math.max(v, 0); return x / (x + mean) }
    const out = {}
    const Q = (k) => read(k).map(q), QA = Q('at0')
    for (const [name, go] of Object.entries(G.moves)) {
      if (!go) continue
      const m = Math.max(...go), B = Q(name), all = new Map(), size = 16
      for (let ty = 0; ty < h; ty += size) for (let tx = 0; tx < w; tx += size) {
        const cells = new Map()
        for (let y = ty; y < Math.min(h, ty + size); y++) for (let x = tx; x < Math.min(w, tx + size); x++) { const i = y * w + x; if (who[i] < 0 || far[i] < 2 * m + 1) continue; (cells.get(who[i]) ?? cells.set(who[i], []).get(who[i])).push(i) }
        for (const [p, list] of cells) {
          const s = all.get(p) ?? all.set(p, { n: 0, frozen: 0, over3: 0, over10: 0, tiled: 0, tover3: 0, tn: 0 }).get(p), n = list.length, line = [0, 1, 2].map((c) => { let sx = 0, sy = 0, sxx = 0, sxy = 0; for (const i of list) { const a = QA[i * 3 + c], b = B[i * 3 + c]; sx += a; sy += b; sxx += a * a; sxy += a * b } const v = sxx - sx * sx / n, k = v > 1e-6 && n > 12 ? (sxy - sx * sy / n) / v : 1; return [k, (sy - k * sx) / n] })
          for (const i of list) { let e = 0, t = 0; for (let c = 0; c < 3; c++) { e += Math.abs(QA[i * 3 + c] - B[i * 3 + c]) / 3; t += Math.abs(line[c][0] * QA[i * 3 + c] + line[c][1] - B[i * 3 + c]) / 3 } s.n++; s.frozen += e; s.over3 += e > 0.03; s.over10 += e > 0.1; if (n > 12) { s.tn++; s.tiled += t; s.tover3 += t > 0.03 } }
        }
      }
      out[name] = [...all].map(([p, s]) => ({ label: G.pipelines[p]?.label, pipeline: p, pixels: s.n / (w * h), frozen: s.frozen / s.n, over3: s.over3 / s.n, over10: s.over10 / s.n, tiled: s.tiled / Math.max(1, s.tn), tover3: s.tover3 / Math.max(1, s.tn) }))
    }
    return { mean, w, h, out }
  }
  G.dump = () => ({ seen: G.seen, frames: G.frame, modules: G.modules, pipelines: G.pipelines, computes: G.computes, errors: G.errors,
    buffers: G.buffers.map(({ shadow, mapped, ...b }) => b), textures: G.textures,
    draws: [...G.draws.values()].map((s) => ({ ...s, uniforms: s.uniforms.map(({ was, first, low, high, changes, ...u }) => ({ ...u, first: Array.from(first), low: Array.from(low), high: Array.from(high), changes: Array.from(changes) })) })) })
})()
