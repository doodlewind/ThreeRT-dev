import { TriangleTable, type TriangleBlock } from "./hybrid-triangles.ts";
import * as THREE from "three/webgpu";
import type { Resources } from "./hybrid-graph.ts";
import { FieldTextures, isField } from "./hybrid-fields.ts";
import { HitTextureArray } from "./hybrid-textures.ts";
import { floats, indices, type HitRecords } from "./hybrid-records.ts";

// Keep nearby edits in one write. For ordered rows (especially motion),
// skip untouched gaps of at least 4 KiB rather than uploading the whole table.
const GAP_WORDS = 4096 / Float32Array.BYTES_PER_ELEMENT;

// A canceled frame keeps pending edits until the next upload.
export class Rows {
  readonly stride: number;
  private data: Float32Array<ArrayBuffer>;
  private dirty = Infinity;
  private end = 0;
  private readonly gaps: number[] = [];
  private count = 0;
  buffer?: GPUBuffer;
  /** Bytes after all rows that only the GPU writes. */
  tail = 0;
  private readonly sparse: boolean;
  constructor(stride: number, sparse = false) {
    this.sparse = sparse;
    this.stride = stride;
    this.data = new Float32Array(32 * stride);
  }
  // Keep the allocation and pending edits. The binding limit applies to
  // the slots referenced by this draw, even after a larger view was skipped.
  begin() { this.count = this.tail = 0; }
  // The row is already in the table. Include it in this draw's binding size.
  retain(slot: number) { this.count = Math.max(this.count, (slot + 1) * this.stride); }
  set(slot: number, row: Float32Array) {
    const start = slot * this.stride;
    const end = start + this.stride;
    if (end > this.data.length) {
      const bigger = new Float32Array(Math.max(this.data.length * 2, end));
      bigger.set(this.data);
      this.data = bigger;
    }
    this.count = Math.max(this.count, end);
    for (let j = 0; j < this.stride; j++) {
      if (this.data[start + j] === row[j]) continue;
      // Large property records often change by one uniform. WebGPU permits
      // word-aligned copies, so keep the unchanged prefix and suffix on GPU.
      const from = this.sparse ? start+j : start;
      let until = end;
      if (this.sparse) while (until > from+1 && this.data[until-1] === row[until-start-1]) until--;
      this.data.set(row, start);
      // Out-of-order edits may land in any earlier gap. Coalesce the prefix
      // conservatively, including dirty rows left by an abandoned gather.
      if (from < this.end) this.gaps.length = 0;
      else if (this.end && from - this.end >= GAP_WORDS) this.gaps.push(this.end, from);
      this.dirty = Math.min(this.dirty, from);
      this.end = Math.max(this.end, until);
      break;
    }
  }
  get bytes() { return this.count * 4; }
  /** The rows that fit before the tail, whether in use or not. */
  get capacity() { return this.data.length / this.stride; }
  get extent() { return this.tail ? this.data.byteLength + this.tail : this.bytes; }
  get changed() { return this.dirty < this.count; }
  upload(device: GPUDevice) {
    if (!this.buffer || this.buffer.size < this.extent) {
      this.buffer?.destroy();
      this.buffer = device.createBuffer({
        size: Math.min(this.data.byteLength + this.tail, device.limits.maxStorageBufferBindingSize),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.dirty = 0;
      this.end = Math.max(this.count, this.end);
      this.gaps.length = 0;
    }
    // A previously rejected view may have dirty rows above this device's
    // binding limit. If the buffer ever grows we upload its full contents.
    const end = Math.min(this.end, this.data.length, this.buffer.size / 4);
    let start = this.dirty, words = 0;
    for (let i = 0; start < end; i += 2) {
      const stop = Math.min(this.gaps[i] ?? end, end);
      device.queue.writeBuffer(this.buffer, start * 4, this.data, start, stop - start);
      words += stop - start;
      if (stop === end) break;
      start = this.gaps[i + 1];
    }
    this.gaps.length = 0;
    this.dirty = Infinity;
    this.end = 0;
    return words * 4;
  }
}

type UV = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
function halfPair(uv: UV, i: number) {
  const pack = THREE.DataUtils.toHalfFloat;
  return pack(uv.getX(i)) | (pack(uv.getY(i)) << 16);
}

// 16 bytes per triangle only for textured or UV-driven surfaces. The tangent
// is reconstructed in object space; bit 30 records mirrored UV islands.
function encodeUV(g: THREE.BufferGeometry, uv: UV, base: UV | undefined, data: Uint32Array, at: number, step: number,
    records?: HitRecords) {
  const p = g.getAttribute("position");
  const index = g.index?.array;
  const count = index?.length ?? p.count;
  if (records) {
    const position = floats(p), map = floats(uv), first = base ? floats(base) : null, ids = indices(g);
    if (position && map && first !== undefined && ids !== undefined &&
        records.uv(...position, ...map, first?.[0] ?? null, first?.[1] ?? 0, first?.[2] ?? 0, ids, count, data, at, step)) return;
  }
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let i = 0; i < count; i += 3) {
    const x = index ? index[i] : i, y = index ? index[i+1] : i+1, z = index ? index[i+2] : i+2;
    const u = uv.getX(x), v = uv.getY(x);
    const dy = uv.getY(y) - v, dz = uv.getY(z) - v;
    const det = (uv.getX(y) - u) * dz - (uv.getX(z) - u) * dy;
    a.fromBufferAttribute(p, x);
    b.fromBufferAttribute(p, y).sub(a);
    c.fromBufferAttribute(p, z).sub(a);
    b.multiplyScalar(dz).addScaledVector(c, -dy).normalize().multiplyScalar(Math.sign(det));
    data[at++] = base ? halfPair(base, x) : 0;
    data[at++] = base ? halfPair(base, y) : 0;
    data[at++] = base ? halfPair(base, z) : 0;
    data[at++] = Math.round(511 * (b.x + 1)) | Math.round(511 * (b.y + 1)) << 10 |
      Math.round(511 * (b.z + 1)) << 20 | (det < 0 ? 1 << 30 : 0);
    at += step - 4;
  }
}

// Colour and UV data share the existing corner binding. A geometry may be
// drawn by multiple materials, including ones that only need one attribute.
// Each record is colour, UV+tangent, or both in that order. Both attributes
// are interpolated in object space with the ray query's barycentric weights.
function encodeColors(g: THREE.BufferGeometry, color: UV, data: Uint32Array, at: number, step: number, records?: HitRecords) {
  const index = g.index?.array;
  const count = index?.length ?? g.getAttribute("position").count;
  if (records) {
    const rgb = floats(color), ids = indices(g);
    if (rgb && ids !== undefined && records.colors(...rgb, color.itemSize, ids, count, data, at, step)) return;
  }
  const scales = new Float32Array(data.buffer, data.byteOffset, data.length);
  const values = new Float32Array(9);
  for (let i = 0; i < count; i += 3, at += step) {
    let scale = 1;
    for (let j = 0; j < 3; j++) {
      const v = index ? index[i+j] : i+j;
      const r = color.getX(v), green = color.getY(v), b = color.getZ(v);
      scale = Math.max(scale, r, green, b);
      values[j*3] = r;
      values[j*3+1] = green;
      values[j*3+2] = b;
    }
    const factor = 255 / scale;
    for (let j = 0; j < 3; j++) {
      const k = 3*j;
      data[at+j] = Math.round(Math.max(0,values[k])*factor) |
        (Math.round(Math.max(0,values[k+1])*factor) << 8) |
        (Math.round(Math.max(0,values[k+2])*factor) << 16) |
        // Store transparency in the spare byte. RGB attributes stay opaque.
        ((color.itemSize === 4 ? Math.round(255 * (1 - THREE.MathUtils.clamp(
          color.getW(index ? index[i+j] : i+j), 0, 1))) : 0) << 24);
    }
    scales[at+3] = scale;
  }
}

// A shared edge gets half a pixel from each triangle. At an open edge a
// hit can only come from one side. Keep the full footprint on that side.
// Preserve the three boundary flags in unused low bits of the edge scale.
const boundaries = new WeakMap<THREE.BufferAttribute,{version:number; mask:Uint8Array}>();
function openEdges(g:THREE.BufferGeometry) {
  const index = g.index, p = g.getAttribute("position");
  const cached = index && boundaries.get(index);
  if (cached && cached.version === index.version && index.usage !== THREE.DynamicDrawUsage) return cached.mask;
  let ids:ArrayLike<number>;
  if (index) ids=index.array;
  else {
    // A non-indexed triangle list duplicates even its interior vertices.
    const same=new Map<string,number>();
    ids=Uint32Array.from({length:p.count},(_,i)=>{
      const key = p.getX(i)+","+p.getY(i)+","+p.getZ(i);
      const found = same.get(key);
      if (found !== undefined) return found;
      same.set(key,i);
      return i;
    });
  }
  const edges = new Map<number|string,number>();
  const wide = !Number.isSafeInteger(p.count*p.count);
  for (let i=0;i+2<ids.length;i+=3) for (let j=0;j<3;j++) {
    const a=ids[i+(j+1)%3], b=ids[i+(j+2)%3];
    const low=Math.min(a,b), high=Math.max(a,b);
    const key=wide ? low+","+high : low*p.count+high;
    if (!edges.delete(key)) edges.set(key,i+j);
  }
  const mask = new Uint8Array(Math.floor(ids.length/3));
  for (const e of edges.values()) mask[Math.floor(e/3)] |= 1<<(e%3);
  if (index) boundaries.set(index,{version:index.version,mask});
  return mask;
}

// A wire draw needs two local edges to measure the projected distance of
// a ray hit to all three edges. Normalize before packing to half precision.
// The extra 16 bytes are allocated only for wire geometries.
function encodeEdges(g: THREE.BufferGeometry, data: Uint32Array, at: number, step: number) {
  const p = g.getAttribute("position"), index = g.index?.array;
  const count = index?.length ?? p.count;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const scales = new Float32Array(data.buffer,data.byteOffset,data.length);
  const pack = THREE.DataUtils.toHalfFloat;
  const boundary = openEdges(g);
  for (let i=0; i+2<count; i+=3, at+=step) {
    a.fromBufferAttribute(p,index ? index[i] : i);
    b.fromBufferAttribute(p,index ? index[i+1] : i+1).sub(a);
    c.fromBufferAttribute(p,index ? index[i+2] : i+2).sub(a);
    const scale = Math.max(1e-20,b.length(),c.length());
    data[at] = pack(b.x/scale) | (pack(c.x/scale)<<16);
    data[at+1] = pack(b.y/scale) | (pack(c.y/scale)<<16);
    data[at+2] = pack(b.z/scale) | (pack(c.z/scale)<<16);
    scales[at+3] = scale;
    data[at+3] = (data[at+3] & ~7) | boundary[i/3];
  }
}

type CornerSlot = TriangleBlock & {
  textured: boolean; colored: boolean; morphed: boolean; wire: boolean; stride: number; copies: number;
  uv?: UV; base?: UV; baseVersion?: number; color?: UV; p: UV; index: THREE.BufferAttribute | null;
  u?: number; c?: number; v: number; i?: number;
};

const raw = (a: UV) => a instanceof THREE.InterleavedBufferAttribute ? a.data : a;

export class HitCorners extends TriangleTable<CornerSlot> {
  private readonly slots = Array.from({ length: 8 * 4 }, () => new WeakMap<THREE.BufferGeometry, CornerSlot>());

