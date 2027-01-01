// Additional interpolants travel once per geometry layout. Preserve the
// original index buffer, including nonzero group offsets. Each input costs
// one vec4 per unique vertex OR per source instance, never per TLAS copy.
import * as T from "three/webgpu";
import type { HybridAttribute } from "../../types.ts";
import { TriangleTable, type DrawRange, type TriangleBlock } from "./triangles.ts";

/** The fields of a vertex of a virtual mesh, as `clusterAttribute` knows them (tables/materials/clusters.ts). */
const clusterFields: Readonly<Record<string, number>> = { position: 1, normal: 2, uv: 3, surf: 4, paint: 5 };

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

/** The version of an attribute that three.js has sent, or undefined before the first time. "always": it sends the values for
 * every draw, so the GPU has whatever is written to them. */
export type Sent = "always" | number | undefined;
/** Where someone has written into the array of an attribute. */
export type Range = { start: number; count: number };

/** Tells what has been written to an attribute since the last look at it. */
export class Written {
  private version = 0;
  private sent: Sent = "always";

  /** None: nobody has written anything that the GPU will have. Undefined: it can be anywhere. Three.js empties its
   * list, which this is, when it sends the ranges. So they are all there if it has sent nothing since the last look but what
   * was there then. */
  look({ version, updateRanges }: T.BufferAttribute | T.InterleavedBuffer, sent: Sent): readonly Range[] | undefined {
    const { version: seen, sent: before } = this;
    this.version = version;
    this.sent = sent;
    // The first time it sends the whole array, with what nobody has told of.
    if (sent === "always" || typeof sent !== typeof before) return;
    if (version === seen) return none;
    if ((sent ?? 0) <= seen && updateRanges.length) return updateRanges;
  }
}
const none: readonly Range[] = [];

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
const built = new Set(["position", "normal", "uv", "color"]);
/** The number of components, below zero for a value of each instance. A storage attribute has four more. */
export function inputShape(g: T.BufferGeometry, instances: number, name: string, source?: Attribute, instanced?: boolean) {
  const a = source ?? g.getAttribute(name);
  // What compute makes of a mesh has no numbers here: only the records that it writes itself (`TessellatedGeometry`).
  if ((g as { isTessellatedGeometry?: boolean }).isTessellatedGeometry && !built.has(name) && !(source && own(source))) return 0;
  if (!a || a.itemSize < 1 || a.itemSize > 4 || !Number.isInteger(a.itemSize) ||
      (own(a) && !stored(a)) || !(a instanceof T.BufferAttribute || a instanceof T.InterleavedBufferAttribute)) return 0;
  const d = divisor(a,instanced);
  if (!Number.isSafeInteger(d) || d < 0 || !Number.isSafeInteger(a.count) ||
      a.count < (d ? Math.ceil(instances/d) : g.getAttribute("position").count)) return 0;
  const size = own(a) ? a.itemSize+4 : a.itemSize;
  return d ? -size : size;
}

