// Additional interpolants travel once per geometry layout. Preserve the
// original index buffer, including nonzero group offsets. Each input costs
// one vec4 per unique vertex OR per source instance, never per TLAS copy.
import * as T from "three/webgpu";
import type { HybridAttribute } from "../../types.ts";
import { TriangleTable, type TriangleBlock } from "./triangles.ts";

type Attribute = NonNullable<HybridAttribute["source"]>;
const raw = (a: Attribute) => a instanceof T.InterleavedBufferAttribute ? a.data : a;
export function divisor(a: Attribute, instanced = false) {
  const v = raw(a);
  if (v instanceof T.InstancedBufferAttribute || v instanceof T.InstancedInterleavedBuffer) return v.meshPerAttribute;
  return Number(instanced || !!(a as T.InstancedBufferAttribute).isInstancedBufferAttribute);
}

// RenderObject.getDrawParameters gives the geometry precedence over
// Mesh.count. The default Infinity has no finite buffer layout, so infer
// the available capacity from divisors when the application left it unset.
export function drawInstances(o: T.Mesh | T.Sprite | T.Line | T.Points) {
  const g=o.geometry;
  let count = (o as T.Mesh).count ?? 1;
  if (g instanceof T.InstancedBufferGeometry) {
    count = g.instanceCount;
    if (count === Infinity) {
      for (const a of Object.values(g.attributes)) {
        const stride = divisor(a);
        if (stride > 0) count = Math.min(count,a.count*stride);
      }
      if (count === Infinity) count = 1;
    }
  }
  return Number.isFinite(count) ? Math.max(0,Math.floor(count)) : 0;
}

/** Whether compute shaders can write an attribute. What the CPU has of it is then only its first content. (`storage`
 * says so of an ordinary attribute as well.) */
export function stored(a: Attribute | undefined): a is T.StorageBufferAttribute {
  const s = a as T.StorageBufferAttribute & T.StorageInstancedBufferAttribute | undefined;
  return !!(s?.isStorageBufferAttribute || s?.isStorageInstancedBufferAttribute) && s!.array.BYTES_PER_ELEMENT === 4;
}
/** Whether only the GPU has where the vertices of a mesh are, or how they face. */
export const storedVertices = (g: T.BufferGeometry) => stored(g.getAttribute("position")) || stored(g.getAttribute("normal"));
const own = (a: Attribute) => a instanceof T.StorageBufferAttribute || a instanceof T.StorageInstancedBufferAttribute;

export type Dependency = { name: string; source?: Attribute; instanced?: boolean; signature: number };
/** The number of components, below zero for a value of each instance. A storage attribute has four more. */
export function inputShape(g: T.BufferGeometry, instances: number, name: string, source?: Attribute, instanced?: boolean) {
  const a = source ?? g.getAttribute(name);
  if (!a || a.itemSize < 1 || a.itemSize > 4 || !Number.isInteger(a.itemSize) ||
      (own(a) && !stored(a)) || !(a instanceof T.BufferAttribute || a instanceof T.InterleavedBufferAttribute)) return 0;
  const d = divisor(a,instanced);
  if (!Number.isSafeInteger(d) || d < 0 || !Number.isSafeInteger(a.count) ||
      a.count < (d ? Math.ceil(instances/d) : g.getAttribute("position").count)) return 0;
  const size = own(a) ? a.itemSize+4 : a.itemSize;
  return d ? -size : size;
}

/** What a program asks of the mesh that it is on, and the answers. */
export type MeshTrait = "pose" | "instances";
export type MeshTraits = Partial<Record<MeshTrait, boolean>>;
export function hasTrait(o: T.Object3D | undefined, trait: MeshTrait) {
  if (trait === "instances") return o instanceof T.InstancedMesh;
  const morphs = (o as T.Mesh | undefined)?.geometry?.morphAttributes;
  return o instanceof T.SkinnedMesh || !!morphs?.position || !!morphs?.normal;
}