  add(g: THREE.BufferGeometry, texture: boolean, tint: boolean, tangentChannel = 0, wire = false, copies = 1, morphed = false) {
    const p = g.getAttribute("position"), index = g.index;
    const st = texture ? g.getAttribute("uv") : undefined;
    const rgb = tint && !morphed ? g.getAttribute("color") : undefined;
    // The tangent follows the normal or bump map. Other maps can still read
    // UV0, including when UV0 is missing and the only source is UV1..3.
    const base = st && st.itemSize >= 2 && st.count >= p.count ? st : undefined;
    const map = texture && tangentChannel >= 1 && tangentChannel <= 3 ? g.getAttribute("uv"+tangentChannel) : undefined;
    const uv = map && map.itemSize === 2 && map.count >= p.count ? map : base;
    const color = rgb && rgb.itemSize >= 3 && rgb.count >= p.count &&
      !(rgb instanceof THREE.InstancedBufferAttribute) && !g.morphAttributes.color?.length ? rgb : undefined;
    // Color targets can start from implicit white. The face compute pass
    // fills their packed corner records independently for every instance.
    const colored = morphed || !!color;
    if (!uv && !colored && !wire) return;
    const slots = this.slots[Number(!!uv) + 2*Number(colored) + 4*Number(wire) + (uv !== base ? 8*tangentChannel : 0)];
    const known = slots.get(g);
    if (known?.frame === this.frame) return known;
    const stride = Number(!!uv) + Number(colored) + Number(wire);
    const b = this.claim(slots, g, (index?.count ?? p.count) / 3 * stride * copies);
    const u = uv && raw(uv), st0 = base && raw(base), c = color && raw(color), position = raw(p);
    if (b.base !== base || b.baseVersion !== st0?.version || st0?.usage === THREE.DynamicDrawUsage ||
        b.uv !== uv || b.color !== color || b.morphed !== morphed || b.p !== p || b.index !== index ||
        b.u !== u?.version || b.c !== c?.version || b.i !== index?.version ||
        u?.usage === THREE.DynamicDrawUsage || c?.usage === THREE.DynamicDrawUsage ||
        index?.usage === THREE.DynamicDrawUsage ||
        ((uv || wire) && (b.v !== position.version || position.usage === THREE.DynamicDrawUsage))) {
      b.base = base; b.baseVersion = st0?.version;
      b.uv = uv; b.color = color; b.p = p; b.index = index;
      b.textured = !!uv; b.colored = colored; b.morphed = morphed; b.wire = wire; b.stride = stride; b.copies = copies;
      b.u = u?.version; b.c = c?.version; b.v = position.version; b.i = index?.version;
      b.dirty = true;
    }
    return b;
  }

