// Local-space positionNode for the native hybrid pass. A single, tightly
// packed GPU result drives the visible surface, depth/normal pass and BLAS.
import * as T from "three/webgpu";
import type { RenderGraph } from "../../graph/graph.ts";
import { Kernels, Shader, type Bindable, type ErrorOf, type Kernel } from "../../graph/shader.ts";
import { array, f32, struct, u32, vec4f, vec4u, type View } from "../../graph/struct.ts";
import { InstanceVertices, ObjectVertices, instanceNormalWGSL, trianglesPerCopy } from "../../scene/instance-vertices.ts";
import { isBatched, ObjectCopies, type ObjectLayout } from "../../scene/batched.ts";
import { drawInstances, stored } from "../../scene/attributes.ts";
import { MeshPose, poseWords, skinningWGSL } from "../../scene/pose.ts";
import { DeformationInputs } from "./deform-inputs.ts";
import { Fn, batchIndirectIndex, floatBitsToUint, instanceIndex, modelWorldMatrix, positionLocal, storage, uniform as nodeUniform, varying,
  vec3, vec4, vertexIndex } from "three/tsl";
import { compileNodeMaterial, withPositionVaryings } from "../../../tsl.ts";
import { sourceGraph } from "../../shared/source.ts";
import { writes } from "../../../three-compat.ts";
import type { NodeMaterialFrame, VertexResource } from "../../../types.ts";
import type { HitNormals } from "../../tables/normals.ts";
import type { HitCorners } from "../../tables/textures/surface.ts";
import type { TSLVertex as Vertex } from "../../../tsl-placement.ts";

type Attribute = T.BufferAttribute | T.InterleavedBufferAttribute;
type Surface = T.MeshStandardNodeMaterial;
/** `rest`: it only has the displacement map, which comes before the matrix of a copy. */
type Program = Vertex & { rest?: boolean };
/** What the rays read of a mesh besides its positions. */
type Hit = { normal?: ReturnType<HitNormals["add"]>; attr?: ReturnType<HitCorners["add"]> };
type Draw = NonNullable<ReturnType<T.WebGPURenderer["getRenderObjectFunction"]>>;
type ReadStorage = (attribute: T.BufferAttribute) => GPUBuffer;
type ImageBinding = { gpu: GPUTexture; sampler: GPUSampler; key: string };

function wrap(mode: T.Wrapping): GPUAddressMode {
  return mode === T.RepeatWrapping ? "repeat" : mode === T.MirroredRepeatWrapping ? "mirror-repeat" : "clamp-to-edge";
}

function samplerInfo(t: T.Texture): GPUSamplerDescriptor {
  const nearest = t.minFilter === T.NearestFilter || t.minFilter === T.NearestMipmapNearestFilter ||
    t.minFilter === T.NearestMipmapLinearFilter;
  const mip = t.minFilter === T.LinearMipmapLinearFilter || t.minFilter === T.NearestMipmapLinearFilter;
  return { addressModeU:wrap(t.wrapS), addressModeV:wrap(t.wrapT),
    addressModeW:wrap((t as T.Data3DTexture).wrapR ?? T.ClampToEdgeWrapping), minFilter: nearest ? "nearest" : "linear",
    magFilter: t.magFilter === T.NearestFilter ? "nearest" : "linear", mipmapFilter: mip ? "linear" : "nearest" };
}

export function placedVertex(o:T.Mesh, vertex:Program) {
  // The camera draws a batch as it is. Only what comes after their matrices can give the objects different forms.
  if (o instanceof ObjectCopies) return !vertex.rest;
  if (o instanceof T.InstancedMesh || drawInstances(o) > 1) return true;
  if (vertex.attributes) for (const { instanced } of vertex.attributes) if (instanced) return true;
  return false;
}

function invalidInput(g: T.BufferGeometry, channel: string, width: number, count: number) {
  const a = g.getAttribute(channel);
  return !a || a.count < count || a.itemSize < width || a instanceof T.InstancedBufferAttribute ||
    (a instanceof T.StorageBufferAttribute && !stored(a));
}

/** A standard attribute of a geometry that compute shaders write, so that only the GPU has its values. */
type Stream = { name: "position" | "normal" | "uv"; source: T.StorageBufferAttribute; size: number; scalar: string };
const noStreams: readonly Stream[] = [];
export function storedStreams(g: T.BufferGeometry) {
  let streams: Stream[] | undefined;
  for (const name of ["position", "normal", "uv"] as const) {
    const source = g.getAttribute(name);
    if (!stored(source)) continue;
    const { array, itemSize: size } = source;
    const scalar = array instanceof Float32Array ? "f32" : array instanceof Uint32Array ? "u32" : "i32";
    (streams ??= []).push({ name, source, size, scalar });
  }
  return streams ?? noStreams;
}

const declareStream = ({ name, size, scalar }: Stream) =>
  `@group(0) var<storage,read> ${name}Stream: array<${size > 1 ? `vec${size}<${scalar}>` : scalar}>;\n`;
/** Puts the values into `a: Source`, the copy that the CPU has made of vertex `k`. */
function readStream({ name, size }: Stream) {
  const [x,y,z] = ["x","y","z"].map((c,i) => i < size ? `f32(${name}Stream[k]${size > 1 ? "."+c : ""})` : "0.0");
  if (name === "uv") return `a.posU.w = ${x}; a.normalV.w = ${y};`;
  const to = name === "position" ? "a.posU" : "a.normalV";
  return `${to} = vec4f(${x},${y},${z},${to}.w);`;
}

export function deformationIssue(o: T.Mesh, m: T.Material, vertex: Vertex | null | undefined) {
  // In Three r187 positionNode runs after skinning, morphs and instancing.
  // positionLocal and positionGeometry can then be different inputs.
  const { vertexNode, positionNode } = m as Surface;
  if (!vertex) return vertexNode ? "vertexNode" : positionNode ? "positionNode" : "displacementMap";
  if (o instanceof T.SkinnedMesh && !o.skeleton) return "position-stack";
  const instances = drawInstances(o);
  if (!Number.isSafeInteger(instances) || instances<1) return "position-instance";
  if (o instanceof ObjectCopies) {
    if (vertex.attributes?.some(a => a.instanced)) return "position-input";
  } else if (o instanceof T.InstancedMesh) {
    if (instances>o.instanceMatrix.count ||
        !(o.instanceMatrix.array instanceof Float32Array)) return "position-instance";
  } else if (placedVertex(o,vertex) && (o instanceof T.SkinnedMesh || o.morphTargetInfluences?.length)) {
    return "position-stack";
  }
  const count = o.geometry.getAttribute("position").count;
  const { inputs } = vertex;
  if ((inputs.normal && invalidInput(o.geometry, "normal", 3, count)) ||
      (inputs.uv && invalidInput(o.geometry, "uv", 2, count))) return "position-input";
}

const packNormal = /* wgsl */ `
fn packed(v: vec3f) -> u32 {
  let n = v * inverseSqrt(max(dot(v,v),1e-28));
  let u = vec3u(round((clamp(n,vec3f(-1),vec3f(1))+1.0)*511.0));
  return u.x | (u.y << 10u) | (u.z << 20u);
}
`;
/** What the material's own program reads. */
const motion = (slots:number) => struct("Motion", { params: array(vec4f,slots), clock: f32 });
/** Vertices of one copy, and those that the buffers have room for. The objects of a batch have `count` together. What is
 *  worked out are the vertices from `first` up to `end`. */
