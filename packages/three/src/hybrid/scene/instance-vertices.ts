import * as T from "three/webgpu";
import { validMorphTargets } from "./pose.ts";
import { divisor, writeAttribute } from "./attributes.ts";
import { magnitude } from "./deform-inputs.ts";
import type { HybridAttribute } from "../../types.ts";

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
  private readonly trackBounds: boolean;
  magnitude = Infinity;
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

  constructor(capacity: number, width: number, trackBounds = false) {
    this.trackBounds = trackBounds;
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
    if (!m && !this.width) {
      if (this.trackBounds) this.magnitude = 1;
      return 0;
    }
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
        if (this.trackBounds) this.magnitude=magnitude(m.array as Float32Array,this.count*16);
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
        this.magnitude=this.trackBounds && !morph ? magnitude(columns,records*this.stride) : Infinity;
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

  private updateIndex(g: T.BufferGeometry) {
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