  protected encode(b: CornerSlot, data: Uint32Array, records?: HitRecords) {
    const step = b.stride * 4;
    if (b.wire) encodeEdges(b.geometry,data,b.offset*4+step-4,step);
    if (b.color) encodeColors(b.geometry, b.color, data, b.offset * 4, step, records);
    if (b.uv) encodeUV(b.geometry, b.uv, b.base, data, (b.offset + Number(b.colored)) * 4, step, records);
    // UV and tint are static prototype data. The face dispatch rewrites
    // the tangent and wire metrics independently for each deformed copy.
    const base = b.offset*4, words = b.length*4/b.copies;
    for (let i=1;i<b.copies;i++) data.copyWithin(base+i*words,base,base+words);
  }
}

const wrap = (v: THREE.Wrapping) => v === THREE.RepeatWrapping ? 1 : v === THREE.MirroredRepeatWrapping ? 2 : 0;

// 53..68 are volume textures and samplers, 69..72 are motion/guide inputs.

// Preserve full resolution when all textures fit. Larger views share one
// array binding for the remaining textures, leaving scene UVs intact.
export class HitTextures {
  private readonly seen = new Map<THREE.Texture, number>();
  private readonly textures: GPUTexture[] = [];
  private readonly images: THREE.Texture[] = [];
  private readonly bound: GPUTexture[] = [];
  private readonly filters: GPUSampler[] = [];
  private readonly boundFilters: GPUSampler[] = [];
  private readonly probes: GPUTexture[] = [];
  private readonly boundProbes: GPUTexture[] = [];
  private readonly bank: HitTextureArray;
  private readonly fields = new FieldTextures();
  private readonly transforms = new Rows(8);
  private readonly values = new Float32Array(8);
  private readonly renderer: THREE.WebGPURenderer;
  private readonly device: GPUDevice;
  private readonly view: (t: THREE.Texture) => GPUTexture;
  private readonly limit: number;
  private reserved = 0;
  private get samplerLimit() { return this.device.limits.maxSamplersPerShaderStage ?? 16; }
  private budget(cubes = this.cubes, volumes = this.volumes, reserved = this.reserved) {
    // Direct textures and fields each use a sampler. Cubes share a single
    // sampler with the overflow bank, independent of their texture count.
    const textures = this.device.limits.maxSampledTexturesPerShaderStage - 4 - reserved - cubes - volumes;
    return Math.max(0, Math.min(this.limit, textures, this.samplerLimit - volumes));
  }
  get volumes() { return this.fields.count; }
  discardFields() { this.fields.begin(); }
  // Reserve any extra sampled views only after accounting for the texture
  // bank. Never evict an existing secondary map to enable a camera guide.
  reserveOrigin() { return this.reserveGuides(1); }
  reserveGuides(extra: number) {
    const n = this.budget(this.cubes, this.volumes, extra);
    if (n < 1 || this.count > n + Math.max(0,this.bank.limit-1)) return false;
    this.reserved = extra;
    return true;
  }
  // Reserve room for depth, normal, previous guide and previous HDR.
  private get max() { return this.budget(); }
  get cubes() { return this.probes.length; }
  version = 0;
  count = 0;
  skipped = 0;