const Dimensions = struct("Dimensions", { count: u32, copies: u32, capacity: u32, first: u32, end: u32 });
/** Bits of a number that make a finite one if they are read as a float. */
const TAG = 0x40000000;
/** The object of a batch that a vertex is of: the last one that begins there or before (`ObjectLayout.blocks`). */
const objectWGSL = (table: string) => /* wgsl */ `
fn objectStart(i: u32, k: u32) -> u32 { return bitcast<u32>(result[${table} + 2u*i + k]) & ${TAG-1}u; }
fn objectOf(vertex: u32) -> u32 {
  var low = 0u;
  var high = shape.copies;
  while (high - low > 1u) {
    let middle = (low+high)/2u;
    if (objectStart(middle,0u) <= vertex) { low = middle; } else { high = middle; }
  }
  return low;
}
`;
const inputs = (slots:number) => /* wgsl */ `
${packNormal}
struct Source { posU: vec4f, normalV: vec4f }
struct VertIn { p: vec3f, n: vec3f, uv: vec2f, time: f32, id: u32, restP: vec3f, restN: vec3f, displacementAxis: vec3f, copy: u32 }
${motion(slots).wgsl}${Dimensions.wgsl}@group(0) var<storage,read> source: array<Source>;
@group(0) var<storage,read_write> result: array<f32>;
@group(0) var<uniform> motion: Motion;
@group(0) var<uniform> shape: Dimensions;
`;
type VertexLayout = ReturnType<typeof vertexLayout>;
function positionShader(v: Vertex, layoutInfo: VertexLayout) {
  const {restP,restN,extras,placed,objects,width,targets,morphP,morphN,skin,words,relative,baseColor,morphC,alpha,tint,streams,normals} = layoutInfo;
  const resources = streams.map(declareStream).join("") + (v.resources?.map(({ name, space, type }) =>
    `@group(0) var${space ? `<${space}>` : ""} ${name}: ${type};\n`).join("") ?? "") +
    (v.normal ? "var<private> normalOut: vec3f;\n" : "");
  const input = inputs(layoutInfo.slots);
  const layout = extras.length ? input.replace("normalV: vec4f", "normalV: vec4f, extra: array<vec4f,"+extras.length+">") : input;
  const placement = layoutInfo.placement ? /* wgsl */ `
struct Placement { matrix: mat4x4f, ${width ? "extra: array<vec4f,"+width+">" : ""} }
@group(0) var<storage,read> placement: array<Placement>;
${instanceNormalWGSL}
` : words ? /* wgsl */ `
@group(0) var<storage,read> pose: array<vec4f>;
fn poseMatrix(i: u32) -> mat4x4f { return mat4x4f(pose[i],pose[i+1u],pose[i+2u],pose[i+3u]); }
` : "";
  return layout + resources + placement + (objects ? objectWGSL(`${layoutInfo.table}u*shape.capacity`) : "") + v.helpers + /* wgsl */ `
fn position(i: VertIn) -> vec3f {
  var p = i.p;
${v.code}
  return p;
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) call: vec3u) {
  let id = vec3u(call.x + shape.first, 0, 0);
  if (id.x >= shape.end) { return; }
  ${objects ? `let copy = objectOf(id.x);
  let k = id.x - objectStart(copy,0u) + objectStart(copy,1u);` : `let k = ${placed ? "id.x % shape.count" : "id.x"};
  let copy = ${placed ? "id.x / shape.count" : "0u"};`}
  ${streams.length ? `var a = source[k];
  ${streams.map(readStream).join("\n  ")}` : "let a = source[k];"}
  let uv = vec2f(a.posU.w, 1.0 - a.normalV.w);
  let restP = ${restP >= 0 ? "a.extra["+restP+"].xyz" : "a.posU.xyz"};
  let restN = ${restN >= 0 ? "a.extra["+restN+"].xyz" : "a.normalV.xyz"};
  var local = a.posU.xyz;
  var authored = a.normalV.xyz;
  ${morphC >= 0 ? `let original = ${baseColor < 0 ? "vec4f(1)" : "a.extra["+baseColor+"]"}${
    tint >= 0 ? " * placement[copy].extra["+tint+"]" : ""};
  var color = original;` : ""}
  ${targets ? `for (var i=0u; i<${targets}u; i++) {
    let w = ${placed ? "placement[copy].extra["+(width-Math.ceil(targets/4))+"u+i/4u][i%4u]" : "pose[i/4u][i%4u]"};
    local += w*(source[k].extra[${morphP}u+i].xyz${relative ? "" : " - a.posU.xyz"});
    ${morphN >= 0 ? `authored += w*(source[k].extra[${morphN}u+i].xyz${relative ? "" : " - a.normalV.xyz"});` : ""}
    ${morphC >= 0 ? `color += w*(source[k].extra[${morphC}u+i]${relative ? "" : " - original"});` : ""}
  }` : ""}
  ${skin >= 0 ? skinningWGSL(skin,targets) : ""}
  let axis = authored * inverseSqrt(max(dot(authored,authored),1e-20));
  ${layoutInfo.placement ? `let m = placement[copy].matrix;
  let current = (m * vec4f(local,1)).xyz;
  let normal = placedNormal(m,authored);
  let displacement = (m * vec4f(axis,0)).xyz;` : `let current = local;
  let normal = authored;
  let displacement = axis;`}
  var p = position(VertIn(current,normal,uv,motion.clock,k,restP,restN,displacement,copy));
  // A NaN takes a triangle out of the ray structure, and an update in place
  // can neither remove nor add one. Such a vertex stays where it was before.
  let special = vec3u(0x7f800000u);
  if (any((bitcast<vec3u>(p) & special) == special)) {
    p = select(current, vec3f(0), any((bitcast<vec3u>(current) & special) == special));
  }
  ${layoutInfo.track ? `// Each invocation owns both records for one vertex. Save its
  // displacement before overwriting the previous pose in place.
  let previous = ${layoutInfo.resultWidth}u * shape.capacity + 3u*id.x;
  result[previous] = result[3u*id.x] - p.x;
  result[previous+1u] = result[3u*id.x+1u] - p.y;
  result[previous+2u] = result[3u*id.x+2u] - p.z;` : ""}
  result[3u*id.x] = p.x;
  result[3u*id.x+1u] = p.y;
  result[3u*id.x+2u] = p.z;
  ${normals ? `let total = shape.capacity;
  // Positions retain their native float3 stride. Reuse the same output
  // for authored normals and, when present, linear RGBA vertex colors.
  result[3u*total + id.x] = bitcast<f32>(packed(${v.normal ? "normalOut" : "normal"}) | 0x40000000u);` : ""}
  ${morphC >= 0 ? `let at = 4u*(total+id.x);
  result[at] = color.r;
  result[at+1u] = color.g;
  result[at+2u] = color.b;
  result[at+3u] = ${alpha ? "color.a" : "original.a"};` : ""}
}
`;
}

