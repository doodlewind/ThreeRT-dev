// Compute the actual billboards of a draw on the same device as Three.
// A placement reads CPU attributes once per edit and GPU attributes in place.
// Draws share ray structures, see particle-sets.ts. The camera continues to
// draw the original object.
import * as T from "three/webgpu";
import type { RenderGraph } from "../../graph/graph.ts";
import { Kernels, Shader, type ErrorOf, type Kernel } from "../../graph/shader.ts";
import { array, f32, mat4x4f, struct, u32, vec2f, vec3f, vec4f } from "../../graph/struct.ts";
import { isFatLine } from "../../../lines.ts";
import { compileLine, lineHit, segmentRange } from "../../scene/lines.ts";
import { billboardAxes, compileNodeMaterial, translatedOffset, type TSLMaterial } from "../../../tsl.ts";
import { geometryIssue } from "../../scene/sections.ts";
import { divisor, writeAttribute } from "../../scene/attributes.ts";
import { ParticleSets } from "./particle-sets.ts";
import type { HybridEffect } from "../../scene/effects.ts";
import type { HybridAttribute, NodeMaterialContext, NodeMaterialFrame } from "../../../types.ts";
import type { TriangleBlock } from "../../scene/triangles.ts";
import { hitIn, particleFlags, particleIn } from "../../tables/materials/layout.ts";

type Source = T.Sprite | T.Points | T.Mesh | T.Line;
type Attribute = NonNullable<HybridAttribute["source"]>;
type ReadStorage = (a: T.BufferAttribute) => GPUBuffer;
const storage = (a: Attribute) => !!((a as T.StorageBufferAttribute).isStorageBufferAttribute ||
  (a as T.StorageInstancedBufferAttribute).isStorageInstancedBufferAttribute);
const raw = (a: Attribute) => a instanceof T.InterleavedBufferAttribute ? a.data : a;
const size = (a: Attribute) => a.itemSize === 3 && storage(a) ? 4 : a.itemSize;

const Emitter = struct("Emitter", {
  /** What the material's own program reads. */
  params: array(vec4f, 8),
  model: mat4x4f,
  /** From the world to the space of the ray structure. */
  inverse: mat4x4f,
  camera: vec3f,
  clock: f32,
  forward: vec3f,
  count: u32,
  up: vec3f,
  /** The first record of the batch. */
  address: u32,
  diameter: vec2f,
  pixelDepth: u32,
  perspective: u32,
  /** The first vertex, and the vertices of one particle. */
  first: u32,
  corners: u32,
  /** Where its triangles begin in the vertices of the ray structure. */
  start: u32,
  /** The layer of the first particle, and how far apart two layers are at least. */
  layer: u32,
  gap: f32,
});

export function particleDraw(o: Source, m: T.Material) {
  if (o instanceof T.Line || isFatLine(o)) return true;
  if (o instanceof T.Mesh) {
    if (m instanceof T.SpriteNodeMaterial) return true;
    if (!(m instanceof T.MeshBasicNodeMaterial)) return false;
    if (m.vertexNode) return !!billboardAxes(m);
    if (!m.transparent || o instanceof T.InstancedMesh) return false;
    // A single deformed mesh stays on the vertex path. A GPU emitter
    // can legitimately shrink to one copy while keeping its storage.
    const offset = translatedOffset(m);
    return !!offset && (o.count !== 1 || o.geometry instanceof T.InstancedBufferGeometry ||
      !!(offset.value ?? offset.node?.value)?.isInstancedBufferAttribute);
  }
  if (m instanceof T.SpriteNodeMaterial || o instanceof T.Sprite) return true;
  return Object.values(o.geometry.attributes).some(storage);
}

const usingObject = new WeakMap<TSLMaterial, boolean>();
/** Whether a program asks for the space of the object that a ray meets (tables/materials/inputs.ts). */
export function usesObject(fn?: TSLMaterial) {
  if (!fn) return false;
  let uses = usingObject.get(fn);
  if (uses === undefined) usingObject.set(fn, uses = [fn.code, fn.helpers, fn.afterLighting].some(text => /\bobject_|\bray(Model|Inverse)\b/.test(text ?? "")));
  return uses;
}

const pointAttributes = ["sizeNode","scaleNode","rotationNode"];
const placement = ["positionNode","vertexNode",...pointAttributes];
type Failure = { reason: string; slot?: string; needs?: string[] };
type Plan = {
  object: Source; material: T.Material; version: number; geometry: T.BufferGeometry;
  shape: string; translated?: boolean; program: TSLMaterial; inputs: HybridAttribute[];
  used: number[]; carried: number[]; line?: string[];
  /** What the program was compiled for. */
  context?: NodeMaterialContext;
};
const fail = (reason: string, slot?: string, ...needs: string[]): Failure => ({reason,slot,needs});

function shape(o: Source) {
  const g = o.geometry;
  return Object.entries(g.attributes).map(([name,a]) =>
    [name,size(a),divisor(a),storage(a)].join(":")).join(",");
}

