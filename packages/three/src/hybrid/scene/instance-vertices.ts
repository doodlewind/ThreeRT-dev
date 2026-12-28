import * as T from "three/webgpu";
import { validMorphTargets } from "./pose.ts";
import { divisor, writeAttribute } from "./attributes.ts";
import type { HybridAttribute } from "../../types.ts";
import type { ObjectLayout, Shape } from "./batched.ts";

type Attribute = NonNullable<HybridAttribute["source"]>;
const raw = (a: Attribute) => a instanceof T.InterleavedBufferAttribute ? a.data : a;

// setMorphAt stores one leading base influence followed by N weights.
// The ray dispatch consumes the original targets in both coordinate modes.
export function instanceMorphIssue(o:T.InstancedMesh) {
  const t=o.morphTexture;
  if (!t) return;
  const g=o.geometry, image=t.image;
  const count=g.morphAttributes.position?.length ?? 0;
  if (!validMorphTargets(g,count) ||
      !t.isDataTexture || t.format!==T.RedFormat || t.type!==T.FloatType || t.flipY ||
      !(image?.data instanceof Float32Array) || image.width!==1+count || image.height<o.count ||
      image.data.length<image.width*o.count || !Number.isInteger(o.count) || o.count<1 || o.count>o.instanceMatrix.count) return "instanced-morph";
}

// The stride crosses the shader interface as an exact f32 integer.
// A gap or a material boundary requires the original geometry indices.
export function trianglesPerCopy(length: number, sections?: Uint32Array) {
  if (length <= 0 || length % 3 !== 0 || length / 3 > 2 ** 24) return 0;
  if (sections && (sections.length !== 3 || sections[0] !== 0 || sections[1] !== length)) return 0;
  return length / 3;
}

// positionNode runs *after* instance placement. A wave in positionLocal can
// therefore change the shape of every copy independently. Keep one vertex
// dispatch and one BLAS. A complete draw can address its copies by triangle.
// Static instancing without a vertex graph still shares its prototype BLAS.
const identity = new T.Matrix4().elements;
export class InstanceVertices {
  readonly capacity: number;
  private active: number;
  get count() { return this.active; }
  get indexCount() { return (this.sourceIndex?.count ?? 0) * this.active; }
  readonly width: number;
  buffer?: GPUBuffer;
  readonly stride: number;
  index?: T.BufferAttribute;
  private readonly stamp: unknown[] = [];
  private sourceIndex?: T.BufferAttribute;
  private sourceVersion?: number;
  private readonly columns: Float32Array<ArrayBuffer>;
  private weightVersion?: number;
  private textureVersion?: number;
  private packetCache?: { sections?: Uint32Array; trianglesPerCopy: number };
  private pattern?: Uint32Array;
  private range = 0;

  constructor(capacity: number, width: number) {
    this.active = this.capacity = capacity;
    this.width = width;
    this.stride = 16+4*width;
    this.columns = new Float32Array(width ? capacity*this.stride : 0);
  }