// Rewrite the geometric normal in the existing hit table. Per-vertex
// shading normals stay authored, just as in Three's position-only override.
// Recompute tangent frames for all combinations of UV and vertex color.
const Layout = struct("Layout", {
  /** From which to which triangle. */
  first: u32,
  faces: u32,
  /** The normals of the first one. */
  start: u32,
  /** Zero without normals, two when the program changes them. */
  authored: u32,
  vertices: u32,
  /** Where the first one has its corners, for each combination of attributes. One higher, so that zero is none. */
  slots: array(vec4u,2),
  /** A bit for each attribute that the program changes. */
  morphed: u32,
  facesPerCopy: u32,
  verticesPerCopy: u32,
});
const faceShader = (uv: boolean, wire: boolean, colors: boolean) => new Shader(faceKey(uv,wire,colors), /* wgsl */ `
${packNormal}
${Layout.wgsl}@group(0) var<storage,read> positions: array<f32>;
@group(0) var<storage,read> indices: array<u32>;
@group(0) var<storage,read_write> normals: array<vec4u>;
@group(0) var<uniform> info: Layout;
${uv || wire || colors ? "@group(0) var<storage,read_write> corners: array<vec4u>;" : ""}
fn surfaceNormal(i: u32) -> u32 {
  return bitcast<u32>(positions[3u*info.vertices+i]) & 0x3fffffffu;
}
${colors ? `
fn vertexColor(i: u32) -> vec4f {
  let at = 4u*(info.vertices+i);
  return vec4f(positions[at],positions[at+1u],positions[at+2u],1.0-positions[at+3u]);
}
fn colorRecord(ids: vec3u) -> vec4u {
  let a = vertexColor(ids.x);
  let b = vertexColor(ids.y);
  let c = vertexColor(ids.z);
  let rgb = max(max(a.rgb,b.rgb),c.rgb);
  let scale = max(1.0,max(rgb.r,max(rgb.g,rgb.b)));
  let factor = vec4f(vec3f(1.0/scale),1.0);
  return vec4u(pack4x8unorm(a*factor),pack4x8unorm(b*factor),pack4x8unorm(c*factor),bitcast<u32>(scale));
}` : ""}
fn vertex(k: u32) -> vec3f {
  return vec3f(positions[k*3u], positions[k*3u+1u], positions[k*3u+2u]);
}
${wire ? `
fn updateEdges(at: u32, b: vec3f, c: vec3f) {
  let scale = max(1e-20,max(length(b),length(c)));
  corners[at] = vec4u(pack2x16float(vec2f(b.x,c.x)/scale),pack2x16float(vec2f(b.y,c.y)/scale),
    pack2x16float(vec2f(b.z,c.z)/scale),(bitcast<u32>(scale) & ~7u) | (corners[at].w & 7u));
}` : ""}
${uv ? `
fn octaves(q: f32) -> i32 { return i32(bitcast<u32>(q * 1.41421356) >> 23u) - 63; }
fn densityCode(q: vec2f) -> u32 {
  let peak = max(q.x,q.y);
  if (!(peak > 0.0 && peak < 3e38)) { return 0u; }
  let k = clamp(octaves(min(peak,1e19)*min(peak,1e19)),1,127);
  // (Along u it can be zero.)
  let ratio = clamp(q.y / max(q.x,1e-4*q.y), 0.000690533966, 1448.15469);
  let cube = ratio*ratio*ratio;
  return u32(k) | (u32(octaves(cube*cube)) << 7u);
}
// The word after the coordinates of encodeUV (surface.ts), from the pose.
fn tangent(at: u32, b: vec3f, c: vec3f) {
  let first = bitcast<vec4f>(corners[at]);
  let last = corners[at+1u];
  let ab = first.zw - first.xy;
  let ac = bitcast<vec2f>(last.xy) - first.xy;
  let det = ab.x*ac.y - ab.y*ac.x;
  let t = (b*ac.y-c*ab.y)*sign(det);
  var oct = t.xy / max(abs(t.x)+abs(t.y)+abs(t.z),1e-30);
  if (t.z < 0.0) { oct = (1.0-abs(oct.yx)) * select(vec2f(-1),vec2f(1),oct >= vec2f(0)); }
  let axis = vec2u(round(127.0*(oct+1.0)));
  let n = cross(b,c);
  let q = (dot(c,c)*ab*ab - 2.0*dot(b,c)*ab*ac + dot(b,b)*ac*ac) / dot(n,n);
  corners[at+1u].z = axis.x | (axis.y << 8u) | (densityCode(q) << 16u) | select(0u,0x40000000u,det<0.0) | (last.z & 0x80000000u);
}` : ""}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  // The records begin with those of the first triangle.
  let row = id.x;
  let k = row + info.first;
  if (k >= info.faces) { return; }
  var start = 3u*k;
  var offset = 0u;
  if (info.facesPerCopy != 0u) {
    let copy = k / info.facesPerCopy;
    start = 3u*(k - copy*info.facesPerCopy);
    offset = copy*info.verticesPerCopy;
  }
  let ids = vec3u(indices[start],indices[start+1u],indices[start+2u]) + vec3u(offset);
  let a = vertex(ids.x);
  let b = vertex(ids.y) - a;
  let c = vertex(ids.z) - a;
  let face = packed(cross(b,c));
  let off = info.start + row;
  if (info.authored == 0u) { normals[off] = vec4u(face); }
  else if (info.authored == 2u) {
    normals[off] = vec4u(surfaceNormal(ids.x),surfaceNormal(ids.y),surfaceNormal(ids.z),face);
  } else { normals[off].w = face; }
  ${colors ? `let color = colorRecord(ids);
  for (var i=2u; i<8u; i++) {
    if ((info.morphed & (1u<<i)) != 0u) {
      corners[info.slots[i/4u][i%4u]-1u+row*(countOneBits(i)+(i&1u))] = color;
    }
  }` : ""}
  ${uv ? `
  let base = info.slots[0];
  if (base.y != 0u) { tangent(base.y-1u+2u*row, b, c); }
  if (base.w != 0u) { tangent(base.w+3u*row, b, c); }` : ""}
  ${wire ? `let edges = info.slots[1];
  if (edges.x != 0u) { updateEdges(edges.x-1u+row,b,c); }
  if (edges.y != 0u) {
    ${uv ? "tangent(edges.y-1u+3u*row,b,c);" : ""}
    updateEdges(edges.y+1u+3u*row,b,c);
  }
  if (edges.z != 0u) { updateEdges(edges.z+2u*row,b,c); }
  if (edges.w != 0u) {
    ${uv ? "tangent(edges.w+4u*row,b,c);" : ""}
    updateEdges(edges.w+2u+4u*row,b,c);
  }` : ""}
}
`);

function dispatch(pass: GPUComputePassEncoder, device: GPUDevice, kernel: Kernel, group: GPUBindGroup, count: number) {
  pass.setPipeline(kernel.pipeline(device));
  pass.setBindGroup(0, group);
  pass.dispatchWorkgroups(Math.ceil(count/64));
}

const uniform = (device: GPUDevice, size: number) =>
  device.createBuffer({size,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});