// An arbitrary mesh has no unique billboard extent. Only accept indexed
// rectangular quads with the standard UV orientation and complete draw.
function rectangle(g: T.BufferGeometry) {
  const p = g.getAttribute("position"), uv = g.getAttribute("uv");
  if (!p || !uv || p.itemSize !== 3 || uv.itemSize !== 2 || p.count !== 4 || uv.count !== 4 ||
      g.index?.count !== 6 || storage(g.index) || g.drawRange.start !== 0 || !(g.drawRange.count >= 6) ||
      storage(p) || storage(uv) || g.morphAttributes.position?.length) return false;
  const box = new T.Box3().setFromBufferAttribute(p as T.BufferAttribute);
  if (![box.min.x,box.min.y,box.max.x,box.max.y].every(Number.isFinite) ||
      box.min.x >= box.max.x || box.min.y >= box.max.y || box.min.z !== 0 || box.max.z !== 0) return false;
  const corners = new Set<number>();
  for (let i=0;i<4;i++) {
    const x = uv.getX(i), y = uv.getY(i);
    if ((x !== 0 && x !== 1) || (y !== 0 && y !== 1) ||
        p.getX(i) !== (x ? box.max.x : box.min.x) || p.getY(i) !== (y ? box.max.y : box.min.y)) return false;
    corners.add(x+2*y);
  }
  if (corners.size !== 4) return false;
  for (const start of [0,3]) {
    const i = g.index.getX(start), j = g.index.getX(start+1), k = g.index.getX(start+2);
    const signed = (uv.getX(j)-uv.getX(i))*(uv.getY(k)-uv.getY(i)) -
      (uv.getY(j)-uv.getY(i))*(uv.getX(k)-uv.getX(i));
    if (signed !== 1) return false;
  }
  // Equal areas alone also admit two overlapping triangles sharing a side.
  const index = g.index.array;
  const common = [index[0],index[1],index[2]].filter(i=>index.includes(i,3));
  return common.length === 2 && uv.getX(common[0]) !== uv.getX(common[1]) &&
    uv.getY(common[0]) !== uv.getY(common[1]);
}

export function compileParticles(object: Source, material: T.Material): Plan | Failure {
  if (object instanceof T.Line || isFatLine(object)) {
    const result = compileLine(object,material);
    if (!result.program) return {reason:result.reason,slot:result.slot,needs:result.needs};
    return {object,material,version:material.version,geometry:object.geometry,shape:shape(object),
      program:result.program,inputs:[],line:result.attrs,used:[0,1],
      carried:Array.from({length:result.program.particle!.rows},(_,i)=>i)};
  }
  const points = object instanceof T.Points;
  const mesh = object instanceof T.Mesh;
  const g = object.geometry;
  const m = material as T.PointsNodeMaterial;
  if (points && (g.morphAttributes.position?.length || g instanceof T.InstancedBufferGeometry ||
      !g.hasAttribute("position") || g.getAttribute("position").itemSize !== 3 &&
        !(storage(g.getAttribute("position")) && g.getAttribute("position").itemSize === 4))) return fail("effect-input","position");
  const translated = mesh && !m.vertexNode && !!translatedOffset(material);
  if (translated && (object instanceof T.InstancedMesh || material.vertexColors || (material as T.MeshBasicNodeMaterial).wireframe ||
      g.morphAttributes.position?.length)) return fail("effect-input","geometry","rigid copies of a triangle mesh");
  if (mesh && ((!translated && !rectangle(g)) || object instanceof T.SkinnedMesh || Array.isArray(object.material))) {
    return fail("effect-input","geometry","complete planar quad with standard UV");
  }
  const pixelQuad = material instanceof T.PointsNodeMaterial && !points;
  if (pixelQuad && !m.positionNode) return fail("effect-input","positionNode","a common center per billboard");
  const axes = !points && !pixelQuad && billboardAxes(material);
  if ((m.vertexNode && (!axes || m.rotationNode || m.scaleNode || (m.positionNode && !axes.translation) ||
      (material instanceof T.MeshBasicNodeMaterial && object instanceof T.InstancedMesh))) ||
      m.geometryNode || m.depthNode) {
    return fail("effect-input",m.vertexNode ? "vertexNode" : m.geometryNode ? "geometryNode" : "depthNode");
  }
  if (points && material.vertexColors) {
    const a = g.getAttribute("color");
    if (a && a.itemSize !== 3 && a.itemSize !== 4) return fail("effect-input","color");
  }
  const context: NodeMaterialContext = {
    particles: {center:object instanceof T.Sprite && !pixelQuad && !axes, rect:mesh && !translated, points:pixelQuad, vertices:points,translated},
    hybrid: {extraParameters:true, extraResources:true, attribute(name,source,instanced) {
      const a = source ?? g.getAttribute(name);
      if (!a || a.itemSize < 1 || a.itemSize > 4 || !Number.isInteger(a.itemSize)) return;
      const step = divisor(a,instanced);
      if (points ? step !== 0 : step < 1) return;
      return { name,source,size:a.itemSize,instanced:!!step };
    }},
  };
  let program: TSLMaterial;
  try { program = compileNodeMaterial(material,context); }
  catch (e) { return fail("effect-input","particle",String(e)); }
  const bad = program.dropped.find(d => (placement.includes(d.slot) && !(points && pointAttributes.includes(d.slot))) ||
    ["colorNode","opacityNode","alphaTestNode","maskNode","fragmentNode","outputNode","vertexColors"].includes(d.slot));
  if (!program.particle || bad) return fail("effect-input",bad?.slot,...(bad?.needs ?? []));
  const inputs: HybridAttribute[] = [];
  const column = (a: HybridAttribute) => {
    const id = inputs.findIndex(other => other.name === a.name && other.source === a.source && other.instanced === a.instanced);
    return id < 0 ? inputs.push(a)-1 : id;
  };
  const used = (program.particle.attributes ?? []).map(column);
  const carried = (program.attributes ?? []).map(column);
  return {object,material,version:material.version,geometry:g,shape:shape(object),translated,program,inputs,used,carried,context};
}

interface Layout {
  sources: Attribute[];
  steps: number[];
  cpu: number[];
  gpu: number[];
  stride: number;
  count: number;
  first: number;
  index: T.BufferAttribute | null;
  corners?: number;
  /** Of sprites that are drawn one by one: how many rows of parameters each has, after four for its matrix. A number
   * in there that is always zero stands for its layer. */
  own?: number;
}
const bounds = new WeakMap<T.BufferAttribute,{version:number;first:number;count:number;max:number}>();

