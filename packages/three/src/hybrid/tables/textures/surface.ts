import { TriangleTable, type DrawRange, type TriangleBlock } from "../../scene/triangles.ts";
import * as THREE from "three/webgpu";
import type { Resources } from "../../graph/graph.ts";
import { FieldTextures } from "../materials/fields.ts";
import { ownType } from "../../../tsl-textures.ts";
import { ObjectCorners } from "../../scene/instance-vertices.ts";
import { HitTextureArray } from "./textures.ts";
import { floats, indices, type HitRecords } from "../records.ts";
import { isStreamed } from "../../../streaming/geometry.ts";
import { Rows } from "../../graph/rows.ts";

type UV = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

const float = new Float32Array(1), bits = new Uint32Array(float.buffer);
/** The exponent of a float has no rounding that another packer could do differently. */
function octaves(q: number) {
  float[0] = q * Math.SQRT2;
  return (bits[0] >>> 23) - 63;
}
/** How much of the texture a unit of length has, from the squares of that along u and v. The larger one is in quarters of an
 * octave from 2^-16 on: 1..127, or zero if both are. Above it v for u is in twelfths of an octave, 64 where they are equal. */
function densityCode(u: number, v: number) {
  const peak = Math.max(u, v);
  if (!(peak > 0 && peak < Infinity)) return 0;
  const k = Math.min(Math.max(octaves(peak * peak), 1), 127);
  const ratio = Math.min(Math.max(v / u, Math.SQRT1_2 / 1024), Math.SQRT2 * 1024), cube = ratio * ratio * ratio;
  return k | octaves(cube * cube) << 7;
}

// 32 bytes per triangle only for textured or UV-driven surfaces: UV0 of the corners as the camera reads it, then in one word
// the tangent in object space (octahedral, 8 bits each), the density of UV0 (14 bits), bit 30 for mirrored UV islands and
// bit 31 for a mesh with tangents of its own. The last word is free. The deformation of a posed mesh (deform.ts) and native
// code (webgpu/src/ray/pack.rs) write the same word, apart from the last bit.
// Each of the encoders writes the corners `from` up to `to`.
function encodeUV(g: THREE.BufferGeometry, from: number, to: number, uv: UV, base: UV | undefined, data: Uint32Array, at: number,
    step: number, records?: HitRecords) {
  const p = g.getAttribute("position");
  const index = g.index?.array;
  const own = g.hasAttribute("tangent") ? 1 << 31 : 0;
  if (records) {
    const start = index ? 0 : from;
    const position = floats(p, start), map = floats(uv, start), first = base ? floats(base, start) : null, ids = indices(g, from, to);
    if (position && map && first !== undefined && ids !== undefined &&
        records.uv(...position, ...map, first?.[0] ?? null, first?.[1] ?? 0, first?.[2] ?? 0, ids, to - from, data, at, step)) {
      if (own) for (let i = from; i < to; i += 3, at += step) data[at + 6] |= own;
      return;
    }
  }
  const numbers = new Float32Array(data.buffer, data.byteOffset, data.length);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let i = from; i < to; i += 3, at += step) {
    const x = index ? index[i] : i, y = index ? index[i+1] : i+1, z = index ? index[i+2] : i+2;
    const u = uv.getX(x), v = uv.getY(x);
    const dy = uv.getY(y) - v, dz = uv.getY(z) - v;
    const det = (uv.getX(y) - u) * dz - (uv.getX(z) - u) * dy;
    a.fromBufferAttribute(p, x);
    b.fromBufferAttribute(p, y).sub(a);
    c.fromBufferAttribute(p, z).sub(a);
    let density = 0;
    if (base) {
      const E = b.dot(b), F = b.dot(c), G = c.dot(c), nx = b.y*c.z - b.z*c.y, ny = b.z*c.x - b.x*c.z, nz = b.x*c.y - b.y*c.x;
      const area = nx*nx + ny*ny + nz*nz;
      const s = base.getX(x), t = base.getY(x);
      const s1 = base.getX(y) - s, s2 = base.getX(z) - s, t1 = base.getY(y) - t, t2 = base.getY(z) - t;
      density = densityCode((G*s1*s1 - 2*F*s1*s2 + E*s2*s2) / area, (G*t1*t1 - 2*F*t1*t2 + E*t2*t2) / area) << 16;
    }
    b.multiplyScalar(dz).addScaledVector(c, -dy).multiplyScalar(Math.sign(det));
    const length = Math.abs(b.x) + Math.abs(b.y) + Math.abs(b.z) || 1;
    let ox = b.x / length, oy = b.y / length;
    if (b.z < 0) {
      const fold = 1 - Math.abs(oy);
      oy = (1 - Math.abs(ox)) * (oy < 0 ? -1 : 1);
      ox = fold * (ox < 0 ? -1 : 1);
    }
    numbers[at] = base ? base.getX(x) : 0;
    numbers[at+1] = base ? base.getY(x) : 0;
    numbers[at+2] = base ? base.getX(y) : 0;
    numbers[at+3] = base ? base.getY(y) : 0;
    numbers[at+4] = base ? base.getX(z) : 0;
    numbers[at+5] = base ? base.getY(z) : 0;
    data[at+6] = Math.round(127 * (ox + 1)) | Math.round(127 * (oy + 1)) << 8 | density | (det < 0 ? 1 << 30 : 0) | own;
    data[at+7] = 0;
  }
}