function same<T>(a: readonly T[], b: readonly T[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** A run of corners. */
type Range = { start: number; count: number };
/** What a draw reads of a geometry: its corners and its vertices, each from the first up to the end. */
type Reads = { corners: [number, number]; vertices: [number, number] };
const read = new WeakMap<T.BufferAttribute, { version: number; runs: Map<string, [number, number]> }>();
/** The levels of detail of a mesh often lie one after the other in the same buffers, and only one of them is drawn. */
function readBy(g: T.BufferGeometry, ranges: readonly Range[]): Reads | undefined {
  const { index } = g, all = (index ?? g.getAttribute("position")).count;
  let from = Infinity, to = 0;
  for (const { start, count } of ranges) { from = Math.min(from, start); to = Math.max(to, start + count); }
  if (!(to > from) || to > all || from % 3 || to % 3 || to - from > 0.8 * all) return;
  if (!index) return { corners: [from, to], vertices: [from, to] };
  let known = read.get(index);
  if (known?.version !== index.version) read.set(index, known = { version: index.version, runs: new Map() });
  const key = `${from} ${to}`;
  let vertices = known.runs.get(key);
  if (!vertices) {
    let low = Infinity, high = 0;
    for (let i = from; i < to; i++) { const v = index.getX(i); if (v < low) low = v; if (v > high) high = v; }
    // An animated range would fill the memory.
    if (known.runs.size > 64) known.runs.clear();
    known.runs.set(key, vertices = [low, high + 1]);
  }
  return { corners: [from, to], vertices };
}

/** What a draw needs to know of its vertices before they are computed: in a compile, that is all there is. */
class DrawnVertices {
  readonly track: boolean;
  /** The materials that read them. */
  readonly views = new Map<T.Material,T.Material>();
  varyingSource?: T.Node;

  constructor(track: boolean) {
    this.track = track;
  }

  clearViews() {
    for (const view of this.views.values()) view.dispatchEvent({ type: "dispose" });
    this.views.clear();
  }
}

class Deformed extends DrawnVertices {
  readonly geometry = new T.BufferGeometry();
  readonly output: T.StorageBufferAttribute;
  readonly buffer: GPUBuffer;
  readonly count: number;
  readonly instances?: InstanceVertices;
  readonly pose?: MeshPose;
  readonly resultWidth: number;
  enabled = 0;
  private sourceRevision = 0;
  // A pose edit can keep history only if the previous vertex positions
  // are available. Replacing the rest streams always invalidates it.
  get historyRevision() { return this.track ? this.sourceRevision : this.revision; }
  // The output attribute and its TSL readers stay valid as the active
  // prefix shrinks and grows. All plane offsets use the allocated size.
  readonly capacity: number;
  get total() { return this.objects?.vertices ?? this.count * (this.instances?.count ?? 1); }
  /** Of a batch whose objects have vertices of their own. */
  readonly objects?: ObjectLayout;
  /** Where the output has the blocks of the objects. */
  readonly table: number;
  private uploaded = 0;
  private window = "";
  /** What the draws of this frame read. Undefined: all of it. */
  reads?: Reads;
  private source?: GPUBuffer;
  private readonly dimensions: GPUBuffer;
  private uniforms?: VertexBindings;
  private uniformRevision = 0;
  readonly layout = Layout.create();
  private bound: readonly Bindable[] = [];
  private written: readonly unknown[] = [];
  /** The program gives the normals, of a geometry that has none too. */
  ownNormals = false;
  private bundles?: Set<{ group: WeakRef<T.BundleGroup>; version: number }>;
  frame = 0;
  revision = 0;
  changed = false;
  group?: GPUBindGroup;
  program?: Kernel;
  indices?: GPUBuffer;
  faceInfo?: GPUBuffer;
  faceGroup?: { kernel: Kernel; buffers: GPUBuffer[]; group: GPUBindGroup };
  normal?: NonNullable<Hit["normal"]>;
  readonly corners: Hit["attr"][] = [];
  facesDirty = true;

  readonly stride: number;
  constructor(device: GPUDevice, count: number, allocate: ReadStorage, stride: number, copies: number,
      {width,words,resultWidth,track,table}: VertexLayout, capacity: number, objects?: ObjectLayout) {
    super(track);
    this.resultWidth = resultWidth;
    if (words) this.pose = new MeshPose(device,words);
    this.stride = stride;
    this.objects = objects;
    if (copies) this.instances = objects ? new ObjectVertices(copies, width, objects) : new InstanceVertices(copies, width);
    this.capacity = capacity;
    this.count = count;
    // Storage vec3 has a 16-byte stride. Three scalars keep the 12-byte
    // Float32x3 layout consumed by the native acceleration structure.
    this.table = table*capacity;
    this.output = new T.StorageBufferAttribute(this.table + (objects ? 2*copies : 0), 1);
    this.buffer = allocate(this.output);
    this.dimensions = uniform(device, Dimensions.size);
  }

  /** `streams`: the buffers of the attributes that only the GPU has. `written` differs once their content may. */
  update(device: GPUDevice, g: T.BufferGeometry, kernel: Kernel, bindings: VertexBindings,
      rest: ReturnType<DeformationInputs["rest"]>, streams: Record<string, GPUBuffer>, written: readonly unknown[]) {
    const { instances, objects } = this;
    this.geometry.attributes = g.attributes;
    this.geometry.setIndex(instances instanceof ObjectVertices ? instances.corners : g.index);
    const rebound = this.source !== rest.buffer;
    const copies = instances?.count ?? 1, layout = objects?.version ?? copies;
    const [first, end] = this.reads?.vertices ?? [0, this.total], window = `${first} ${end}`;
    // What was not worked out before has no place before this one either.
    const resized = this.uploaded !== layout || this.window !== window;
    const edited = resized || rebound || rest.changed === rest.frame || this.program !== kernel;
    if (rebound || this.program !== kernel || this.uniforms !== bindings || this.bound !== bindings.bound || !same(written, this.written)) {
      this.group = kernel.group(device, kernel.resources<Bindable>({ ...bindings.resources, ...streams, source: rest.buffer,
        result: this.buffer, motion: bindings.buffer, shape: this.dimensions, placement: this.instances?.buffer, pose: this.pose?.buffer }));
      this.source = rest.buffer;
      this.uniforms = bindings;
      this.program = kernel;
      this.bound = bindings.bound;
      this.written = written;
      this.changed = true;
    }
    // A pose or instance edit can leave both sets of uniforms untouched.
    this.changed ||= edited || this.uniformRevision !== bindings.revision;
    this.enabled = !resized && this.changed && this.revision > 0 ? 1 : 0;
    if (!this.changed) return 0;
    if (resized) {
      const shape = Object.assign(Dimensions.create(), { count: objects?.vertices ?? this.count, copies, capacity: this.capacity, first, end });
      device.queue.writeBuffer(this.dimensions, 0, Dimensions.bytes(shape));
      if (objects) device.queue.writeBuffer(this.buffer, 4*this.table, objects.blocks.slice(0, 2*copies).map(n => n | TAG));
      this.uploaded = layout;
      this.window = window;
    }
    if (edited) this.sourceRevision++;
    this.uniformRevision = bindings.revision;
    this.revision++;
    this.facesDirty = true;
    return resized ? this.dimensions.size : 0;
  }

  register(hit: Hit) {
    // A visibility-only group can follow a shaded group on the same mesh.
    this.normal ??= hit.normal;
    // The face shader fills all four words for posed normals and for flat
    // faces. Only local vertex programs with CPU normals need the old xyz.
    if (hit.normal && hit.normal.geometry === this.geometry &&
        (this.resultWidth > 3 || !this.geometry.hasAttribute("normal"))) {
      this.facesDirty ||= hit.normal.dirty;
      hit.normal.deviceOnly = true;
    }
    const a=hit.attr;
    if (a?.textured || a?.wire || a?.morphed) this.corners[Number(a.textured)+2*Number(a.colored)+4*Number(a.wire)] = a;
  }

  // Replaying a bundle updates uniform values but keeps the recorded
  // storage binding. A shared output must not keep removed groups alive.
  recordBundle(group: T.BundleGroup) {
    const uses = this.bundles ??= new Set();
    for (const use of uses) {
      const owner = use.group.deref();
      if (!owner || owner.version !== use.version) uses.delete(use);
      else if (owner === group) return;
    }
    uses.add({ group: new WeakRef(group), version: group.version });
  }

  // The material reads a runtime binding. Growing the backing storage
  // does not change the node graph or its dispose listeners.
  take({ varyingSource, views }: DrawnVertices) {
    this.varyingSource = varyingSource;
    for (const [output, view] of views) this.views.set(output, view);
    views.clear();
  }

  dispose(replacement?: Deformed) {
    if (this.bundles) {
      for (const use of this.bundles) {
        const group = use.group.deref();
        if (group && group.version === use.version) group.needsUpdate = true;
      }
      this.bundles.clear();
    }
    if (replacement) replacement.take(this);
    else this.clearViews();
    this.pose?.buffer.destroy();
    this.instances?.dispose();
    this.output.dispose();
    this.dimensions.destroy();
    this.faceInfo?.destroy();
  }
}

// Compile the same local offset Three applies before its optional
// positionNode. Keeping an explicit scale/bias avoids CPU image readback
// and honors the texture matrix, mip level and sampler state.
function displacement(map: T.Texture | null, float32Filterable: boolean) {
  const m = new T.MeshStandardNodeMaterial({displacementMap:map});
  m.positionNode = positionLocal;
  const vertex: Program | null | undefined = compileNodeMaterial(m,{hybrid:{float32Filterable}}).vertex;
  if (vertex) {
    vertex.perObject = false;
    vertex.rest = true;
  }
  m.dispose();
  return { map, vertex };
}

function faceKey(uv:boolean, wire:boolean, colors:boolean) {
  return "ThreeRT deformed faces " + (Number(uv)+2*Number(wire)+4*Number(colors));
}

/** Where a stream of the pose at rest is among the extra ones, or -1 without it. */
function restStream(g: T.BufferGeometry, name: string, extras: Attribute[]) {
  const a = g.getAttribute(name);
  return a ? extras.push(a) - 1 : -1;
}

function vertexLayout(o:T.Mesh, vertex:Vertex, pose:boolean, track:boolean) {
  const g = o.geometry;
  const extras: Attribute[] = [], columns: Attribute[] = [];
  if (vertex.attributes) for (const a of vertex.attributes) (a.instanced ? columns : extras).push(a.source ?? g.getAttribute(a.name));
  // CPU-prepared poses need explicit rest streams. GPU poses begin with
  // the original attributes and keep them separate from the local result.
  const animated = o instanceof T.SkinnedMesh || g.morphAttributes.position?.length || g.morphAttributes.normal?.length;
  const placed = placedVertex(o,vertex), objects = placed && o instanceof ObjectCopies;
  const rest = !pose && !placed && animated;
  const restP = rest && vertex.inputs.restPosition ? restStream(g, "position", extras) : -1;
  const restN = rest && vertex.inputs.restNormal ? restStream(g, "normal", extras) : -1;
  const skin = pose && o instanceof T.SkinnedMesh ? extras.length : -1;
  if (skin >= 0) extras.push(g.getAttribute("skinIndex"),g.getAttribute("skinWeight"));
  const words = pose ? poseWords(o) : 0;
  const targets = pose ? o.morphTargetInfluences?.length ?? 0 :
    o instanceof T.InstancedMesh && o.morphTexture ? g.morphAttributes.position?.length ?? 0 : 0;
  const relative = !targets || g.morphTargetsRelative;
  const morphP = extras.length;
  if (targets) extras.push(...g.morphAttributes.position!);
  const morphN = targets && g.morphAttributes.normal ? extras.length : -1;
  if (morphN>=0) extras.push(...g.morphAttributes.normal!);
  const colors = targets ? g.morphAttributes.color : undefined;
  const alpha = colors?.[0]?.itemSize === 4;
  const baseColor = colors && g.hasAttribute("color") ? extras.push(g.getAttribute("color"))-1 : -1;
  // Three multiplies the base color by instanceColor BEFORE morphing.
  const tint = colors && o instanceof T.InstancedMesh && o.instanceColor ? columns.push(o.instanceColor)-1 : -1;
  const morphC = colors ? extras.length : -1;
  if (colors) extras.push(...colors);
  const width = columns.length+Math.ceil(targets/4);
  const slots = vertex.parameterSlots ?? 8;
  // A geometry can use instanceIndex without supplying an instance matrix
  // or any per-instance attributes. It still needs one result per copy.
  const matrix = o instanceof T.InstancedMesh;
  const streams = storedStreams(g);
  const ownNormals = !!vertex.normal;
  const normals = placed || pose || ownNormals || streams.some(s => s.name === "normal");
  const placement = placed && (matrix || width > 0);
  const placementKey = objects ? "objects" : placement ? width : placed ? "implicit" : -1;
  const variant = `${vertex.name}:${slots}:${extras.length}:${restP}:${restN}:${track}:${placementKey}:${skin}:${targets}:${relative}:${morphN}:${baseColor}:${morphC}:${alpha}:${tint}:${streams.map(s => s.name+s.size+s.scalar)}`;
  const resultWidth = morphC >= 0 ? 8 : normals ? 4 : 3, table = resultWidth + (track ? 3 : 0);
  return {restP,restN,extras,columns,variant,placed,objects,table,matrix,placement,width,targets,morphP,morphN,morphC,baseColor,alpha,tint,
    skin,words,relative,resultWidth,track,slots,streams,ownNormals,normals};
}

/** What computed vertices belong to, together with a geometry: a material, if all of its draws get the same. */
function resultKey(o: T.Mesh, m: T.Material, vertex: Vertex, { placed }: VertexLayout, owner: object, pose: boolean) {
  return vertex.perObject === false && !(placed && drawInstances(o)) && !pose ? m : owner;
}

/** Whether the camera's draw takes the computed positions. A `vertexNode` places the vertices of its draw itself, and a batch
 * is drawn with its own matrices. */
function replacesPosition(o: T.Object3D, source: T.Material) {
  const m = source as Surface;
  return !m.vertexNode && !isBatched(o) && !!(m.positionNode || m.displacementMap || (o instanceof T.InstancedMesh && o.morphTexture));
}

// A runtime-sized storage array and per-draw offsets let meshes share a
// single graph. The normal pass reads both planes through the same binding.
function vertexReader(lookup: (object: T.Object3D, material: T.Material) => Deformed | undefined) {
  const idle = new T.StorageBufferAttribute(1, 1);
  const result = storage(idle, "float").toReadOnly();
  const stride = nodeUniform(0, "uint");
  const plane = nodeUniform(0, "uint");
  const table = nodeUniform(0, "uint");
  const enabled = nodeUniform(0);
  // Bind on the node update, including when a render bundle replays
  // without calling the original render-object function again.
  result.onObjectUpdate(({ object, material }) => {
    const d = object && material && lookup(object, material);
    stride.value = d?.instances ? d.count : 0;
    plane.value = d ? d.capacity * d.resultWidth : 0;
    table.value = d?.table ?? 0;
    enabled.value = d?.enabled ?? 0;
    return d?.output ?? idle;
  });
  const vertex = Fn((_: [], { object }: T.NodeBuilder) => {
    if (!isBatched(object!)) return instanceIndex.mul(stride).add(vertexIndex);
    const block = table.add(batchIndirectIndex.mul(2));
    const start = (k: number) => (floatBitsToUint(result.element(block.add(k))) as unknown as T.Node<"uint">).bitAnd(TAG-1);
    return vertexIndex.add(start(0)).sub(start(1));
  });
  const offset = vertex().mul(3);
  const previous = offset.add(plane);
  const position = vec3(result.element(offset), result.element(offset.add(1)), result.element(offset.add(2)));
  const local = vec3(result.element(previous), result.element(previous.add(1)), result.element(previous.add(2)));
  const delta = varying(modelWorldMatrix.mul(vec4(local.mul(enabled), 0)).xyz);
  return {
    position,
    delta,
    reset() { result.value = idle; },
    dispose() { result.value = idle; idle.dispose(); },
  };
}

// A shared vertex program can animate many different shapes. Upload its
// uniforms once, and keep draw dimensions separate from material inputs.
class VertexBindings {
  readonly buffer: GPUBuffer;
  private readonly struct: ReturnType<typeof motion>;
  private readonly motion: View<ReturnType<typeof motion>>;
  private uploaded = false;
  frame = -1;
  revision = 0;
  /** What the program reads of the GPU by name, and in order. The list is another one once any of it is. */
  resources: Record<string, Bindable> = {};
  bound: readonly Bindable[] = [];
  private written: readonly unknown[] = [];
  private readonly blocks = new Map<string, { buffer: GPUBuffer; data: Uint8Array }>();

  constructor(device: GPUDevice, slots: number) {
    this.struct = motion(slots);
    this.motion = this.struct.create();
    this.buffer = uniform(device, this.struct.size);
  }

  update(device: GPUDevice, params: number[], clock: number) {
    const { struct, motion } = this;
    if (this.uploaded && motion.clock === Math.fround(clock) &&
        params.every((n, i) => motion.params[i] === Math.fround(n))) return 0;
    this.uploaded = false;
    motion.params.set(params);
    motion.clock = clock;
    device.queue.writeBuffer(this.buffer, 0, struct.bytes(motion));
    this.uploaded = true;
    this.revision++;
    return struct.size;
  }

  /** `written` says when the content of a resource may be another one. */
  bind(resources: Record<string, Bindable>, written: readonly unknown[]) {
    const bound = Object.values(resources);
    if (!same(bound, this.bound)) {
      this.resources = resources;
      this.bound = bound;
    } else if (same(written, this.written)) return;
    this.written = written;
    this.revision++;
  }

  /** The uniform buffer of an array that the application keeps. */
  block(device: GPUDevice, name: string, { buffer, byteOffset, byteLength }: ArrayBufferView) {
    const bytes = new Uint8Array(buffer, byteOffset, byteLength), size = Math.ceil(byteLength/16)*16;
    let block = this.blocks.get(name);
    if (block?.data.length === size && block.data.every((v,i) => v === (bytes[i] ?? 0))) return block.buffer;
    if (block?.data.length !== size) {
      block?.buffer.destroy();
      this.blocks.set(name, block = { buffer: uniform(device, size), data: new Uint8Array(size) });
    }
    block.data.set(bytes);
    device.queue.writeBuffer(block.buffer, 0, block.data as Uint8Array<ArrayBuffer>);
    this.revision++;
    return block.buffer;
  }

  dispose() {
    this.buffer.destroy();
    for (const { buffer } of this.blocks.values()) buffer.destroy();
  }
}

/** Whether a program can read a texture as what it declares. */
function readable(gpu: GPUTexture, type: string) {
  const { format, dimension, depthOrArrayLayers: layers } = gpu;
  const scalar = format.endsWith("sint") ? "<i32>" : format.endsWith("uint") ? "<u32>" : "<f32>";
  return gpu.sampleCount === 1 && !!(gpu.usage & GPUTextureUsage.TEXTURE_BINDING) &&
    (dimension === "3d") === type.includes("_3d") &&
    (dimension === "3d" || type.includes("array") || (type.includes("cube") ? layers >= 6 : layers === 1)) &&
    (type.includes("depth") ? format.startsWith("depth") : type.endsWith(scalar) && !format.startsWith("depth"));
}

export class DeformationPass {
  private readonly bindings = new Map<Vertex, Map<T.Material | Deformed, VertexBindings>>();
  private reader?: ReturnType<typeof vertexReader>;
  private readonly groupSources = new WeakMap<T.Material, T.Material>();
  private readonly inputs = new DeformationInputs();
  private displacementMaps = new WeakMap<T.Material,ReturnType<typeof displacement>>();
  private entries = new Map<T.BufferGeometry, Map<object, Deformed>>();
  private readonly shadowKeys = new WeakMap<object,object>();
  private imageBindings = new WeakMap<T.Texture,ImageBinding>();
  private readonly texture: (t:T.Texture)=>GPUTexture;
  private readonly renderer: T.WebGPURenderer;
  private originals = new WeakMap<T.Material,T.Material>();
  /** Those of the view being drawn. A compile puts its own here. */
  draws = new Map<T.Object3D, DrawnVertices | Map<T.Material,DrawnVertices>>();
  /** From a compile, by what they will be computed for and the geometry, until there is a first frame with them. */
  private readonly planned = new WeakMap<object, WeakMap<T.BufferGeometry, DrawnVertices>>();
  private live: Deformed[] = [];
  private readonly kernels: Kernels;
  private readonly layouts = new WeakMap<T.BufferGeometry,WeakMap<Vertex,VertexLayout>>();
  private frame = 0;
  private readonly faces = Layout.create();
  private readonly device: GPUDevice;
  private readonly allocate: ReadStorage;
  private readonly params: NodeMaterialFrame;
  bytes = 0;
  dispatched = 0;

  constructor(device: GPUDevice, renderer: T.WebGPURenderer, allocate: ReadStorage, texture: (t:T.Texture)=>GPUTexture,
      errorOf?: ErrorOf) {
    this.kernels = new Kernels(errorOf);
    this.renderer = renderer;
    this.texture = texture;
    this.device = device;
    this.allocate = allocate;
    this.params = { renderer, camera: null, scene: null, material: null, object: null, time: 0 };
  }

  begin(scene: T.Scene, camera: T.Camera, time: number) {
    this.inputs.begin(++this.frame);
    this.live.length = 0;
    this.bytes = this.dispatched = 0;
    this.params.scene = scene;
    this.params.camera = camera;
    this.params.time = time;
    this.draws.clear();
  }

  // Preview only needs layouts and shader source. Avoid allocating
  // per-object buffers or advancing a skeleton, clock or user uniform.
  preview(programs: Map<string,()=>Shader>, o: T.Mesh, m: T.Material, vertex: Vertex, hits: (Hit|undefined)[], shadow: boolean, owner: object,
      pose=false, track=false) {
    const layout=vertexLayout(o,vertex,pose,track);
    const {variant}=layout;
    if (!shadow) {
      const key = resultKey(o,m,vertex,layout,owner,pose);
      let plans = this.planned.get(key);
      if (!plans) this.planned.set(key, plans = new WeakMap());
      let plan = plans.get(o.geometry);
      if (!plan) plans.set(o.geometry, plan = new DrawnVertices(track));
      this.show(o,m,vertex,plan);
    }
    programs.set(variant,()=>new Shader(variant,positionShader(vertex,layout)));
    if (hits.some(hit=>hit?.normal)) {
      const textured = hits.some(hit=>hit?.attr?.textured);
      const wire = hits.some(hit=>hit?.attr?.wire);
      const colors = hits.some(hit=>hit?.attr?.morphed);
      programs.set(faceKey(textured,wire,colors),()=>faceShader(textured,wire,colors));
    }
  }

  async compileAsync(programs: Map<string,()=>Shader>) {
    await Promise.all(Array.from(programs,([key,shader])=>this.kernels.make(key,shader,this.device)?.compileAsync(this.device)));
  }

  private morphOnly?: Vertex;
  displacement(m: Surface, morph=false) {
    if (m.positionNode) return;
    if (!m.displacementMap) return morph ? this.morphOnly ??= displacement(null, false).vertex ?? undefined : undefined;
    let entry = this.displacementMaps.get(m);
    if (!entry || entry.map !== m.displacementMap) {
      try { entry = displacement(m.displacementMap, this.device.features.has("float32-filterable")); } catch { return; }
      this.displacementMaps.set(m,entry);
    }
    return entry.vertex;
  }

  private image(t: T.Texture) {
    // One that has not loaded has no size.
    const source = (Array.isArray(t.image) ? t.image[0] : t.image) as {width?: number; height?: number} | undefined;
    if (!source?.width || !source.height) return;
    this.renderer.initTexture(t);
    const gpu = this.texture(t);
    if (!gpu) return;
    const key = [t.version,t.source.version,t.wrapS,t.wrapT,(t as T.Data3DTexture).wrapR,t.magFilter,t.minFilter].join(",");
    let entry = this.imageBindings.get(t);
    if (!entry || entry.gpu !== gpu || entry.key !== key) {
      entry = { gpu, key, sampler: this.device.createSampler(samplerInfo(t)) };
      this.imageBindings.set(t,entry);
    }
    return entry;
  }

  /** The buffer of an attribute that compute shaders write, and what tells when they have. */
  private storage(a: T.BufferAttribute, written: unknown[]) {
    const buffer = this.allocate(a);
    written.push(buffer, a.version, writes(this.renderer, a));
    return buffer;
  }

  private resource({ name, type, space, node, attribute }: VertexResource, g: T.BufferGeometry, bindings: VertexBindings, written: unknown[]) {
    const value = attribute ? g.getAttribute(attribute) : node.value;
    if (space === "uniform") return bindings.block(this.device, name, value);
    if (space) return this.storage(value, written);
    const image = this.image(value);
    if (!image) return;
    if (type === "sampler") return image.sampler;
    if (!readable(image.gpu, type)) return;
    written.push(image.key, writes(this.renderer, value));
    return image.gpu;
  }

  // The graph declares whether it reads object-local uniforms. Resolve a
  // shared material's bindings once per view, but always evaluate object
  // callbacks separately. Pose, instance and attribute data stay per draw.
  private bind(o: T.Mesh, m: T.Material, vertex: Vertex, slots: number, draw: Deformed) {
    let uses = this.bindings.get(vertex);
    if (!uses) this.bindings.set(vertex, uses = new Map());
    const key = vertex.perObject === false ? m : draw;
    let bindings = uses.get(key);
    if (bindings?.frame === this.frame) return bindings;
    this.params.material = m;
    this.params.object = o;
    let params: number[];
    try { params = vertex.params(this.params); }
    catch { return; }
    if (params.length !== slots*4 || !params.every(Number.isFinite)) return;
    if (!bindings) uses.set(key, bindings = new VertexBindings(this.device, slots));
    const resources: Record<string, Bindable> = {}, written: unknown[] = [];
    for (const r of vertex.resources ?? []) {
      const bound = this.resource(r, o.geometry, bindings, written);
      if (!bound) return;
      resources[r.name] = bound;
    }
    const clock = vertex.inputs.time ? this.params.time : 0;
    this.bytes += bindings.update(this.device, params, clock);
    bindings.bind(resources, written);
    bindings.frame = this.frame;
    return bindings;
  }

  // A running TSL graph can change its output every frame without changing
  // the program or its input layout. Named attributes may still be replaced
  // directly on the geometry. Skin/morph layouts depend on the current pose.
  private layout(o: T.Mesh, vertex: Vertex, pose: boolean, track: boolean) {
    const g = o.geometry;
    if (pose || o instanceof T.SkinnedMesh || (o instanceof T.InstancedMesh && o.morphTexture) ||
        g.morphAttributes.position?.length || g.morphAttributes.normal?.length) {
      return vertexLayout(o,vertex,pose,track);
    }
    let entries = this.layouts.get(g);
    if (!entries) this.layouts.set(g,entries=new WeakMap());
    const prior = entries.get(vertex);
    if (prior && prior.track === track && prior.matrix === (o instanceof T.InstancedMesh) &&
        prior.placed === placedVertex(o, vertex) && prior.objects === (prior.placed && o instanceof ObjectCopies)) {
      let col = 0, extra = 0, current = true;
      if (vertex.attributes) for (const a of vertex.attributes)
        current &&= (a.source ?? g.getAttribute(a.name)) === (a.instanced ? prior.columns[col++] : prior.extras[extra++]);
      const streams = storedStreams(g);
      current &&= streams.length === prior.streams.length &&
        streams.every((s, i) => s.source === prior.streams[i].source && s.size === prior.streams[i].size);
      if (current && col === prior.columns.length && extra === prior.extras.length) return prior;
    }
    const layout = vertexLayout(o,vertex,false,track);
    entries.set(vertex,layout);
    return layout;
  }

  add(o: T.Mesh, g: T.BufferGeometry, m: T.Material, vertex: Vertex, shadow = false, sections?: Uint32Array, owner:object=o, pose=false, track=false, ranges: readonly Range[] = []) {
    const count = g.getAttribute("position").count;
    const objects = o instanceof ObjectCopies && placedVertex(o,vertex) ? o.layout : undefined;
    const limits = this.device.limits as GPUSupportedLimits & { maxBlasGeometryCount?: number; maxBlasPrimitiveCount?: number };
    const max = Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize);
    const indices = g.index?.count ?? count;
    let layout=this.layout(o,vertex,pose,track);
    if (track && (objects?.vertices ?? count*drawInstances(o))*(layout.resultWidth+3)*4 > max) {
      // Keep rendering, with conservative invalidation on every pose edit.
      track = false;
      layout = this.layout(o,vertex,pose,track);
    }
    const {extras,columns,width,variant,words,resultWidth,streams}=layout;
    const copies = layout.placed ? drawInstances(o) : 0;
    const total = objects?.vertices ?? count * (copies || 1), corners = objects?.corners ?? indices * (copies || 1);
    const stride = 8 + extras.length*4;
    const buffers = 3 + streams.length + (vertex.resources?.filter(r => r.space === "storage,read").length ?? 0);
    const parts = copies && !objects && trianglesPerCopy(indices, sections) ? 1 : copies * (sections ? sections.length / 3 : 1);
    if (buffers > limits.maxStorageBuffersPerShaderStage || parts > (limits.maxBlasGeometryCount ?? 4096) || corners/3 > (limits.maxBlasPrimitiveCount ?? Infinity) ||
        count*stride*4 > max || corners*4 > max || total*resultWidth*4 > max || words*4 > max ||
        copies*(16+width*4)*4 > max ||
        Math.max(total, corners/3) > 64*limits.maxComputeWorkgroupsPerDimension) return;
    const kernel = this.kernels.make(variant,()=>new Shader(variant,positionShader(vertex,layout)),this.device);
    if (!kernel) return;
    let group = this.entries.get(g);
    if (!group) this.entries.set(g, group = new Map());
    const source = resultKey(o,m,vertex,layout,owner,pose);
    let key: object = source;
    if (shadow) {
      key = this.shadowKeys.get(source) ?? {};
      this.shadowKeys.set(source,key);
    }
    let d = group.get(key);
    // Bindings and node builders depend on the storage attribute. Keep a
    // high-water mark per live draw instead of replacing them on every LOD
    // change. Growth is bounded by each buffer's device limit.
    const capacity = d?.instances?.capacity ?? 0;
    const perCopy = objects ? 16 : Math.max(indices, 16+width*4, count*layout.table);
    const maxCopies = copies ? Math.floor(max / (4 * perCopy)) : 0;
    if (!d || d.count !== count || d.stride !== stride || d.track !== track ||
        capacity < copies || capacity > maxCopies || d.capacity < total || d.objects !== objects ||
        (d.instances?.width ?? 0) !== (copies ? width : 0) || (d.pose?.words ?? 0) !== words || d.resultWidth !== resultWidth) {
      const reserve = copies > capacity ? Math.min(maxCopies, Math.max(copies, Math.ceil(capacity*1.5))) : copies;
      const room = objects ? Math.max(total, Math.min(Math.ceil((d?.capacity ?? 0)*1.5), Math.floor(max/4/layout.table) - 2*reserve)) : count*(reserve || 1);
      const next = new Deformed(this.device, count, this.allocate, stride, reserve, layout, room, objects);
      const plan = !d && !shadow && this.planned.get(source)?.get(o.geometry);
      if (plan) next.take(plan);
      d?.dispose(next);
      group.set(key, next);
      d = next;
    }
    if (d.frame !== this.frame) {
      const bindings = this.bind(o,m,vertex,layout.slots,d);
      if (!bindings) return;
      if (d.pose) {
        const bytes = d.pose.update(this.device,o);
        this.bytes += bytes;
        if (bytes) d.changed = true;
      }
      const instances = d.instances;
      if (instances) {
        const bytes = instances.update(this.device,o,g,columns,copies);
        this.bytes += bytes;
        if (bytes) d.changed = true;
      }
      // What has a pose has these buffers to itself. Others may share them, each with a range of its own.
      d.reads = pose && !copies ? readBy(g, ranges) : undefined;
      const before = this.inputs.bytes;
      const rest = this.inputs.rest(this.device,g,extras);
      const written: unknown[] = [];
      const stored = Object.fromEntries(streams.map(({ name, source }) => [name+"Stream", this.storage(source, written)]));
      this.bytes += this.inputs.bytes-before +
        d.update(this.device,g,kernel,bindings,rest,stored,written);
      d.ownNormals = layout.ownNormals;
      d.frame = this.frame;
      d.normal = undefined;
      d.corners.length = 0;
      this.live.push(d);
    }
    if (!shadow) this.show(o,m,vertex,d);
    return d;
  }

  /** Has the camera draw them. */
  private show(o: T.Mesh, m: T.Material, vertex: Vertex, d: DrawnVertices) {
    // The camera draws the batch, and not its copies.
    const drawn = o instanceof ObjectCopies ? o.batch : o;
    const varyingSource = vertex.writesVaryings ? (m as Surface).positionNode ?? undefined : undefined;
    if (d.varyingSource !== varyingSource) {
      d.clearViews();
      d.varyingSource = varyingSource;
    }
    if (Array.isArray(o.material)) {
      let views = this.draws.get(drawn);
      if (!(views instanceof Map)) this.draws.set(drawn,views=new Map());
      views.set(m,d);
    } else this.draws.set(drawn,d);
  }

  /** Their vertices, for the camera and the ray scene. Nothing of it comes back to the script. */
  record(graph: RenderGraph) {
    const due = this.live.filter(d => d.changed), count = ({ reads, total }: Deformed) => reads ? reads.vertices[1]-reads.vertices[0] : total;
    for (const d of due) this.dispatched += count(d);
    if (due.length) graph.addComputePass("ThreeRT deformed vertices").allowPassCulling(false).setRenderFunc(({ compute }) => {
      for (const d of due) {
        dispatch(compute,this.device,d.program!,d.group!,count(d));
        d.changed = false;
      }
    });
  }

  // Run after table growth / writes, before visibility. A global upload
  // may include a gap containing a live GPU-written triangle range.
  recordFaces(graph: RenderGraph, hits: { normals: HitNormals; corners: HitCorners }) {
    const {device} = this;
    const original = this.bytes, before = this.inputs.bytes;
    const due: { d: Deformed; kernel: Kernel; faces: number }[] = [];
    for (const d of this.live) {
      if (!d.normal || !hits.normals.buffer) continue;
      // The BLAS needs rebased indices. The face pass can read a single
      // copy and compute each vertex offset on the GPU instead of uploading
      // another capacity-sized index stream. Keep partial triangles intact.
      const g = d.geometry;
      const range = g.index?.count ?? d.count;
      const facesPerCopy = d.instances && !d.objects && range % 3 === 0 ? range / 3 : 0;
      const idx = facesPerCopy ? g.index : d.instances?.index ?? g.index;
      const n = d.instances?.indexCount || g.index?.count || d.total;
      const corners = d.corners.length > 0;
      let textured = false, wire = false, colors = 0;
      for (let i=0;i<d.corners.length;i++) {
        const a = d.corners[i];
        if (!a) continue;
        textured ||= a.textured;
        wire ||= a.wire;
        if (a.morphed) colors |= 1 << i;
      }
      const authored = d.ownNormals ? 2 : !g.hasAttribute("normal") ? 0 : d.resultWidth > 3 ? 2 : 1;
      const { faces: layout } = this;
      const { normal } = d, [from, to] = d.reads?.corners ?? [0, n];
      // Who shares these vertices shares the geometry, and what is drawn of it.
      const first = d.instances ? 0 : Math.max(from/3, normal.low), end = d.instances ? to/3 : Math.min(to/3, normal.high);
      layout.first = first;
      layout.faces = end;
      layout.start = normal.offset + first - normal.first;
      layout.authored = authored;
      layout.vertices = d.capacity;
      for (let i=0;i<8;i++) {
        const a = d.corners[i];
        layout.slots[i] = a ? a.offset + (first-a.first)*a.stride + 1 : 0;
      }
      layout.morphed = colors;
      layout.facesPerCopy = facesPerCopy;
      layout.verticesPerCopy = d.count;
      const stream = this.inputs.faces(device, idx, idx?.count ?? (facesPerCopy ? d.count : d.capacity));
      if (stream.buffer !== d.indices || stream.changed === this.frame) {
        d.indices = stream.buffer;
        d.facesDirty = true;
      }
      if (Layout.set(d.layout,layout) || !d.faceInfo) {
        d.faceInfo ??= uniform(device,Layout.size);
        device.queue.writeBuffer(d.faceInfo,0,Layout.bytes(d.layout));
        this.bytes += Layout.size;
        d.facesDirty = true;
      }
      const cached = d.faceGroup;
      if (!d.facesDirty && cached?.buffers[2] === hits.normals.buffer &&
          (d.normal.deviceOnly || !hits.normals.uploaded) &&
          (!corners || (cached.buffers[4] === hits.corners.buffer && !hits.corners.uploaded))) continue;
      const key = faceKey(textured,wire,!!colors);
      const kernel = this.kernels.get(key) ?? this.kernels.add(key,faceShader(textured,wire,!!colors));
      const buffers = kernel.resources({ positions: d.buffer, indices: d.indices, normals: hits.normals.buffer, info: d.faceInfo,
        corners: hits.corners.buffer });
      // Table growth and index replacement invalidate resource bindings.
      // Changes to offsets alone go through faceInfo.
      if (cached?.kernel !== kernel || !same(buffers, cached.buffers)) {
        d.faceGroup = { kernel, buffers, group: kernel.group(device,buffers) };
      }
      d.facesDirty = true;
      due.push({ d, kernel, faces: end-first });
    }
    if (due.length) graph.addComputePass("ThreeRT deformed faces").allowPassCulling(false).setRenderFunc(({ compute }) => {
      for (const { d, kernel, faces } of due) {
        dispatch(compute,device,kernel,d.faceGroup!.group,faces);
        d.facesDirty = false;
      }
    });
    this.bytes += this.inputs.bytes-before;
    return this.bytes-original;
  }

  source(material: T.Material) {
    return this.originals.get(material) ?? material;
  }

  has(o: T.Object3D) { return this.draws.size > 0 && this.draws.has(o); }

  private lookup(o: T.Object3D, material:T.Material) {
    const views = this.draws.get(o);
    return views instanceof Map ? views.get(this.source(material)) : views;
  }

  private vertexNodes() {
    return this.reader ??= vertexReader(this.current);
  }

  private readonly current = (object: T.Object3D, material: T.Material) => {
    const entries = this.draws.get(object);
    const d = entries instanceof Map ? entries.get(this.groupSources.get(material) ?? material) : entries;
    return d instanceof Deformed ? d : undefined;
  };

  private readonly prepassVertices: { position?: T.Node<"vec3">; delta?: T.Node<"vec3"> } = {};

  prepass(o: T.Object3D, material: T.Material) {
    if (!this.draws.size) return;
    const d = this.lookup(o, material);
    if (!d) return;
    const reader = this.vertexNodes();
    // A varying writer still needs the authored graph on its material view.
    this.prepassVertices.position = !d.varyingSource && replacesPosition(o, material) ? reader.position : undefined;
    this.prepassVertices.delta = d.track ? reader.delta : undefined;
    return this.prepassVertices;
  }

  // Keep the material identity stable for each draw, even across buffer
  // growth. An authored varying writer still owns its own graph.
  // Forward live properties (including TSL uniforms) without editing the
  // app's material, changing its version or cloning custom material classes.
  material(o: T.Object3D, source: T.Material, output: T.Material) {
    const view = this.materialView(o,source,output);
    if (Array.isArray((o as T.Mesh).material)) this.groupSources.set(view, source);
    return view;
  }

  private materialView(o: T.Object3D, source: T.Material, output: T.Material) {
    const d = this.lookup(o,source);
    if (d instanceof Deformed) {
      for (let parent = o.parent; parent; parent = parent.parent) {
        if (parent instanceof T.BundleGroup) d.recordBundle(parent);
      }
    }
    if (d && replacesPosition(o, source)) {
      const { position } = this.vertexNodes();
      if ((output as Surface).positionNode === position) return output;
      let view = d.views.get(output);
      if (!view) {
        // Preserve authored varying writes for both the camera and cutout
        // prepass while keeping their positions identical to the BLAS.
        const writer = d.varyingSource && sourceGraph(source,d.varyingSource);
        const node = writer ? withPositionVaryings(writer,position) : position;
        // EventDispatcher lazily stores an enumerable _listeners object.
        // Isolate dispose handlers from the original and other buffers.
        const listeners = {};
        // For a classic material Three's NodeLibrary copies enumerable
        // properties to a node material. Add positionNode to this view only.
        const classic = !("positionNode" in output);
        view = new Proxy(output, {
          ...(classic && {
            ownKeys(target: T.Material) { return [...Reflect.ownKeys(target),"positionNode"]; },
            getOwnPropertyDescriptor(target: T.Material, key: string | symbol) {
              if (key === "positionNode") return { enumerable:true, configurable:true, value:node };
              return Reflect.getOwnPropertyDescriptor(target,key);
            },
          }),
          get(target, key, receiver) {
            if (key === "positionNode") return node;
            if (key === "displacementMap") return null;
            if (classic && key === "customProgramCacheKey") return () => target.customProgramCacheKey()+":position:"+node.id;
            if (key === "_listeners") return listeners;
            return Reflect.get(target,key,receiver);
          },
        });
        d.views.set(output,view);
        this.originals.set(view,output);
      }
      return view;
    }
    return output;
  }

  draw(
    renderer: T.WebGPURenderer,
    o: Parameters<Draw>[0],
    scene: Parameters<Draw>[1],
    camera: Parameters<Draw>[2],
    geometry: Parameters<Draw>[3],
    source: Parameters<Draw>[4],
    group: Parameters<Draw>[5],
    lights: Parameters<Draw>[6],
    clip: Parameters<Draw>[7],
    output: T.Material,
    passId: string
  ) {
    output = this.material(o,source,output);
    renderer.renderObject(o,scene,camera,geometry,output,group,lights,clip,passId);
  }

  end() {
    // Staged materials may outlive the last object that used this reader.
    this.reader?.reset();
    for (const [geometry,group] of this.entries) {
      for (const [material,d] of group) {
        if (d.frame === this.frame) continue;
        d.dispose();
        group.delete(material);
      }
      if (!group.size) this.entries.delete(geometry);
    }
    for (const [vertex, uses] of this.bindings) {
      for (const [key, bindings] of uses) {
        if (bindings.frame === this.frame) continue;
        bindings.dispose();
        uses.delete(key);
      }
      if (!uses.size) this.bindings.delete(vertex);
    }
    this.params.object = this.params.material = null;
    this.params.camera = this.params.scene = null;
  }

  dispose() {
    for (const group of this.entries.values()) for (const d of group.values()) d.dispose();
    for (const uses of this.bindings.values()) for (const bindings of uses.values()) bindings.dispose();
    this.bindings.clear();
    this.reader?.dispose();
    this.reader = undefined;
    this.inputs.dispose();
    this.entries.clear();
    this.draws.clear();
    this.live.length = 0;
    this.kernels.clear();
  }
}