function layout(plan: Plan, settings: HybridEffect): Layout | Failure {
  const {object:o,geometry:g} = plan;
  if (plan.line) {
    const {first,drawn}=segmentRange(o as T.Line | T.Mesh);
    if (drawn <= 0 || drawn > 0x100000) return fail("effect-range","line");
    return {sources:[],steps:[],cpu:plan.carried,gpu:[],stride:plan.carried.length,count:drawn,first,index:null};
  }
  const points = o instanceof T.Points;
  const index = points ? g.index : null;
  const first = points ? g.drawRange.start : 0;
  const count = points ? Math.min(g.drawRange.count,(index?.count ?? g.getAttribute("position").count)-first) :
    g instanceof T.InstancedBufferGeometry ? g.instanceCount :
    o instanceof T.Mesh || o instanceof T.Sprite ? o.count : 1;
  if (!Number.isSafeInteger(count) || !Number.isSafeInteger(first) || first < 0 || count <= 0 || count > 0x100000) {
    return fail("effect-range");
  }
  if (points && settings.diameter !== undefined && (!(settings.diameter > 0) || !Number.isFinite(settings.diameter))) {
    return fail("effect-input","diameter");
  }
  let last = first + count - 1;
  if (index) {
    if (storage(index) || !(index.array instanceof Uint16Array || index.array instanceof Uint32Array)) return fail("effect-input","index");
    let range = bounds.get(index);
    if (!range || range.version !== index.version || first !== range.first || count !== range.count ||
        index.usage === T.DynamicDrawUsage) {
      let max = 0;
      for (let k=first;k<first+count;k++) max = Math.max(max,index.getX(k));
      bounds.set(index,range={first,count,max,version:index.version});
    }
    last = range.max;
    if (last >= g.getAttribute("position").count || last >= 0x1000000) return fail("effect-range","index");
  }
  const sources: Attribute[] = [], steps: number[] = [], cpu: number[] = [], gpu: number[] = [];
  for (const [id,col] of plan.inputs.entries()) {
    const a = col.source ?? g.getAttribute(col.name);
    if (!a) return fail("effect-input",col.name);
    const step = divisor(a,col.instanced) || 1;
    if (!Number.isSafeInteger(step) || step < 1 || a.count <= Math.floor(last/step)) return fail("effect-range",col.name);
    if (storage(a)) {
      if (a instanceof T.InterleavedBufferAttribute || !(a.array instanceof Float32Array)) {
        return fail("effect-input",col.name,"float storage attribute");
      }
      gpu.push(id);
    } else cpu.push(id);
    sources.push(a);
    steps.push(step);
  }
  let corners = 0;
  if (plan.translated) {
    const invalid = geometryIssue(o as T.Mesh);
    if (invalid) return fail("effect-input","geometry",invalid);
    const p = g.getAttribute("position");
    corners = g.index?.count ?? p.count;
    if (g.drawRange.start || g.drawRange.count < corners || corners < 3 || corners%3 ||
        [p,g.getAttribute("normal"),g.getAttribute("uv")].some(a=>a && (storage(a) || a.count<p.count))) {
      return fail("effect-input","geometry","complete triangles with CPU positions");
    }
  }
  return {sources,steps,cpu,gpu,stride:cpu.length+Number(!!index),count,first,index,corners};
}

// Source columns are shared by the placement and hit functions. A GPU
// vec3 has a four-float stride, including when Three pads it on first use.
function pipelineKey(plan: Plan, l: Layout) {
  return [plan.program.particle!.name,!!plan.translated,plan.used.join(","),plan.carried.join(","),!!l.index,l.own ?? "",l.cpu.join(","),
    ...l.gpu.map(id=>[id,l.steps[id],size(l.sources[id]!)].join("/"))].join(":");
}
const particleKernel = (kernels: Kernels, plan: Plan, l: Layout, device: GPUDevice) => {
  const key = pipelineKey(plan,l);
  return kernels.make(key,()=>new Shader(key,shader(plan,l)),device);
};
const columns = (plan:Plan) => plan.translated ? 1 : 2+Number(!!plan.line);
const tile = 32; // split large copies over the second dispatch dimension
/** A ray goes on a little behind each sheet that it has passed, so it would miss all but one of the billboards in one
 * plane. Their quads stand in as many layers as this, those that the camera draws later nearer to it. The second half of
 * the layers is behind the first one. */