export function resolver(g: T.BufferGeometry, instances: number, reads: Dependency[]) {
  return (name: string, source?: Attribute, instanced?: boolean) => {
    const signature = inputShape(g,instances,name,source,instanced);
    if (!reads.some(d => d.name === name && d.source === source && d.instanced === instanced)) {
      reads.push({ name,source,instanced,signature });
    }
    if (!signature) return;
    const a = source ?? g.getAttribute(name), size = Math.abs(signature);
    return { name, size: size > 4 ? size-4 : size, instanced: signature < 0, source, ...(stored(a) && { storage: a }) };
  };
}

export function writeAttribute(data: Float32Array, offset: number, a: Attribute, k: number) {
  data[offset] = a.getX(k);
  data[offset+1] = a.itemSize > 1 ? a.getY(k) : 0;
  data[offset+2] = a.itemSize > 2 ? a.getZ(k) : 0;
  data[offset+3] = a.itemSize > 3 ? a.getW(k) : 1;
}

type Slot = TriangleBlock & {
  inputs: Attribute[];
  divisors: number[];
  versions: number[];
  index: T.BufferAttribute | null;
  indexVersion?: number;
  channels: number[];
};

type AttributeLayout = { key: string; columns: HybridAttribute[]; channels: number[] };
const noColumns: readonly HybridAttribute[] = [];

export class HitAttributes extends TriangleTable<Slot> {
  // Compiled declarations are immutable. Geometry bindings are checked
  // separately, even if their column arrangement has not changed.
  private readonly plans = new WeakMap<readonly HybridAttribute[], Map<number,AttributeLayout>>();
  private readonly layouts = new Map<string,WeakMap<T.BufferGeometry,Slot>>();
  private readonly usedLayouts = new Set<string>();
  private readonly ids = new WeakMap<Attribute,number>();
  private id = 0;
  private key(a: HybridAttribute) {
    if (!a.source) return a.name;
    if (!this.ids.has(a.source)) this.ids.set(a.source,++this.id);
    return this.ids.get(a.source)!;
  }

  begin() {
    super.begin();
    this.usedLayouts.clear();
  }

  layout(limit: number) {
    super.layout(limit);
    // bufferAttribute() can introduce a fresh source every frame.
    // Keep only layouts that actually still address live triangle blocks.
    for (const key of this.layouts.keys()) if (!this.usedLayouts.has(key)) this.layouts.delete(key);
  }

  private plan(declared: readonly HybridAttribute[], uvMask: number) {
    let variants = this.plans.get(declared);
    if (!variants) this.plans.set(declared,variants=new Map());
    const previous = variants.get(uvMask);
    if (previous) return previous;
    const columns = declared.slice();
    const channels = [0,0,0];
    for (let channel = 1; channel <= 3; channel++) {
      if (!(uvMask & (1 << channel))) continue;
      const name = "uv" + channel;
      let id = columns.findIndex(a => !a.source && a.name === name);
      if (id < 0) id = columns.push({ name,size:2,instanced:false }) - 1;
      channels[channel-1] = id+1;
    }
    const key = JSON.stringify([channels,columns.map(a=>[this.key(a),a.instanced])]);
    const plan = {key, columns, channels};
    variants.set(uvMask,plan);
    return plan;
  }

  add(g: T.BufferGeometry, declared: readonly HybridAttribute[] | undefined, uvMask: number) {
    // Only additional UV channels with a usable source get a column.
    let mask = uvMask & 0b1110;
    for (let i=1; mask && i<=3; i++) {
      if ((mask & (1<<i)) && inputShape(g,1,"uv"+i) !== 2) mask &= ~(1<<i);
    }
    if (declared?.length || mask) return this.block(g, declared ?? noColumns, mask);
  }

