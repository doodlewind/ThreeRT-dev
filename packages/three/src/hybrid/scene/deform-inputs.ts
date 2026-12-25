// Read-only deformation inputs can be shared by independently animated
// objects. Outputs, palettes, motion and hit offsets always stay per draw.
import * as T from "three/webgpu";
import { writeAttribute } from "./attributes.ts";

type Attribute = T.BufferAttribute | T.InterleavedBufferAttribute;
const array = (a: Attribute) => a instanceof T.InterleavedBufferAttribute ? a.data : a;
const input = (device: GPUDevice, size: number) =>
  device.createBuffer({size,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});

// Measure exactly what is uploaded, after f32 rounding. NaN deliberately
// propagates so an ordered comparison with the shader's limit will fail.
export function magnitude(data: Float32Array, length = data.length) {
  let max = 0;
  for (let i=0;i<length;i++) max = Math.max(max,Math.abs(data[i]));
  return max;
}

interface Stream {
  buffer: GPUBuffer;
  frame: number;
  changed: number;
}
interface Rest extends Stream {
  magnitude: number;
  attributes: (Attribute | undefined)[];
  versions: (number | undefined)[];
}

function reads(attributes: Rest["attributes"], p: Attribute, n: Attribute | undefined, uv: Attribute | undefined, extras: Attribute[]) {
  if (attributes.length !== extras.length + 3 || attributes[0] !== p || attributes[1] !== n || attributes[2] !== uv) return false;
  for (let i=0;i<extras.length;i++) if (attributes[3+i] !== extras[i]) return false;
  return true;
}

function edited({ attributes, versions }: Rest) {
  for (let i=0;i<attributes.length;i++) {
    const a = attributes[i], source = a && array(a);
    if (source && (source.version !== versions[i] || source.usage === T.DynamicDrawUsage)) return true;
  }
  return false;
}

export class DeformationInputs {
  private readonly trackBounds: boolean;
  private readonly vertices = new Map<T.BufferGeometry,Rest[]>();
  private readonly indices = new Map<T.BufferAttribute|number,Stream & {version?:number}>();
  private frame = 0;
  bytes = 0;

  // Programs can share a stream. Keep the tracking decision stable across
  // all consumers, including the first upload of a shared buffer.
  constructor(trackBounds = false) {
    this.trackBounds = trackBounds;
  }

  // Face updates follow scene gathering. Retire both sets of buffers after
  // the previous frame's last consumer, even when a view skipped tracing.
  begin(frame: number) {
    for (const [geometry,list] of this.vertices) {
      for (let i=list.length-1;i>=0;i--) if (list[i].frame !== this.frame) {
        list[i].buffer.destroy();
        list.splice(i,1);
      }
      if (!list.length) this.vertices.delete(geometry);
    }
    for (const [key,stream] of this.indices) if (stream.frame !== this.frame) {
      stream.buffer.destroy();
      this.indices.delete(key);
    }
    this.frame = frame;
    this.bytes = 0;
  }

  rest(device: GPUDevice, g: T.BufferGeometry, extras: Attribute[]): Rest {
    const p = g.getAttribute("position"), n = g.getAttribute("normal"), uv = g.getAttribute("uv");
    const stride = 8+4*extras.length, size = p.count*stride*4;
    let layouts = this.vertices.get(g);
    if (!layouts) this.vertices.set(g, layouts=[]);
    // The same material shader can reference different attributes of one
    // geometry. Compare the ordered sources, not just their lengths.
    let s: Rest | undefined;
    for (const layout of layouts) if (layout.buffer.size === size && reads(layout.attributes, p, n, uv, extras)) { s = layout; break; }
    if (!s) {
      s={buffer:input(device,size),attributes:[p,n,uv,...extras],versions:[],frame:-1,changed:-1,magnitude:Infinity};
      layouts.push(s);
    }
    if (s.frame === this.frame) return s;
    s.frame = this.frame;
    const versions = s.versions;
    if (edited(s)) {
      const data = new Float32Array(stride*p.count);
      for (let k=0;k<p.count;k++) {
        const j = k*stride;
        for (let i=0;i<extras.length;i++) writeAttribute(data,j+8+4*i,extras[i],k);
        data[j] = p.getX(k); data[j+1] = p.getY(k); data[j+2] = p.getZ(k);
        if (n && n.count>k) {
          data[j+4] = n.getX(k); data[j+5] = n.getY(k); data[j+6] = n.getZ(k);
        }
        if (uv && uv.count>k) { data[j+3] = uv.getX(k); data[j+7] = uv.getY(k); }
      }
      device.queue.writeBuffer(s.buffer,0,data);
      if (this.trackBounds) s.magnitude=magnitude(data);
      for (let i=0;i<s.attributes.length;i++) {
        const a = s.attributes[i];
        versions[i] = a && array(a).version;
      }
      s.changed=this.frame;
      this.bytes+=data.byteLength;
    }
    return s;
  }

  faces(device: GPUDevice, idx: T.BufferAttribute|null, n: number): Stream {
    // A non-indexed stream is the identity permutation for its count.
    const key=idx ?? n;
    let s=this.indices.get(key);
    if (!s || s.buffer.size!==n*4) {
      s?.buffer.destroy();
      this.indices.set(key,s={buffer:input(device,n*4),frame:-1,changed:-1});
    }
    if (s.frame!==this.frame && (s.changed<0 || s.version!==idx?.version || idx?.usage===T.DynamicDrawUsage)) {
      const data=idx ? Uint32Array.from(idx.array) : Uint32Array.from({length:n},(_,i)=>i);
      device.queue.writeBuffer(s.buffer,0,data);
      this.bytes+=data.byteLength;
      s.version=idx?.version;
      s.changed=this.frame;
    }
    s.frame=this.frame;
    return s;
  }

  dispose() {
    for (const list of this.vertices.values()) for (const s of list) s.buffer.destroy();
    for (const s of this.indices.values()) s.buffer.destroy();
    this.vertices.clear();
    this.indices.clear();
  }
}