export const LAYERS = 32;
function shader(plan: Plan, l: Layout) {
  const fn = plan.program.particle!;
  const buffers: string[] = [];
  const reads: string[] = [];
  if (l.stride || plan.translated) buffers.push(`@group(0) var<storage,read> values: array<vec4f>;`);
  l.cpu.forEach((id,k)=>reads[id] = `values[${plan.translated ? "emitter.corners+" : ""}k*${l.stride}u+${k}u]`);
  l.gpu.forEach(id=>{
    const width = size(l.sources[id]!);
    buffers.push(`@group(0) var<storage,read> attr${id}: array<f32>;`);
    const fields = ["0.0","0.0","0.0","1.0"];
    for (let j=0;j<width;j++) fields[j] = `attr${id}[(vertex/${l.steps[id]}u)*${width}u+${j}u]`;
    reads[id] = `vec4f(${fields.join(",")})`;
  });
  return /* wgsl */ `
${Emitter.wgsl}@group(0) var<uniform> emitter: Emitter;
@group(0) var<storage,read_write> positions: array<f32>;
@group(0) var<storage,read_write> records: array<vec4u>;
${buffers.join("\n")}
struct PIn {
  matrix: mat4x4f, pivot: vec3f, cam: vec3f, fwd: vec3f, up: vec3f,
  index: u32, time: f32, diameter: vec2f, pixelDepth: bool, perspective: bool,
  columns: array<vec4f,${Math.max(1,plan.used.length)}>
}
struct POut { center: vec3f, u: vec3f, v: vec3f, visible: bool, custom: vec4f }
fn partInput(i: PIn, col: u32) -> vec4f { return i.columns[col]; }
${plan.line ? "fn pdata(i: PIn, col: u32) -> vec4f { return i.columns[col]; }" : ""}
${fn.helpers}
fn place(i: PIn, p: array<vec4f,8>) -> POut {
  var o: POut;
${fn.code}
  return o;
}
fn corner(id: u32, p: vec3f) {
  let at = (emitter.start+id)*3u;
  positions[at] = p.x;
  positions[at+1u] = p.y;
  positions[at+2u] = p.z;
}
fn axis(v: vec3f) -> u32 {
  let t = v * inverseSqrt(max(dot(v,v),1e-28));
  let u = vec3u(round((clamp(t,vec3f(-1),vec3f(1))+1.0)*511.0));
  return u.x | (u.y << 10u) | (u.z << 20u);
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3u) {
  let k = gid.x;
  if (k >= emitter.count) { return; }
  let vertex = ${l.index ? `u32(values[k*${l.stride}u+${l.cpu.length}u].x)` : l.own === undefined ? "emitter.first+k" : "0u"};
  ${reads.map((r,j)=>`let col${j} = ${r};`).join("\n  ")}
  var item: PIn;
  ${l.own === undefined ? `item.matrix = emitter.model;
  var own = emitter.params;` : `let row = k*${l.stride}u;
  item.matrix = mat4x4f(vec4f(values[row].xyz,0),values[row+1u],values[row+2u],values[row+3u]);
  var own: array<vec4f,8>;
  ${Array.from({length:l.own},(_,j)=>`own[${j}] = values[row+${4+j}u];`).join("\n  ")}`}
  item.pivot = item.matrix[3].xyz;
  item.cam = emitter.camera;
  item.fwd = emitter.forward;
  item.up = emitter.up;
  item.index = vertex;
  item.time = emitter.clock;
  item.diameter = emitter.diameter;
  item.pixelDepth = emitter.pixelDepth != 0u;
  item.perspective = emitter.perspective != 0u;
  ${plan.used.map((id,j)=>`item.columns[${j}] = col${id};`).join("\n  ")}
  let q = place(item,own);
  ${plan.translated ? `
  let start = gid.y*${tile}u;
  let base = k * emitter.corners;
  for (var j=start; j<min(start+${tile}u,emitter.corners); j++) {
    let p = values[j].xyz + q.center;
    corner(base+j,select(vec3f(0),p,all(abs(p)<vec3f(1e18))));
  }
  if (start != 0u) { return; }
  let pivot = (emitter.model * vec4f(q.center,1)).xyz;
  ` : `
  let base = 6u*k;
  // The normal on the side of the camera.
  var side = cross(q.u,q.v);
  side *= select(-1.0,1.0,dot(side,select(-emitter.forward,emitter.camera-q.center,item.perspective)) >= 0.0) / max(length(side),1e-20);
  var c = q.center;
  ${plan.line ? "" : `let layer = ${l.own === undefined ? "emitter.layer+k" : "u32(values[row].w)"};
  // Positions and distances have 24 bits.
  let gap = max(emitter.gap,1e-6*max(distance(emitter.camera,q.center),length(q.center)));
  c += side * gap * f32(i32((layer+${LAYERS/2}u)%${LAYERS}u)-${LAYERS/2});`}
  c = (emitter.inverse * vec4f(c,1)).xyz;
  var x = (emitter.inverse * vec4f(q.u,0)).xyz;
  var y = (emitter.inverse * vec4f(q.v,0)).xyz;
  // Invalid transforms must never enter the acceleration structure.
  if (!q.visible || !all(abs(c)+abs(x)+abs(y) < vec3f(1e18))) {
    c = vec3f(0); x = vec3f(0); y = vec3f(0);
  }
  corner(base,c-x-y); corner(base+1u,c+x-y); corner(base+2u,c+x+y);
  corner(base+3u,c-x-y); corner(base+4u,c+x+y); corner(base+5u,c-x+y);
  let pivot = q.center;
  `}
  let at = emitter.address+k*${columns(plan)+plan.carried.length}u;
  records[at] = vec4u(bitcast<vec3u>(pivot),vertex);
  ${plan.translated ? "" : "records[at+1u] = vec4u(axis(side),axis(q.u),axis(q.v),pack2x16float(0.5/max(vec2f(length(q.u),length(q.v)),vec2f(1e-5))));"}
  ${plan.line ? "records[at+2u] = bitcast<vec4u>(q.custom);" : ""}
  ${plan.carried.map((id,j)=>`records[at+${columns(plan)+j}u] = bitcast<vec4u>(col${id});`).join("\n  ")}
}
`;
}

// Particle hits share the normal table. Two 16-byte columns replace the
// two triangles' normals. Additional columns only exist for values needed
// in a color/mask graph. No per-particle instance rows or extra bindings.
const row = hitIn("row"), particle = particleIn("row");
export const particleUV = /* wgsl */ `
fn billboardUV(triangle: u32, b: vec2f) -> vec2f {
  return select(vec2f(b.x+b.y,b.y),vec2f(b.x,b.x+b.y),(triangle & 1u) != 0u);
}
// How much of its texture a quad has in a unit of length.
fn particleDensity(row: MaterialRow, triangle: u32) -> vec2f {
  return unpack2x16float(triangles[placeOf(${row.normals}) + (triangle/2u)*placeOf(${particle.stride}) + 1u].w);
}
fn isBillboard(row: MaterialRow) -> bool { return isMarked(${particle.stride}) && ${particle.triangles} == 0.0; }
// Whether its hits are the same for a material without the transforms of the instance.
fn inWorldSpace(row: MaterialRow) -> bool { return isBillboard(row) && (u32(${particle.kind}) & ${particleFlags.object}u) == 0u; }
// Whether a ray meets a quad from the side where the camera is not.
fn billboardBehind(row: MaterialRow, triangle: u32, d: vec3f) -> bool {
  return isBillboard(row) &&
    dot(unpack(triangles[placeOf(${row.normals}) + (triangle/2u)*placeOf(${particle.stride}) + 1u].x),d) > 0.0;
}
`;