  constructor(renderer: THREE.WebGPURenderer, device: GPUDevice, get: (t: THREE.Texture) => GPUTexture) {
    this.renderer = renderer;
    this.device = device;
    this.view = get;
    this.bank = new HitTextureArray(device);
    // Leave one sampler available for shared maps even on compact layouts.
    this.limit = Math.max(0, Math.min(12, this.samplerLimit - 1));
  }
  private filter(bits: number) {
    return this.filters[bits] ??= this.device.createSampler({
      magFilter: bits & 1 ? "nearest" : "linear",
      minFilter: bits & 2 ? "nearest" : "linear",
      mipmapFilter: bits & 4 ? "linear" : "nearest",
    });
  }
  private get directLimit() { return this.samplerLimit - this.volumes - Number(this.cubes > 0); }
  get direct() {
    const n = this.max;
    return this.count > n ? n - 1 : Math.min(this.count, this.directLimit);
  }
  get packed() { return this.count - this.direct; }
  // LOD and visibility often add or drop a single texture. Grow the
  // binding layout geometrically, keeping the real table and the exact
  // array boundary unchanged. No extra textures or copies are allocated.
  get bindings() {
    if (!this.count || this.packed) return this.direct;
    return Math.min(this.max, this.directLimit, 2 ** Math.ceil(Math.log2(this.count)));
  }
  get copies() { return this.bank.copied; }
  status(t: THREE.Texture) {
    const slot = this.seen.get(t);
    return slot === 0 ? "texture" : slot && slot > this.direct ? "packed-texture" : undefined;
  }
  begin() {
    this.seen.clear();
    this.reserved = 0;
    this.transforms.begin();
    this.probes.length = this.count = this.skipped = 0;
    this.fields.begin();
  }
  private filterable(gpu: GPUTexture | undefined, layers: number | "3d"): gpu is GPUTexture {
    return !!gpu && gpu.sampleCount === 1 && (layers === "3d" ? gpu.dimension === "3d" :
      gpu.dimension === "2d" && gpu.depthOrArrayLayers === layers) &&
      !!(gpu.usage & GPUTextureUsage.TEXTURE_BINDING) && !/uint|sint|depth|stencil/.test(gpu.format) &&
      (!gpu.format.includes("32float") || this.device.features.has("float32-filterable"));
  }
  add(t?: THREE.Texture | null) {
    if (!t) return 0;
    const known = this.seen.get(t);
    if (known !== undefined) return known;
    const skip = () => { this.skipped++; this.seen.set(t, 0); return 0; };
    // A previously rendered atlas is a regular queue-ordered input. Borrow
    // its resolved view, never initialize a target or sample our own output.
    if ((t as THREE.FramebufferTexture).isFramebufferTexture) return skip();
    if (t.isRenderTargetTexture) {
      // CubeRenderTarget in r187 replaces its default texture without
      // populating texture.renderTarget. Check the actual output attachments
      // for feedback even when the reverse link is missing.
      const current = this.renderer.getRenderTarget?.();
      if (current?.textures.includes(t) || (current && t.renderTarget === current)) return skip();
      if (!(t as THREE.CubeTexture).isCubeTexture && !t.renderTarget?.textures.includes(t)) return skip();
    }
    if (isField(t)) {
      const remaining = this.budget(this.cubes, this.volumes + 1);
      const image = t.image as {width?:number;height?:number;depth?:number} | null;
      if (this.volumes >= 8 || this.volumes + 3 > this.device.limits.maxSamplersPerShaderStage ||
          remaining < 1 || this.count > remaining + Math.max(0,this.bank.limit-1) || t.isRenderTargetTexture ||
          !image?.width || !image.height || !image.depth) return skip();
      this.renderer.initTexture(t);
      const gpu = this.view(t);
      if (!this.filterable(gpu,"3d")) return skip();
      const slot = this.fields.add(this.device,t,gpu);
      this.seen.set(t,slot);
      return slot;
    }
    // Negative slots are native cube views. A CubeCamera updates the same
    // resource in the GPU queue. Never upload it again or read it back.
    if ((t as THREE.CubeTexture).isCubeTexture) {
      const remaining = this.budget(this.cubes + 1);
      if (this.cubes >= 8 || remaining < 1 || this.count > remaining + Math.max(0, this.bank.limit - 1) ||
          (t as THREE.DepthTexture).isDepthTexture) return skip();
      if (!t.isRenderTargetTexture) {
        if (!Array.isArray(t.image) || t.image.length !== 6 || t.image.some(face => !face)) return skip();
        this.renderer.initTexture(t);
      }
      const gpu = this.view(t);
      if (!this.filterable(gpu, 6) || gpu.width !== gpu.height) return skip();
      const slot = -this.probes.push(gpu);
      this.seen.set(t, slot);
      return slot;
    }
    const image = t.image as { width?: number; height?: number } | null;
    if (!this.max || this.count >= this.max + Math.max(0, this.bank.limit - 1) || (!Number.isInteger(t.channel) || t.channel < 0 || t.channel > 3) ||
        (t as THREE.VideoTexture).isVideoTexture ||
        (t as THREE.DepthTexture).isDepthTexture || !image?.width || !image?.height) return skip();
    if (!t.isRenderTargetTexture) this.renderer.initTexture(t);
    const gpu = this.view(t);
    if (!this.filterable(gpu, 1)) return skip();
    const slot = this.count++;
    this.textures[slot] = gpu;
    this.images[slot] = t;
    this.seen.set(t, slot + 1);
    return slot + 1;
  }
  upload() {
    this.textures.length = this.images.length = this.count;
    const first = this.direct;
    const version = this.bank.version;
    const buffer = this.transforms.buffer;
    this.bank.begin(this.textures, first);
    if (first !== this.bound.length || version !== this.bank.version) this.version++;
    this.bound.length = this.boundFilters.length = first;
    if (this.boundProbes.length !== this.cubes) this.version++;
    this.boundProbes.length = this.cubes;
    for (let i = 0; i < this.cubes; i++) {
      if (this.boundProbes[i] !== this.probes[i]) {
        this.boundProbes[i] = this.probes[i];
        this.version++;
      }
    }
    if (this.fields.changed()) this.version++;
    if (!this.count) return 0;
    for (let i = 0; i < this.count; ++i) {
      const gpu = this.textures[i], t = this.images[i];
      if (i < first && this.bound[i] !== gpu) { this.bound[i] = gpu; this.version++; }
      if (t.matrixAutoUpdate) t.updateMatrix();
      const m = t.matrix.elements;
      // Preserve pixel-art and flipbook texels, even in the overflow bank.
      // Overflow layers have one mip. Keep their magnification mode in
      // the table, and bind direct filters independently of the shader.
      const mag = t.magFilter === THREE.NearestFilter;
      const min = t.minFilter === THREE.NearestFilter || t.minFilter === THREE.NearestMipmapNearestFilter ||
        t.minFilter === THREE.NearestMipmapLinearFilter;
      const mip = t.minFilter === THREE.NearestMipmapLinearFilter || t.minFilter === THREE.LinearMipmapLinearFilter;
      const flags = wrap(t.wrapS) + 4 * wrap(t.wrapT) + 16 * t.channel + 64*Number(mag) +
        512*(i < first ? Math.max(0,(gpu.mipLevelCount ?? 1)-1) : 0);
      let layer = 0;
      if (i < first) {
        const sampler = this.filter(Number(mag) + 2*Number(min) + 4*Number(mip));
        if (this.boundFilters[i] !== sampler) { this.boundFilters[i] = sampler; this.version++; }
      } else layer = this.bank.add(gpu,t,this.filter(mag ? 3 : 4));
      const v = this.values;
      v[0] = m[0];
      v[1] = m[3];
      v[2] = m[6];
      v[3] = flags;
      v[4] = m[1];
      v[5] = m[4];
      v[6] = m[7];
      v[7] = layer;
      this.transforms.set(i, v);
    }
    this.bank.submit();
    const bytes = this.transforms.upload(this.device);
    if (buffer !== this.transforms.buffer) this.version++;
    return bytes;
  }
  resources() {
    const found: Resources = this.fields.resources();
    if (this.cubes || this.packed) found.linearSampler = this.filter(4);
    this.boundProbes.forEach((texture, i) => { found[`probe${i}`] = texture; });
    if (!this.count) return found;
    found.transforms = this.transforms.buffer;
    for (let i = 0; i < this.bindings; i++) {
      // Unreferenced bindings use a live view. Never retain a disposed map.
      const slot = i < this.bound.length ? i : 0;
      found[`image${i}`] = this.bound[slot];
      found[`filter${i}`] = this.boundFilters[slot];
    }
    if (this.packed) found.compactMaps = this.bank.texture;
    return found;
  }
  dispose() {
    this.bank.dispose();
    this.fields.dispose();
    this.transforms.buffer?.destroy();
    this.bound.length = this.textures.length = this.images.length = 0;
    this.filters.length = this.boundFilters.length = 0;
    this.boundProbes.length = this.probes.length = 0;
    this.seen.clear();
  }
}