/** What a program asks of the mesh that it is on, and the answers. */
export type MeshTrait = "pose" | "instances" | "instanceColor" | "batchColor";
export type MeshTraits = Partial<Record<MeshTrait, boolean>>;
export function hasTrait(o: T.Object3D | undefined, trait: MeshTrait) {
  if (trait === "instances") return o instanceof T.InstancedMesh;
  // To rays the objects of a batch are copies.
  const batch = (o as { batch?: T.BatchedMesh & { _colorsTexture?: T.Texture | null } } | undefined)?.batch;
  if (trait === "batchColor") return !!batch?._colorsTexture;
  if (trait === "instanceColor") return !batch && o instanceof T.InstancedMesh && !!o.instanceColor;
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

/** So many steps from one side of a geometry to the other. */
const steps = 2 ** 21 - 1;
/** Whether a column has room for the place of each vertex. */
const placed = ({ name, source, size, instanced }: HybridAttribute) => !source && !instanced && size === 2 && /^uv[1-3]$/.test(name);

/** Writes where the vertices of a column of `size` rows are into the last two numbers of each row, in 21 bits for each axis.
 * Returns the steps in a unit of length, or zero without any. */
function writePlaces(data: Uint32Array, at: number, size: number, p: Attribute) {
  const count = Math.min(size, p.count), axes = [p.getX, p.getY, p.getZ] as const;
  const from = [0, 0, 0];
  let extent = 0;
  for (const [axis, read] of axes.entries()) {
    let low = Infinity, high = -Infinity;
    for (let k = 0; k < count; k++) {
      const v = read.call(p, k);
      low = Math.min(low, v);
      high = Math.max(high, v);
    }
    from[axis] = low;
    extent = Math.max(extent, high - low);
  }
  const scale = steps / extent;
  if (!(extent > 0) || !Number.isFinite(scale)) return 0;
  for (let k = 0; k < count; k++, at += 4) {
    const x = Math.round((p.getX(k) - from[0]) * scale), y = Math.round((p.getY(k) - from[1]) * scale),
      z = Math.round((p.getZ(k) - from[2]) * scale);
    data[at + 2] = x | y << 21;
    data[at + 3] = y >>> 11 | z << 10;
  }
  return scale;
}

type Slot = TriangleBlock & {
  inputs: Attribute[];
  divisors: number[];
  versions: number[];
  index: T.BufferAttribute | null;
  indexVersion?: number;
  channels: number[];
  /** The columns that have the places of the vertices, and where these are from. */
  places: boolean[];
  /** Where the pool of virtual meshes has the same, or 0. */
  fields: number[];
  position?: Attribute;
  positionVersion?: number;
};

type AttributeLayout = { key: string; columns: HybridAttribute[]; channels: number[]; places: boolean[]; fields: number[] };
const noColumns: readonly HybridAttribute[] = [];

export class HitAttributes extends TriangleTable<Slot> {
  protected readonly part = undefined;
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
    const plan = {key, columns, channels, places: columns.map(placed), fields: columns.map(a => a.source ? 0 : clusterFields[a.name] ?? 0)};
    variants.set(uvMask,plan);
    return plan;
  }

  /** `drawn`: which triangles need their vertices, or all of them. */
  add(g: T.BufferGeometry, declared: readonly HybridAttribute[] | undefined, uvMask: number, drawn?: DrawRange) {
    // Only additional UV channels with a usable source get a column.
    let mask = uvMask & 0b1110;
    for (let i=1; mask && i<=3; i++) {
      if ((mask & (1<<i)) && inputShape(g,1,"uv"+i) !== 2) mask &= ~(1<<i);
    }
    if (declared?.length || mask) return this.block(g, declared ?? noColumns, mask, drawn);
  }

  private block(g: T.BufferGeometry, declared: readonly HybridAttribute[], uvMask: number, drawn?: DrawRange) {
    const {key, columns, channels, places, fields} = this.plan(declared,uvMask);
    this.usedLayouts.add(key);
    let cache = this.layouts.get(key);
    if (!cache) this.layouts.set(key, cache = new WeakMap());
    const known = cache.get(g);
    if (this.has(known, drawn)) return known!;
    const index = g.index;
    let changed = !known || known.index !== index || known.indexVersion !== index?.version ||
      index?.usage === T.DynamicDrawUsage;
    let rest = 1 + columns.length;
    let indexed = false;
    const p = places.includes(true) ? g.getAttribute("position") : undefined;
    if (!changed && known && p) {
      const source = raw(p);
      changed = p !== known.position || source.version !== known.positionVersion || source.usage === T.DynamicDrawUsage;
    }
    for (let i=0; i<columns.length; i++) {
      const col = columns[i];
      const input = col.source ?? g.getAttribute(col.name);
      const stride = divisor(input,col.instanced);
      indexed ||= !stride;
      rest += input.count;
      if (!changed && known) {
        const source = raw(input);
        changed = input !== known.inputs[i] || stride !== known.divisors[i] ||
          source.version !== known.versions[i] || source.usage === T.DynamicDrawUsage;
      }
    }
    // Only the list of the vertices is by triangles.
    const b = this.claim(cache, g, index && indexed ? Math.floor(index.count/3) : 0, 1, drawn, rest);
    if (changed || b !== known) {
      b.dirty = true;
      b.inputs = columns.map(a => a.source ?? g.getAttribute(a.name));
      b.divisors = b.inputs.map((a,k) => divisor(a,columns[k].instanced));
      b.versions = b.inputs.map(a => raw(a).version);
      b.index = index;
      b.indexVersion = index?.version;
      b.channels = channels;
      b.places = places;
      b.fields = fields;
      b.position = p;
      b.positionVersion = p && raw(p).version;
    }
    return b;
  }

  protected encode(b: Slot, data: Uint32Array, at: number) {
    const out = new Float32Array(data.buffer,data.byteOffset,data.length);
    data.set(b.channels,at);
    let cursor = 1+b.inputs.length;
    data[at+3] = 0;
    if (b.index && b.divisors.some(d=>!d)) {
      data[at+3] = cursor;
      const ix = b.index.array;
      for (let j=3*b.first; j<3*b.end; j+=3) {
        const o = at+4*cursor++;
        data[o] = ix[j]; data[o+1] = ix[j+1]; data[o+2] = ix[j+2];
      }
    }
    b.inputs.forEach((a,j) => {
      data[at+4*(j+1)] = cursor;
      data[at+4*(j+1)+1] = b.divisors[j];
      data[at+4*(j+1)+3] = b.fields[j];
      const rows = at+4*cursor;
      for (let k=0; k<a.count; k++) writeAttribute(out, at+4*cursor++, a, k);
      out[at+4*(j+1)+2] = b.places[j] && !stored(b.position) ? writePlaces(data, rows, a.count, b.position!) : 0;
    });
  }
}