export const particleHit = /* wgsl */ `
fn particleAttribute(i: MatIn, column: u32) -> vec4f {
  return bitcast<vec4f>(triangles[i.object+column]);
}
fn object_local_point(i: MatIn, point: vec3f) -> vec3f { return rayInverse * vec4f(point,1); }
${lineHit}
`;

export const readParticle = /* wgsl */ `
  if (isMarked(${particle.stride}) && ${particle.triangles} == 0.0) {
    let address = placeOf(${row.normals}) + (primitive/2u)*placeOf(${particle.stride});
    let center = triangles[address];
    let axes = triangles[address+1u];
    let st = billboardUV(primitive,b);
    var input: MatIn;
    input.wp = p;
    input.op = bitcast<vec3f>(center.xyz);
    input.n = oriented(unpack(axes.x),d);
    input.ng = input.n;
    input.view = -d;
    input.uv = vec2f(st.x,1.0-st.y);
    input.t = normalize(unpack(axes.y));
    input.b = normalize(unpack(axes.z));
    input.time = params.time;
    input.depth = depth;
    input.power = 1e20;
    input.bary = b;
    input.inst = select(center.w,0u,(u32(${particle.kind}) & ${particleFlags.points}u) == ${particleFlags.points}u);
    input.tri = center.w;
    input.object = address+2u;
    input.custom = vec4f(1);
    setChannels(row,primitive,b);
    let slide = d / min(dot(d,input.n),-0.02);
    let axis = mat2x3f(input.t,input.b);
    let density = unpack2x16float(axes.w);
    uvPixel = mat2x2f((rayPixel[0] - slide*dot(input.n,rayPixel[0]))*axis*density, (rayPixel[1] - slide*dot(input.n,rayPixel[1]))*axis*density);
    return ShadedHit(input,row,st);
  }
`;

const identity = new T.Matrix4();
/** The layers of the draws that share their plane with others. */
type Layers = ReadonlyMap<Source,number>;

export class ParticleBatch {
  readonly mesh: T.Mesh;
  readonly plan: Plan;
  readonly stride: number;
  private readonly emitter = Emitter.create();
  private readonly next = Emitter.create();
  private readonly numbers = new Float32Array(Emitter.bytes(this.next).buffer);
  private readonly inverse = new T.Matrix4();
  private readonly stamp: unknown[] = [];
  private data = new Float32Array(0);
  /** The rows of the sprites before they are compared. */
  private staged = new Float32Array(0);
  private bindings: GPUBuffer[] = [];
  private group?: GPUBindGroup;
  private kernel?: Kernel;
  private uniform?: GPUBuffer;
  private inputs?: GPUBuffer;
  private streams: Record<string, GPUBuffer> = {};
  preview?: Layout;
  private pending = false;
  private address = -1;
  private table?: GPUBuffer;
  block?: TriangleBlock;
  /** The vertices of its ray structure. */
  private buffer?: GPUBuffer;
  /** Whether these are in world space. */
  private world = false;
  count = 0;
  corners = 0;
  /** Drawn one by one, with one material: each particle is one of them. */
  private readonly sprites?: readonly T.Sprite[];
  private readonly layers: Layers;
  get vertices() { return this.count*(this.corners || 6); }
  /** Copies of a mesh keep its vertices and normals, which stand for those in the world only without a transform. */
  get moves() { return !!this.corners && !this.mesh.matrixWorld.equals(identity); }
  revision = 0;
  frame = 0;
  /** For how many frames it has not changed. */
  rested = 0;
  constructor(plan: Plan, layers: Layers, sprites?: readonly T.Sprite[]) {
    this.plan = plan;
    this.layers = layers;
    this.sprites = sprites;
    // The proxy supplies only material and world transform to the common
    // section/row code. Its quad is never sent to a camera or to the BLAS.
    this.mesh = new T.Mesh(new T.PlaneGeometry(),plan.material);
    this.stride = columns(plan)+plan.carried.length;
  }

