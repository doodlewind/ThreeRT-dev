import { TriangleTable, type TriangleBlock } from "../scene/triangles.ts";
import * as THREE from "three/webgpu";
import { floats, indices, type HitRecords } from "./records.ts";

// Store the three corner normals and face normal in 16 bytes per triangle.
// The hardware query supplies the primitive ID, barycentrics and transform.
// No device-specific triangle position fetch or GPU readback is needed.
function pack(v: THREE.Vector3) {
  const n = v.normalize();
  return Math.round(511 * (n.x + 1)) | Math.round(511 * (n.y + 1)) << 10 | Math.round(511 * (n.z + 1)) << 20;
}

function write(geometry: THREE.BufferGeometry, table: Uint32Array, offset: number, records?: HitRecords) {
  const p = geometry.getAttribute("position");
  const n = geometry.getAttribute("normal");
  const index = geometry.index?.array;
  const count = geometry.index?.count ?? p.count;
  if (records) {
    const position = floats(p), normal = n ? floats(n) : null, ids = indices(geometry);
    if (position && normal !== undefined && ids !== undefined &&
        records.normals(...position, normal?.[0] ?? null, normal?.[1] ?? 0, normal?.[2] ?? 0, ids, count, table, offset)) return;
  }
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let i = 0; i < count; i += 3) {
    const x = index ? index[i] : i;
    const y = index ? index[i + 1] : i + 1;
    const z = index ? index[i + 2] : i + 2;
    a.fromBufferAttribute(p, x);
    b.fromBufferAttribute(p, y).sub(a);
    c.fromBufferAttribute(p, z).sub(a);
    const face = pack(b.cross(c));
    table[offset++] = n ? pack(a.fromBufferAttribute(n, x)) : face;
    table[offset++] = n ? pack(a.fromBufferAttribute(n, y)) : face;
    table[offset++] = n ? pack(a.fromBufferAttribute(n, z)) : face;
    table[offset++] = face;
  }
}

type Slot = TriangleBlock & {
  p: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  n?: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  i: THREE.BufferAttribute | null;
  pv: number;
  nv?: number;
  iv?: number;
};

export class HitNormals extends TriangleTable<Slot> {
  protected readonly part = "normals";
  private readonly slots = new WeakMap<THREE.BufferGeometry, Slot>();

  particles(g: THREE.BufferGeometry, records: number) {
    const slot = this.claim(this.slots, g, records);
    slot.deviceOnly = true;
    return slot;
  }

  add(g: THREE.BufferGeometry, copies = 1) {
    const known = this.slots.get(g);
    if (known?.frame === this.frame) return known;
    const p = g.getAttribute("position");
    const position = p instanceof THREE.InterleavedBufferAttribute ? p.data : p;
    const n = g.getAttribute("normal");
    const normal = n instanceof THREE.InterleavedBufferAttribute ? n.data : n;
    const i = g.index;
    const b = this.claim(this.slots, g, (i?.count ?? p.count) / 3 * copies);
    if (copies>1) {
      // The instance face dispatch writes transformed normals for each copy.
      b.deviceOnly = true;
      return b;
    }
    if (b.p !== p || b.n !== n || b.i !== i ||
        b.pv !== position.version || b.nv !== normal?.version || b.iv !== i?.version ||
        position.usage === THREE.DynamicDrawUsage || normal?.usage === THREE.DynamicDrawUsage ||
        i?.usage === THREE.DynamicDrawUsage) {
      b.p = p; b.n = n; b.i = i;
      b.pv = position.version; b.nv = normal?.version; b.iv = i?.version;
      b.dirty = true;
    }
    return b;
  }

  protected encode(b: Slot, data: Uint32Array, at: number, records?: HitRecords) {
    write(b.geometry, data, at, records);
  }
}