export const attributesWGSL = (clusters = false) => /* wgsl */ `
@group(0) var<storage, read> interpolants: array<vec4u>;

// The address is one-based so a regular surface can share the same shader.
fn readAttribute(address: u32, tri: u32, b: vec2f, instance: u32, column: u32) -> vec4f {
  if (address == 0u) { return vec4f(0); }
  let block = address-1u;
  let desc = interpolants[address+column];
  let data = block+desc.x;
  if (desc.y != 0u) { return bitcast<vec4f>(interpolants[data+instance/desc.y]); }
  ${clusters ? "if (clustered(tri)) { return clusterAttribute(tri, b, desc.w); }" : ""}
  let indices = interpolants[block].w;
  var vertices = vec3u(3u*tri)+vec3u(0,1,2);
  if (indices > 0u) { vertices = interpolants[block+indices+tri].xyz; }
  return bitcast<vec4f>(interpolants[data+vertices.x])*(1.0-b.x-b.y)
    + bitcast<vec4f>(interpolants[data+vertices.y])*b.x + bitcast<vec4f>(interpolants[data+vertices.z])*b.y;
}
`;

/** What a pixel covers of a column with the places of the vertices. (`known`: there are attributes at all.) */
export const columnPixelWGSL = (known: boolean, clusters = false) => /* wgsl */ `
// The two sides of the pixel on the surface and the normal there, in the space of the object.
var<private> uvSides: mat2x3f;
var<private> uvNormal: vec3f;
// Or only its size, from zero on.
var<private> uvSize: f32;
fn vertexPlace(v: vec4u) -> vec3f {
  return vec3f(vec3u(v.z & 0x1fffffu, (v.z >> 21u) | ((v.w & 0x3ffu) << 11u), v.w >> 10u));
}
fn columnPixel(address: u32, tri: u32, column: u32) -> mat2x2f {${known ? `
  if (address == 0u${clusters ? " || clustered(tri)" : ""}) { return mat2x2f(); }
  let desc = interpolants[address+column];
  let data = address-1u+desc.x;
  let indices = interpolants[address-1u].w;
  var vertices = vec3u(3u*tri)+vec3u(0,1,2);
  if (indices > 0u) { vertices = interpolants[address-1u+indices+tri].xyz; }
  let a = interpolants[data+vertices.x];
  let b = interpolants[data+vertices.y];
  let c = interpolants[data+vertices.z];
  let u = vertexPlace(b)-vertexPlace(a);
  let v = vertexPlace(c)-vertexPlace(a);
  let n = cross(u,v);
  let area = dot(n,n);
  let scale = bitcast<f32>(desc.z);
  if (scale == 0.0 || area < 1.0) { return mat2x2f(); }
  // How fast each coordinate changes along the triangle.
  let st = bitcast<vec2f>(a.xy);
  let s = bitcast<vec2f>(b.xy)-st;
  let t = bitcast<vec2f>(c.xy)-st;
  let rate = mat2x3f(cross(v,n),cross(n,u)) * (mat2x2f(s.x,t.x,s.y,t.y) * (scale/area));
  if (uvSize >= 0.0) { return mat2x2f(length(rate[0])*uvSize,0,0,length(rate[1])*uvSize); }
  // The places are those without a pose. Turn the pixel back with the triangle, by the shortest way.
  let to = n * inverseSqrt(area);
  let rest = select(-to,to,dot(to,uvNormal) >= 0.0);
  let turn = (rest+uvNormal) / (1.0+dot(rest,uvNormal));
  return mat2x2f((uvSides[0]-turn*dot(rest,uvSides[0]))*rate,(uvSides[1]-turn*dot(rest,uvSides[1]))*rate);` : " return mat2x2f(); "}
}
`;