// Colour and UV data share the existing corner binding. A geometry may be
// drawn by multiple materials, including ones that only need one attribute.
// A triangle has 16 bytes of colour, 32 of UV+tangent, or both in that order. Both attributes
// are interpolated in object space with the ray query's barycentric weights.
function encodeColors(g: THREE.BufferGeometry, from: number, to: number, color: UV, data: Uint32Array, at: number, step: number,
    records?: HitRecords) {
  const index = g.index?.array;
  if (records) {
    const rgb = floats(color, index ? 0 : from), ids = indices(g, from, to);
    if (rgb && ids !== undefined && records.colors(...rgb, color.itemSize, ids, to - from, data, at, step)) return;
  }
  const scales = new Float32Array(data.buffer, data.byteOffset, data.length);
  const values = new Float32Array(9);
  for (let i = from; i < to; i += 3, at += step) {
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
  let ids:ArrayLike<number>, vertices = p.count;
  if (index instanceof ObjectCorners) ({ own: ids, vertices } = index);
  else if (index) ids=index.array;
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
  const wide = !Number.isSafeInteger(vertices*vertices);
  for (let i=0;i+2<ids.length;i+=3) for (let j=0;j<3;j++) {
    const a=ids[i+(j+1)%3], b=ids[i+(j+2)%3];
    const low=Math.min(a,b), high=Math.max(a,b);
    const key=wide ? low+","+high : low*vertices+high;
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
function encodeEdges(g: THREE.BufferGeometry, from: number, to: number, data: Uint32Array, at: number, step: number) {
  const p = g.getAttribute("position"), index = g.index?.array;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const scales = new Float32Array(data.buffer,data.byteOffset,data.length);
  const pack = THREE.DataUtils.toHalfFloat;
  const boundary = openEdges(g);
  for (let i=from; i+2<to; i+=3, at+=step) {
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
  protected readonly part = "corners";
  private readonly slots = Array.from({ length: 8 * 4 }, () => new WeakMap<THREE.BufferGeometry, CornerSlot>());

  /** `drawn`: what needs records, or all of it. */
  add(g: THREE.BufferGeometry, texture: boolean, tint: boolean, tangentChannel = 0, wire = false, copies = 1, morphed = false,
      drawn?: DrawRange) {
    // Its records have both.
    if (isStreamed(g)) texture = tint = true;
    const p = g.getAttribute("position"), index = g.index;
    const st = texture ? g.getAttribute("uv") : undefined;
    const rgb = tint && !morphed ? g.getAttribute("color") : undefined;
    // Three.js derives tangents from UV0, whatever channel the map reads. Those of the mesh fit the normal map. A
    // record without UV0 has no density, so nothing leans there.
    const base = st && st.itemSize >= 2 && st.count >= p.count ? st : undefined;
    const map = texture && tangentChannel >= 1 && tangentChannel <= 3 ? g.getAttribute("uv"+tangentChannel) : undefined;
    const uv = map && map.itemSize === 2 && map.count >= p.count && (!base || g.hasAttribute("tangent")) ? map : base;
    const color = rgb && rgb.itemSize >= 3 && rgb.count >= p.count &&
      !(rgb instanceof THREE.InstancedBufferAttribute) && !g.morphAttributes.color?.length ? rgb : undefined;
    // Color targets can start from implicit white. The face compute pass
    // fills their packed corner records independently for every instance.
    const colored = morphed || !!color;
    if (!uv && !colored && !wire) return;
    const slots = this.slots[Number(!!uv) + 2*Number(colored) + 4*Number(wire) + (uv !== base ? 8*tangentChannel : 0)];
    const known = slots.get(g);
    if (this.has(known, drawn)) return known!;
    const stride = 2*Number(!!uv) + Number(colored) + Number(wire);
    const b = this.claim(slots, g, (index?.count ?? p.count) / 3, stride * copies, drawn);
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

  protected encode(b: CornerSlot, data: Uint32Array, at: number, records?: HitRecords) {
    const step = b.stride * 4, from = 3 * b.first, to = 3 * b.end;
    if (b.wire) encodeEdges(b.geometry,from,to,data,at+step-4,step);
    if (b.color) encodeColors(b.geometry, from, to, b.color, data, at, step, records);
    if (b.uv) encodeUV(b.geometry, from, to, b.uv, b.base, data, at + Number(b.colored) * 4, step, records);
    // UV and tint are static prototype data. The face dispatch rewrites
    // the tangent and wire metrics independently for each deformed copy.
    const words = b.length*4/b.copies;
    for (let i=1;i<b.copies;i++) data.copyWithin(at+i*words,at,at+words);
  }
}

/** Formats that no sampler filters. Here, since a literal inside a function is a new object on every call. */
export const unfilterable = /uint|sint|depth|stencil/;
const wrap = (v: THREE.Wrapping) => v === THREE.RepeatWrapping ? 1 : v === THREE.MirroredRepeatWrapping ? 2 : 0;

/** So many textures, and every filter with every wrapping and the usual anisotropies. The runtime knows these numbers too
 * (texture_tables in webgpu/src/ray.rs). A table has room for all of them from the start, so that its shader never changes. */
export const textureTable = { textures: 1024, samplers: 128 };
const address = ["clamp-to-edge", "repeat", "mirror-repeat"] as const;

// 53..68 are volume textures and samplers, 69..72 are motion/guide inputs.

// Where the device can, all 2D textures are in a table that a shader reads by number, each as it is. Elsewhere they have
// bindings of their own. Preserve full resolution when all textures fit. Larger views share one array binding for the
// remaining textures, leaving scene UVs intact.
export class HitTextures {
  private readonly seen = new Map<THREE.Texture, number>();
  private readonly textures: GPUTexture[] = [];
  private readonly images: THREE.Texture[] = [];
  private readonly bound: GPUTexture[] = [];
  private readonly filters: GPUSampler[] = [];
  private readonly boundFilters: GPUSampler[] = [];
  private readonly tabled: boolean;
  /** What the table has. A change makes a new list, and so a new bind group. */
  private images2D: readonly GPUTexture[] = [];
  private samplers: readonly GPUSampler[] = [];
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
  private get filtersFloats() { return !!this.device.features?.has("float32-filterable"); }
  private budget(cubes = this.cubes, own = this.own.length, reserved = this.reserved) {
    // Direct textures and fields each use a sampler. Cubes share a single
    // sampler with the overflow bank, independent of their texture count.
    const textures = this.device.limits.maxSampledTexturesPerShaderStage - 4 - reserved - cubes - own;
    if (this.tabled) return textures < 0 ? 0 : this.limit;
    return Math.max(0, Math.min(this.limit, textures, this.samplerLimit - own));
  }
  /** Textures with a binding of their own, and the volumes among them. */
  get own() { return this.fields.fields; }
  get volumes() { return this.own.filter(({ type }) => type.startsWith("texture_3d")).length; }
  discardFields() { this.fields.begin(); }
  // Reserve any extra sampled views only after accounting for the texture
  // bank. Never evict an existing secondary map to enable a camera guide.
  reserveOrigin() { return this.reserveGuides(1); }
  reserveGuides(extra: number) {
    const n = this.budget(this.cubes, this.own.length, extra);
    if (n < 1 || this.count > n + this.spare) return false;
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
    this.tabled = !!device.features?.has("threert-texture-tables");
    // Leave one sampler available for shared maps even on compact layouts.
    this.limit = this.tabled ? textureTable.textures : Math.max(0, Math.min(12, this.samplerLimit - 1));
  }
  private filter(bits: number, s: THREE.Wrapping = THREE.ClampToEdgeWrapping, t = s, anisotropy = 1) {
    const maxAnisotropy = bits === 4 ? Math.min(16, anisotropy) : 1;
    return this.filters[bits + 8 * wrap(s) + 24 * wrap(t) + 72 * maxAnisotropy] ??= this.device.createSampler({
      maxAnisotropy,
      addressModeU: address[wrap(s)], addressModeV: address[wrap(t)],
      magFilter: bits & 1 ? "nearest" : "linear",
      minFilter: bits & 2 ? "nearest" : "linear",
      mipmapFilter: bits & 4 ? "linear" : "nearest",
    });
  }
  private get directLimit() { return this.samplerLimit - this.own.length - Number(this.cubes > 0); }
  /** How many layers the array for the rest can have. A table has no rest. */
  private get spare() { return this.tabled ? 0 : Math.max(0, this.bank.limit - 1); }
  get direct() {
    if (this.tabled) return this.count;
    const n = this.max;
    return this.count > n ? n - 1 : Math.min(this.count, this.directLimit);
  }
  get packed() { return this.count - this.direct; }
  // LOD and visibility often add or drop a single texture. Grow the
  // binding layout geometrically, keeping the real table and the exact
  // array boundary unchanged. No extra textures or copies are allocated.
  get bindings(): number | "table" {
    if (this.tabled && this.count) return "table";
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
  /** Whether a texture can have a binding of this type. (One that nothing has drawn into yet is not there.) */
  private fits(gpu: GPUTexture | undefined, type: string): gpu is GPUTexture {
    const { sampleCount, dimension, depthOrArrayLayers: layers, usage, format } = gpu ?? {} as Partial<GPUTexture>;
    return sampleCount === 1 && !!(usage! & GPUTextureUsage.TEXTURE_BINDING) &&
      dimension === (type.startsWith("texture_3d") ? "3d" : "2d") && (/array|3d/.test(type) || layers === (type.includes("cube") ? 6 : 1)) &&
      // (Samplers of volumes filter.)
      (type !== "texture_3d<f32>" || !format!.includes("32float") || this.filtersFloats) &&
      (type.includes("depth") ? /^depth/ : type.includes("u32") ? /uint$/ : type.includes("i32") ? /sint$/ : /float$|norm(-srgb)?$|^rgb9/).test(format!);
  }
  private filterable(gpu: GPUTexture | undefined, layers: number): gpu is GPUTexture {
    return !!gpu && gpu.sampleCount === 1 && gpu.dimension === "2d" && gpu.depthOrArrayLayers === layers &&
      !!(gpu.usage & GPUTextureUsage.TEXTURE_BINDING) && !unfilterable.test(gpu.format) &&
      (!gpu.format.includes("32float") || this.filtersFloats);
  }
  add(t?: THREE.Texture | null) {
    return t ? this.seen.get(t) ?? this.place(t) : 0;
  }
  private skip(t: THREE.Texture) {
    this.skipped++;
    this.seen.set(t, 0);
    return 0;
  }
  // Its first use in this view.
  private place(t: THREE.Texture) {
    // A previously rendered atlas is a regular queue-ordered input. Borrow
    // its resolved view, never initialize a target or sample our own output.
    if ((t as THREE.FramebufferTexture).isFramebufferTexture) return this.skip(t);
    const current = this.renderer.getRenderTarget?.(), depth = (t as THREE.DepthTexture).isDepthTexture;
    if (depth && current && (current.depthTexture === t || t.renderTarget === current)) return this.skip(t);
    if (t.isRenderTargetTexture) {
      // CubeRenderTarget in r187 replaces its default texture without
      // populating texture.renderTarget. Check the actual output attachments
      // for feedback even when the reverse link is missing.
      if (current?.textures.includes(t) || (current && t.renderTarget === current)) return this.skip(t);
      if (!(t as THREE.CubeTexture).isCubeTexture && !t.renderTarget?.textures.includes(t)) return this.skip(t);
    }
    const type = ownType(t, this.filtersFloats);
    if (type) {
      const remaining = this.budget(this.cubes, this.own.length + 1);
      const image = t.image as { width?: number; height?: number; depth?: number } | null;
      const drawn = t.isRenderTargetTexture || depth;
      if (this.own.length >= 8 || this.own.length + 3 > this.samplerLimit || remaining < 1 || this.count > remaining + this.spare ||
          !drawn && !(image?.width && image.height && (image.depth || type.startsWith("texture_2d<")))) return this.skip(t);
      if (!drawn) this.renderer.initTexture(t);
      const gpu = this.view(t);
      if (!this.fits(gpu, type)) return this.skip(t);
      const slot = this.fields.add(this.device, t, gpu, type);
      this.seen.set(t, slot);
      return slot;
    }
    // Negative slots are native cube views. A CubeCamera updates the same
    // resource in the GPU queue. Never upload it again or read it back.
    if ((t as THREE.CubeTexture).isCubeTexture) {
      const remaining = this.budget(this.cubes + 1);
      if (this.cubes >= 8 || remaining < 1 || this.count > remaining + this.spare) return this.skip(t);
      if (!t.isRenderTargetTexture) {
        if (!Array.isArray(t.image) || t.image.length !== 6 || t.image.some(face => !face)) return this.skip(t);
        this.renderer.initTexture(t);
      }
      const gpu = this.view(t);
      if (!this.filterable(gpu, 6) || gpu.width !== gpu.height) return this.skip(t);
      const slot = -this.probes.push(gpu);
      this.seen.set(t, slot);
      return slot;
    }
    const image = t.image as { width?: number; height?: number } | null;
    if (!this.max || this.count >= this.max + this.spare || (!Number.isInteger(t.channel) || t.channel < 0 || t.channel > 3) ||
        (t as THREE.VideoTexture).isVideoTexture || !image?.width || !image?.height) return this.skip(t);
    if (!t.isRenderTargetTexture) this.renderer.initTexture(t);
    const gpu = this.view(t);
    if (!this.filterable(gpu, 1)) return this.skip(t);
    const slot = this.count++;
    this.textures[slot] = gpu;
    this.images[slot] = t;
    this.seen.set(t, slot + 1);
    return slot + 1;
  }
  upload() {
    this.textures.length = this.images.length = this.count;
    const first = this.direct, before = this.version;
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
      const flags = wrap(t.wrapS) + 4 * wrap(t.wrapT) + 16 * t.channel + 64*Number(mag);
      let layer = 0;
      if (i < first) {
        const sampler = this.filter(Number(mag) + 2*Number(min) + 4*Number(mip), t.wrapS, t.wrapT, t.anisotropy);
        if (this.boundFilters[i] !== sampler) { this.boundFilters[i] = sampler; this.version++; }
        if (this.tabled) layer = this.samplerNumber(sampler);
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
    if (this.tabled && this.version !== before) this.images2D = this.bound.slice();
    const bytes = this.transforms.upload(this.device);
    if (buffer !== this.transforms.buffer) this.version++;
    return bytes;
  }
  private samplerNumber(sampler: GPUSampler) {
    const known = this.samplers.indexOf(sampler);
    if (known >= 0) return known;
    if (this.samplers.length === textureTable.samplers) return 0;
    return (this.samplers = [...this.samplers, sampler]).length - 1;
  }
  resources() {
    const found: Resources = this.fields.resources();
    if (this.cubes || this.packed) found.linearSampler = this.filter(4, THREE.RepeatWrapping);
    this.boundProbes.forEach((texture, i) => { found[`probe${i}`] = texture; });
    if (!this.count) return found;
    found.transforms = this.transforms.buffer;
    const { bindings } = this;
    if (bindings === "table") return { ...found, images: this.images2D, filters: this.samplers };
    for (let i = 0; i < bindings; i++) {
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
    this.images2D = this.samplers = [];
    this.boundProbes.length = this.probes.length = 0;
    this.seen.clear();
  }
}