  update(l: Layout, settings: HybridEffect, frame: NodeMaterialFrame, width: number, height: number, gap: number,
      device?: GPUDevice, read?: ReadStorage, kernels?: Kernels): number | Failure {
    const {plan,next} = this;
    const {object,material,program} = plan;
    const fn = program.particle!;
    this.count = l.count;
    this.corners = l.corners ?? 0;
    const world = this.sprites ? identity : object.matrixWorld;
    this.mesh.matrixWorld.copy(world);
    this.block = undefined;
    if (!device || !read || !kernels) { this.preview = l; return 0; }
    const limits = device.limits;
    const max = Math.min(limits.maxStorageBufferBindingSize,limits.maxBufferSize);
    const bytes = this.vertices*12, inputBytes = (this.corners+l.stride*l.count)*16;
    if (Math.max(bytes,inputBytes,l.count*this.stride*16)>max ||
        2+Number(!!inputBytes)+l.gpu.length > limits.maxStorageBuffersPerShaderStage ||
        this.corners > tile*limits.maxComputeWorkgroupsPerDimension ||
        l.count > 64*limits.maxComputeWorkgroupsPerDimension) return fail("effect-range","storage");
    const camera = frame.camera!;
    if (!Number.isFinite(world.determinant()) || world.determinant() === 0) return fail("effect-input","matrixWorld");
    const projection = camera.projectionMatrix.elements;
    const perspective = !(camera instanceof T.OrthographicCamera);
    const position = new T.Vector3().setFromMatrixPosition(camera.matrixWorld);
    const forward = camera.getWorldDirection(new T.Vector3());
    const up = new T.Vector3().setFromMatrixColumn(camera.matrixWorld,1).normalize();
    frame.object = object;
    frame.material = material;
    try { if (!this.sprites) next.params.set(fn.params(frame)); }
    catch (e) { return fail("effect-input","uniform",String(e)); }
    world.toArray(next.model);
    this.inverse.copy(world).invert();
    (this.world ? identity : this.inverse).toArray(next.inverse);
    next.start = this.emitter.start;
    next.layer = this.emitter.layer;
    next.gap = gap;
    position.toArray(next.camera);
    next.clock = fn.inputs.time ? frame.time : 0;
    forward.toArray(next.forward);
    next.count = l.count;
    up.toArray(next.up);
    next.address = this.emitter.address;
    next.diameter[0] = settings.diameter ?? 2/(width*Math.abs(projection[0]));
    next.diameter[1] = settings.diameter ?? 2/(height*Math.abs(projection[5]));
    next.pixelDepth = Number(perspective && settings.diameter === undefined);
    next.perspective = Number(perspective);
    next.first = l.first;
    next.corners = this.corners;
    // The counts are far too small to look like a number without an end.
    if (!this.numbers.every(Number.isFinite)) return fail("effect-input","uniform");
    const streams: Record<string, GPUBuffer> = {};
    for (const id of l.gpu) {
      const a = l.sources[id] as T.BufferAttribute;
      const gpu = read(a);
      if (!gpu || !(gpu.usage & GPUBufferUsage.STORAGE) || gpu.size > max || gpu.size < a.count*size(a)*4) {
        return fail("effect-input",plan.inputs[id]!.name,"WebGPU storage buffer");
      }
      streams["attr"+id] = gpu;
    }
    const kernel = particleKernel(kernels,plan,l,device);
    if (!kernel) return fail("effect-input");
    this.uniform ??= device.createBuffer({size:Emitter.size,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
    let uploaded = 0;
    if (this.sprites) {
      try { if (this.arrange(l,frame)) uploaded = inputBytes; }
      catch (e) { return fail("effect-input","uniform",String(e)); }
      if (!this.inputs || this.inputs.size < inputBytes || this.inputs.size > 4*inputBytes) {
        // Room for a few more, unless this is the first time.
        const size = this.inputs ? Math.min(max,inputBytes+16*l.stride*(l.count>>1)) : inputBytes;
        this.inputs?.destroy();
        this.inputs = device.createBuffer({size,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
        uploaded = inputBytes;
      }
      if (uploaded) device.queue.writeBuffer(this.inputs,0,this.data,0,inputBytes/4);
      streams.values = this.inputs;
    } else if (inputBytes) {
      const stamp: unknown[] = [l.first,l.count,l.index,l.index?.version];
      let dynamic = l.index?.usage === T.DynamicDrawUsage;
      if (plan.translated) {
        const g = plan.geometry, p = raw(g.getAttribute("position"));
        stamp.push(p,p.version,g.index,g.index?.version,this.corners);
        dynamic ||= p.usage === T.DynamicDrawUsage || g.index?.usage === T.DynamicDrawUsage;
      }
      if (plan.line) {
        const g = plan.geometry;
        stamp.push(g.index,fn.dataVersion(object));
        dynamic ||= g.index?.usage === T.DynamicDrawUsage;
        for (const name of plan.line) {
          const a = g.getAttribute(name);
          stamp.push(a);
          dynamic ||= !!a && raw(a).usage === T.DynamicDrawUsage;
        }
      } else for (const id of l.cpu) {
        const a = l.sources[id]!;
        stamp.push(a,raw(a).version,l.steps[id]);
        dynamic ||= raw(a).usage === T.DynamicDrawUsage;
      }
      if (!this.inputs || this.inputs.size !== inputBytes) {
        this.inputs?.destroy();
        this.inputs = device.createBuffer({size:inputBytes,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
        if (!plan.line) this.data = new Float32Array(inputBytes/4);
        dynamic = true;
      }
      if (dynamic || stamp.length !== this.stamp.length || stamp.some((v,k)=>this.stamp[k]!==v)) {
        if (this.corners) {
          const g = plan.geometry, p = g.getAttribute("position");
          for (let k=0;k<this.corners;k++) writeAttribute(this.data,k*4,p,g.index ? g.index.getX(k) : k);
        }
        if (plan.line) this.data = fn.data(object,l.count,k=>k+l.first) as Float32Array<ArrayBuffer>;
        else if (l.stride) for (let k=0;k<l.count;k++) {
          const vertex = l.index ? l.index.getX(l.first+k) : l.first+k;
          const base = (this.corners+k*l.stride)*4;
          for (let j=0;j<l.cpu.length;j++) {
            const id = l.cpu[j]!;
            writeAttribute(this.data,base+4*j,l.sources[id]!,Math.floor(vertex/l.steps[id]!));
          }
          if (l.index) this.data[base+4*l.cpu.length] = vertex;
        }
        device.queue.writeBuffer(this.inputs,0,this.data);
        this.stamp.splice(0,this.stamp.length,...stamp);
        uploaded += inputBytes;
      }
      streams.values = this.inputs;
    }
    // A storage attribute can be changed by renderer.compute() without
    // bumping its JS version. Never infer a static GPU stream from that.
    const edited = Emitter.set(this.emitter,next);
    const changed = edited || this.pending || !!uploaded || l.gpu.length > 0 || kernel !== this.kernel;
    if (kernel !== this.kernel) this.group = undefined;
    this.kernel = kernel;
    this.streams = streams;
    this.rested = changed ? 0 : this.rested+1;
    if (changed) { this.revision++; this.pending = true; }
    return uploaded;
  }

  /** The rows of each sprite: its matrix, and what the placement reads of it and of its material. False without a change. */
  private arrange({ count, stride, own = 0 }: Layout, frame: NodeMaterialFrame) {
    const fn = this.plan.program.particle!, length = 4 * stride * count, { layers } = this;
    if (this.staged.length < length) {
      this.data = new Float32Array(2 * length);
      this.staged = new Float32Array(2 * length);
    }
    const { data: before, staged: now } = this;
    let at = 0, params: number[] | undefined;
    for (const sprite of this.sprites!) {
      now.set(sprite.matrixWorld.elements, at);
      if (layers.size) now[at + 3] = layers.get(sprite) ?? 0;
      at += 16;
      if (!own) continue;
      frame.object = sprite;
      params = fn.params(frame, params, !!params);
      for (let i = 0; i < 4 * own; i++) now[at++] = params[i];
    }
    for (let i = 0; i < length; i++) if (now[i] !== before[i]) {
      this.data = now;
      this.staged = before;
      return true;
    }
    return false;
  }

  /** The layer of the first particle. */
  raise() {
    const {emitter} = this, layer = this.layers.get(this.plan.object) ?? 0;
    if (emitter.layer === layer) return;
    emitter.layer = layer;
    this.revision++;
    this.pending = true;
  }

  /** Its triangles go into the vertices of a ray structure, from `start` on. */
  place(buffer: GPUBuffer, start: number, world: boolean) {
    const {emitter} = this;
    if (this.buffer === buffer && emitter.start === start && this.world === world) return;
    this.buffer = buffer;
    emitter.start = start;
    this.world = world;
    (world ? identity : this.inverse).toArray(emitter.inverse);
    this.revision++;
    this.pending = true;
  }

  /** Sends what its pass needs. Nothing if the triangles are as they were. */
  prepare(device: GPUDevice, table: GPUBuffer) {
    const block = this.block!;
    if (!this.pending && this.address === block.offset && this.table === table) return 0;
    this.emitter.address = block.offset;
    device.queue.writeBuffer(this.uniform!,0,Emitter.bytes(this.emitter));
    const kernel = this.kernel!;
    const buffers = kernel.resources({ ...this.streams, emitter: this.uniform, positions: this.buffer, records: table });
    if (!this.group || buffers.some((b,i)=>this.bindings[i]!==b)) {
      this.bindings = buffers;
      this.group = kernel.group(device,buffers);
    }
    this.address = block.offset;
    this.table = table;
    this.pending = false;
    return Emitter.size;
  }

  encode(pass: GPUComputePassEncoder, device: GPUDevice) {
    pass.setPipeline(this.kernel!.pipeline(device));
    pass.setBindGroup(0,this.group!);
    pass.dispatchWorkgroups(Math.ceil(this.count/64),Math.max(1,Math.ceil(this.corners/tile)));
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.inputs?.destroy();
    this.uniform?.destroy();
  }
}

/** The sprites of a frame with one material that the same rays meet. Each is a draw of its own. */
interface Crowd {
  sprites: T.Sprite[];
  plan?: Plan | Failure;
  /** Of the plan. */
  material?: T.Material;
  version: number;
  /** The last frame in which a sprite asked for it, also if none could join. */
  frame: number;
  /** Whether one hit record can stand for all of them. */
  alike: boolean;
}

export class ParticlePass {
  readonly sets = new ParticleSets();
  /** By the object, or by the sprites that share it. */
  private readonly entries = new Map<Source | Crowd,ParticleBatch>();
  /** By their material, or by the sprite if each is to be a batch: those that reflections show, and those that all rays meet. */
  private readonly crowds = new Map<T.Material | T.Sprite,[Crowd,Crowd]>();
  private readonly kernels: Kernels;
  private frame = 0;
  private width = 1;
  private height = 1;
  private gap = 0;
  private readonly layers = new Map<Source,number>();
  private readonly state: NodeMaterialFrame;
  private readonly device?: GPUDevice;
  private readonly read?: ReadStorage;
  bytes = 0;
  dispatched = 0;

  constructor(renderer?: T.WebGPURenderer, device?: GPUDevice, read?: ReadStorage, errorOf?: ErrorOf) {
    this.device = device;
    this.read = read;
    this.kernels = new Kernels(errorOf);
    this.state = {renderer,object:null,material:null,camera:null,scene:null,time:0};
  }

  begin(scene:T.Scene,camera:T.Camera,time:number,width:number,height:number,normalBias:number) {
    this.state.scene = scene;
    this.state.camera = camera;
    this.state.time = time;
    this.width = width;
    this.height = height;
    this.gap = 1.5*Math.max(1e-5,0.05*normalBias); // (What a ray leaves out behind a sheet: `advance` in passes/hits/paths.ts.)
    this.bytes = this.dispatched = 0;
    this.sets.begin(this.device?.limits);
    this.frame++;
  }

  async compileAsync(preview: ParticlePass) {
    const jobs: (Promise<void> | undefined)[] = [];
    const device = this.device!;
    for (const batch of preview.entries.values()) {
      const l = batch.preview;
      if (!l || !batch.block) continue;
      jobs.push(particleKernel(this.kernels,batch.plan,l,device)?.compileAsync(device));
    }
    await Promise.all(jobs);
  }

  /** Puts a sprite that is drawn once to the others with its material, and returns all of them. False if it needs a batch
   * of its own: its color depends on the object, or its material reads attributes. */
  join(sprite: T.Sprite, material: T.Material, marked: boolean, key: T.Material | T.Sprite = material): Failure | T.Sprite[] | false {
    let pair = this.crowds.get(key);
    if (!pair) {
      const none = (): Crowd => ({ sprites: [], version: -1, frame: -1, alike: false });
      this.crowds.set(key, pair = [none(), none()]);
    }
    const crowd = pair[Number(marked)];
    crowd.frame = this.frame;
    if (crowd.material !== material || crowd.version !== material.version) {
      const plan = crowd.plan = compileParticles(sprite, material);
      crowd.material = material;
      crowd.version = material.version;
      crowd.alike = !("reason" in plan) && !plan.inputs.length && !plan.program.perObject && !usesObject(plan.program);
    }
    if ("reason" in crowd.plan!) return crowd.plan;
    if (!crowd.alike) return false;
    crowd.sprites.push(sprite);
    return crowd.sprites;
  }

  /** Gives a layer to each draw that is as far from the camera as another one, in the order in which the camera draws them. */
  private stack() {
    const { layers, entries, frame } = this, view = this.state.camera!.matrixWorld.elements;
    const planes = new Map<number,Source | Source[]>(), stacks: Source[][] = [];
    const stand = (o: Source) => {
      const m = o.matrixWorld.elements, depth = Math.fround(m[12]*view[8]+m[13]*view[9]+m[14]*view[10]);
      const others = planes.get(depth);
      if (!others) planes.set(depth,o);
      else if (Array.isArray(others)) others.push(o);
      else {
        const stack = [others,o];
        planes.set(depth,stack);
        stacks.push(stack);
      }
    };
    const emitters = [...entries.values()].filter(batch=>batch.frame === frame);
    for (const {plan} of emitters) if (!plan.line && !plan.translated) stand(plan.object);
    for (const pair of this.crowds.values()) for (const {sprites} of pair) sprites.forEach(stand);
    layers.clear();
    // Room for the first particles of an emitter. How many it has can change with every frame.
    const room = (o: Source) => o instanceof T.Sprite && o.count === 1 ? 1 : 5, half = LAYERS/2;
    for (const stack of stacks) {
      const places = new Map<number,Source[]>();
      for (const o of stack.sort((a,b)=>a.renderOrder-b.renderOrder || a.id-b.id)) {
        const m = o.matrixWorld.elements, place = m[12]+Math.SQRT2*m[13]+Math.PI*m[14], others = places.get(place);
        if (others) others.push(o);
        else places.set(place,[o]);
      }
      let layer = 0;
      for (const all of places.values()) {
        // Where the layers start again, they must not part what stands in the same place.
        if (layer%half+all.reduce((sum,o)=>sum+room(o),0) > half) layer = Math.ceil(layer/half)*half;
        for (const o of all) {
          layers.set(o,layer);
          layer += room(o);
        }
      }
    }
    for (const batch of emitters) batch.raise();
  }

  /** The sprites that joined others, as batches. */
  *joined(): Iterable<{ sprite: T.Sprite; batch: ParticleBatch | Failure }> {
    if (this.device) this.stack();
    for (const pair of this.crowds.values()) for (const crowd of pair) {
      const { sprites } = crowd, plan = crowd.plan as Plan, [sprite] = sprites, count = sprites.length;
      if (!sprite) continue;
      let batch = this.entries.get(crowd);
      if (batch?.plan !== plan) {
        batch?.dispose();
        this.entries.set(crowd, batch = new ParticleBatch(plan, this.layers, sprites));
      }
      plan.object = sprite;
      const own = plan.program.particle!.slots;
      yield { sprite, batch: this.update(batch, { sources: [], steps: [], cpu: [], gpu: [], stride: 4 + own, own, count, first: 0, index: null }, {}) };
    }
  }

  add(object:Source,material:T.Material,settings:HybridEffect): ParticleBatch | Failure {
    let batch = this.entries.get(object);
    if (!batch || batch.plan.material !== material || batch.plan.version !== material.version ||
        batch.plan.geometry !== object.geometry || batch.plan.shape !== shape(object)) {
      const plan = compileParticles(object,material);
      if ("reason" in plan) return plan;
      batch?.dispose();
      this.entries.set(object,batch = new ParticleBatch(plan,this.layers));
    } else if (object instanceof T.Mesh && !batch.plan.line && !batch.plan.translated && !rectangle(object.geometry)) {
      return fail("effect-input","geometry","complete planar quad with standard UV");
    }
    const draw = layout(batch.plan,settings);
    return "reason" in draw ? draw : this.update(batch,draw,settings);
  }

  private update(batch: ParticleBatch, draw: Layout, settings: HybridEffect): ParticleBatch | Failure {
    if (this.state.camera?.parent === null && this.state.camera.matrixWorldAutoUpdate) this.state.camera.updateMatrixWorld();
    const result = batch.update(draw,settings,this.state,this.width,this.height,this.gap,this.device,this.read,this.kernels);
    if (typeof result !== "number") return result;
    this.bytes += result;
    batch.frame = this.frame;
    return batch;
  }

  end() {
    for (const [o,batch] of this.entries) if (batch.frame !== this.frame || !batch.block) {
      batch.dispose();
      this.entries.delete(o);
    }
    for (const [key,pair] of this.crowds) {
      if (pair.every(crowd => crowd.frame !== this.frame)) this.crowds.delete(key);
      for (const {sprites} of pair) sprites.length = 0;
    }
    this.state.object = this.state.material = this.state.camera = this.state.scene = null;
  }

  get active() { return this.entries.size > 0; }

  /** Their triangles, for the ray scene and the `table` of hits. */
  record(graph: RenderGraph, table: GPUBuffer) {
    const device = this.device!, due: ParticleBatch[] = [];
    for (const {members} of this.sets.all()) for (const batch of members) {
      const bytes = batch.prepare(device,table);
      if (!bytes) continue;
      due.push(batch);
      this.bytes += bytes;
      this.dispatched += batch.count;
    }
    if (due.length) graph.addComputePass("ThreeRT particles").allowPassCulling(false).setRenderFunc(({compute}) => {
      for (const batch of due) batch.encode(compute,device);
    });
  }

  dispose() {
    for (const batch of this.entries.values()) batch.dispose();
    this.sets.dispose();
    this.entries.clear();
    this.crowds.clear();
    this.kernels.clear();
  }
}