  update(device: GPUDevice, o: T.Mesh, g: T.BufferGeometry, extra: Attribute[], count = this.active) {
    if (count !== this.active) {
      if (!Number.isInteger(count) || count < 1 || count > this.capacity) throw new RangeError("Invalid placement count");
      this.active = count;
      this.packetCache = undefined;
    }
    this.updateIndex(g);
    // A Mesh with InstancedBufferGeometry has per-instance attributes and
    // instanceIndex, but positionLocal has no implicit instance transform.
    const m=o instanceof T.InstancedMesh ? o.instanceMatrix : undefined;
    const morph=o instanceof T.InstancedMesh ? o.morphTexture : undefined;
    // Instance-index-only programs need the rebased topology, but no
    // transform or attribute buffer. Their local inputs are already final.
    if (!m && !this.width) return 0;
    this.buffer ??= device.createBuffer({
      size: this.capacity * this.stride * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const records = count;
    const stamp: unknown[]=[m,m?.version,morph,morph?.source,morph?.image.data,records];
    let changed=m?.usage===T.DynamicDrawUsage;
    for (const a of extra) {
      const column=raw(a);
      stamp.push(a,column.version,divisor(a,true));
      changed ||= column.usage===T.DynamicDrawUsage;
    }
    let bytes=0;
    if (changed || stamp.length!==this.stamp.length || stamp.some((v,i)=>v!==this.stamp[i])) {
      if (m && !extra.length && !morph) {
        device.queue.writeBuffer(this.buffer,0,m.array as Float32Array<ArrayBuffer>,0,this.count*16);
      } else {
        const columns = this.columns;
        for (let i=0;i<records;i++) {
          const base=i*this.stride;
          columns.set(m ? m.array.subarray(i*16,i*16+16) : identity,base);
          if (morph) {
            const {data,width}=morph.image;
            this.columns.set((data as Float32Array).subarray(i*width+1,(i+1)*width),base+16+4*extra.length);
          }
          for (let j=0;j<extra.length;j++) {
            const a=extra[j];
            writeAttribute(this.columns,base+16+4*j,a,Math.floor(i/divisor(a,true)));
          }
        }
        device.queue.writeBuffer(this.buffer,0,columns,0,records*this.stride);
      }
      this.stamp.splice(0,this.stamp.length,...stamp);
      bytes=records*this.stride*4;
    } else if (morph && (this.weightVersion!==morph.version || this.textureVersion!==morph.source.version)) {
      // setMorphAt has no dirty range. Compare only the weight columns,
      // skipping redundant needsUpdate and retaining unrelated transforms.
      const {width,data} = morph.image;
      let first=this.columns.length, end=0;
      for (let i=0;i<this.count;i++) {
        const offset=i*this.stride+16+4*extra.length;
        for (let j=0;j<width-1;j++) {
          const value=data![i*width+j+1];
          if (value===this.columns[offset+j]) continue;
          this.columns[offset+j]=value;
          first=Math.min(first,offset+j);
          end=offset+j+1;
        }
      }
      if (end>first) {
        device.queue.writeBuffer(this.buffer,first*4,this.columns,first,end-first);
        bytes=(end-first)*4;
      }
    }
    this.weightVersion=morph?.version;
    this.textureVersion=morph?.source.version;
    return bytes;
  }

  protected updateIndex(g: T.BufferGeometry) {
    // Topology is immutable across animation frames. Rebase indices once
    // per topology edit so each section can use the same vertex buffer.
    const index=g.index;
    if (!index) {
      this.index?.dispose();
      this.index=this.sourceIndex=undefined;
    } else if (index!==this.sourceIndex || index.version!==this.sourceVersion ||
        index.usage===T.DynamicDrawUsage || this.index?.count!==index.count*this.capacity) {
      const vertices=g.getAttribute("position").count;
      if (this.index?.count!==index.count*this.capacity) {
        this.index?.dispose();
        this.index=new T.BufferAttribute(new Uint32Array(index.count*this.capacity),1);
      }
      for(let i=0;i<this.capacity;i++) for(let k=0;k<index.count;k++)
        this.index.array[i*index.count+k]=index.array[k]+i*vertices;
      this.index.needsUpdate=true;
      this.sourceIndex=index;
      this.sourceVersion=index.version;
    }
  }

  packet(length: number, sections?: Uint32Array) {
    if (this.packetCache && this.range === length && this.pattern?.length === sections?.length &&
        (!sections || sections.every((v, i) => this.pattern![i] === v))) return this.packetCache;
    this.range = length;
    this.pattern = sections?.slice();

    // The rebased stream is in copy order. Keep the candidate flag for
    // alpha tests, glass and other surfaces that need a coverage query.
    const stride = trianglesPerCopy(length, sections);
    if (stride) {
      return this.packetCache = {
        sections: sections?.[2] ? new Uint32Array([0, length * this.count, sections[2]]) : undefined,
        trianglesPerCopy: stride,
      };
    }
    const sample = sections ?? new Uint32Array([0,length,0]);
    const out=new Uint32Array(sample.length*this.count);
    for(let i=0;i<this.count;i++) {
      const start=i*sample.length;
      out.set(sample,start);
      for(let j=0;j<sample.length;j+=3) out[start+j]+=length*i;
    }
    return this.packetCache = { sections: out, trianglesPerCopy: 0 };
  }

  dispose() {
    this.buffer?.destroy();
    this.index?.dispose();
  }
}

/** Tells whether something is still what it was in the last frame. */
class Settled {
  private frame = -1;
  private state: readonly unknown[] = [];

  same(frame: number, state: readonly unknown[]) {
    const { frame: last, state: old } = this;
    this.frame = frame;
    this.state = state;
    return last === frame-1 && old.length === state.length && old.every((v, i) => v === state[i]);
  }
}

/** The corners of all objects of a batch, by their vertices in the batch. The tables of the hits are made from these. */
export class ObjectCorners extends T.BufferAttribute {
  /** By the vertices that each object has for itself, and how many of them there are. */
  readonly own: Uint32Array;
  vertices = 0;

  constructor(own: Uint32Array) {
    super(new Uint32Array(own.length),1);
    this.own = own;
  }
}

/** What rays meet of the objects with vertices of their own. */
export interface ObjectRuns {
  /** One for all objects with as many triangles that lie next to each other. */
  sections: Uint32Array;
  /** For each section the place in `objects` of its first one, and how many triangles each has. */
  runs: Uint32Array;
  /** The numbers of the objects, in the order of their triangles. */
  objects: Uint32Array;
  /** What it was made of. */
  edits: number;
  version: number;
}

/** The same for the objects of a batch, which have different numbers of vertices and triangles. */
export class ObjectVertices extends InstanceVertices {
  private readonly layout: ObjectLayout;
  corners = new ObjectCorners(new Uint32Array(0));
  /** What the objects had in the last frame: their places in the motion table, and their records of a hit. */
  readonly motion = new Settled();
  readonly records = new Settled();
  private runs: ObjectRuns = { sections: new Uint32Array(0), runs: new Uint32Array(0), objects: new Uint32Array(0), edits: -1, version: -1 };
  private version = 0;
  get indexCount() { return this.corners.count; }

  constructor(capacity: number, width: number, layout: ObjectLayout) {
    super(capacity,width);
    this.layout = layout;
  }

  protected override updateIndex(g: T.BufferGeometry) {
    const { version, parts, blocks, starts, vertices, corners: count } = this.layout;
    if (version === this.version) return;
    this.version = version;
    if (this.corners.count < count) {
      const own = new Uint32Array(Math.max(count, 3*Math.ceil(this.corners.count/2)));
      this.index?.dispose();
      this.index = new T.BufferAttribute(own,1);
      this.corners = new ObjectCorners(own);
    }
    const from = g.index?.array, { array, own } = this.corners;
    for (const [i, part] of parts.entries()) {
      if (!part) continue;
      const shift = blocks[2*i] - part.first;
      let k = starts[i];
      for (let j=part.start; j<part.start+part.count; j++) {
        const vertex = from ? from[j] : j;
        array[k] = vertex;
        own[k++] = vertex + shift;
      }
    }
    array.fill(0,count);
    own.fill(0,count);
    this.corners.vertices = vertices;
    this.corners.needsUpdate = this.index!.needsUpdate = true;
  }

  /** `edits` is another number after every change of `shapes`. */
  packets(shapes: readonly (Shape | undefined)[], edits: number): ObjectRuns {
    const { version, starts, order, parts } = this.layout;
    if (this.runs.edits === edits && this.runs.version === version) return this.runs;
    const sections: number[] = [], runs: number[] = [], objects: number[] = [];
    let end = -1, size = 0, flags = -1;
    for (let k=0;k<parts.length;k++) {
      const i = order[k], shape = shapes[i];
      if (!shape) continue;
      const start = starts[i], count = shape.count, flag = shape.sections![2];
      if (start !== end || count !== size || flag !== flags) {
        sections.push(start,0,flag);
        runs.push(objects.length,count/3);
        size = count;
        flags = flag;
      }
      sections[sections.length-2] += count;
      end = start+count;
      objects.push(i);
    }
    return this.runs = { sections: Uint32Array.from(sections), runs: Uint32Array.from(runs), objects: Uint32Array.from(objects), edits, version };
  }
}

// This matches Three's per-instance normal transformation for rotation and
// non-uniform scale. The object-to-world transform is applied at the hit.
export const instanceNormalWGSL = /* wgsl */ `
fn placedNormal(m: mat4x4f, n: vec3f) -> vec3f {
  let basis = mat3x3f(m[0].xyz,m[1].xyz,m[2].xyz);
  let squares = vec3f(dot(basis[0],basis[0]),dot(basis[1],basis[1]),dot(basis[2],basis[2]));
  let normal = basis * (n / max(squares,vec3f(1e-20)));
  return normal * inverseSqrt(max(dot(normal,normal),1e-20));
}
`;