  private block(g: T.BufferGeometry, declared: readonly HybridAttribute[], uvMask: number) {
    const {key, columns, channels} = this.plan(declared,uvMask);
    this.usedLayouts.add(key);
    let cache = this.layouts.get(key);
    if (!cache) this.layouts.set(key, cache = new WeakMap());
    const known = cache.get(g);
    if (known?.frame === this.frame) return known;
    const index = g.index;
    let changed = !known || known.index !== index || known.indexVersion !== index?.version ||
      index?.usage === T.DynamicDrawUsage;
    let length = 1 + columns.length;
    let indexed = false;
    for (let i=0; i<columns.length; i++) {
      const col = columns[i];
      const input = col.source ?? g.getAttribute(col.name);
      const stride = divisor(input,col.instanced);
      indexed ||= !stride;
      length += input.count;
      if (!changed && known) {
        const source = raw(input);
        changed = input !== known.inputs[i] || stride !== known.divisors[i] ||
          source.version !== known.versions[i] || source.usage === T.DynamicDrawUsage;
      }
    }
    if (index && indexed) length += Math.floor(index.count/3);
    const b = this.claim(cache,g,length);
    if (changed || b !== known) {
      b.dirty = true;
      b.inputs = columns.map(a => a.source ?? g.getAttribute(a.name));
      b.divisors = b.inputs.map((a,k) => divisor(a,columns[k].instanced));
      b.versions = b.inputs.map(a => raw(a).version);
      b.index = index;
      b.indexVersion = index?.version;
      b.channels = channels;
    }
    return b;
  }

  protected encode(b: Slot, data: Uint32Array) {
    const out = new Float32Array(data.buffer,data.byteOffset,data.length);
    const at = b.offset*4;
    data.set(b.channels,at);
    let cursor = 1+b.inputs.length;
    data[at+3] = 0;
    if (b.index && b.divisors.some(d=>!d)) {
      data[at+3] = cursor;
      const ix = b.index.array;
      for (let j=0; j+2<ix.length; j+=3) {
        const o = at+4*cursor++;
        data[o] = ix[j]; data[o+1] = ix[j+1]; data[o+2] = ix[j+2];
      }
    }
    b.inputs.forEach((a,j) => {
      data[at+4*(j+1)] = cursor;
      data[at+4*(j+1)+1] = b.divisors[j];
      for (let k=0; k<a.count; k++) writeAttribute(out, at+4*cursor++, a, k);
    });
  }
}

export const attributesWGSL = /* wgsl */ `
@group(0) var<storage, read> interpolants: array<vec4u>;

// The address is one-based so a regular surface can share the same shader.
fn readAttribute(address: u32, tri: u32, b: vec2f, instance: u32, column: u32) -> vec4f {
  if (address == 0u) { return vec4f(0); }
  let block = address-1u;
  let desc = interpolants[address+column];
  let data = block+desc.x;
  if (desc.y != 0u) { return bitcast<vec4f>(interpolants[data+instance/desc.y]); }
  let indices = interpolants[block].w;
  var vertices = vec3u(3u*tri)+vec3u(0,1,2);
  if (indices > 0u) { vertices = interpolants[block+indices+tri].xyz; }
  return bitcast<vec4f>(interpolants[data+vertices.x])*(1.0-b.x-b.y)
    + bitcast<vec4f>(interpolants[data+vertices.y])*b.x + bitcast<vec4f>(interpolants[data+vertices.z])*b.y;
}
`;

// Set once at the start of each standard surface or coverage evaluation.
// Explicit TSL coordinates bypass this lookup, including texture(..., uv(1)).
export const channelsWGSL = /* wgsl */ `
var<private> uvAddress: u32;
var<private> uvTriangle: u32;
var<private> uvBary: vec2f;
fn setChannels(row: MaterialRow, tri: u32, b: vec2f) {
  uvAddress = u32(row.inputs.x);
  uvTriangle = u32(row.inputs.y)+tri;
  uvBary = b;
}
fn uvChannel(uv: vec2f, channel: u32) -> vec2f {
  if (channel == 0u || uvAddress == 0u) { return uv; }
  let id = interpolants[uvAddress-1u][channel-1u];
  if (id == 0u) { return uv; }
  return readAttribute(uvAddress,uvTriangle,uvBary,0u,id-1u).xy;
}
`;
