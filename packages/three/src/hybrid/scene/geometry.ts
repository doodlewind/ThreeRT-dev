import * as THREE from "three/webgpu";

type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
type Source = THREE.BufferGeometry | THREE.Mesh;
type Stamp = Attribute | number | undefined;

// Ray queries can directly bind packed float3 positions. Standard poses
// use the GPU deformation pass. This fallback packs interleaved/quantized
// positions and evaluates poses that require Three's CPU transforms.
class Prepared {
  readonly geometry = new THREE.BufferGeometry();
  readonly position: THREE.BufferAttribute;
  readonly normal: THREE.BufferAttribute;
  readonly stamp: Stamp[] = [];
  frame = 0;

  constructor(count: number) {
    this.position = new THREE.BufferAttribute(new Float32Array(count * 3), 3);
    this.normal = new THREE.BufferAttribute(new Float32Array(count * 3), 3);
    this.geometry.setAttribute("position", this.position);
  }

  update(mesh: THREE.Mesh, skin?: THREE.SkinnedMesh) {
    const g = mesh.geometry;
    const p = g.getAttribute("position"), n = g.getAttribute("normal");
    this.geometry.setIndex(g.index);
    // Skinning/morphing replaces the position and normal only. Preserve
    // all other named inputs (extra UV sets, colors and TSL attributes).
    this.geometry.attributes = { ...g.attributes, position: this.position };
    if (n) this.geometry.setAttribute("normal", this.normal);
    else this.geometry.deleteAttribute("normal");

    let changed = false, at = 0;
    const remember = (value: Stamp) => {
      if (this.stamp[at] !== value) changed = true;
      this.stamp[at++] = value;
    };
    const attribute = (a?: Attribute) => {
      remember(a);
      if (!a) return;
      const data = a instanceof THREE.InterleavedBufferAttribute ? a.data : a;
      remember(data.version);
      if (data.usage === THREE.DynamicDrawUsage) changed = true;
    };
    attribute(p);
    attribute(n);
    remember(+g.morphTargetsRelative);
    const weights = mesh.morphTargetInfluences;
    if (weights) {
      for (const v of weights) remember(v);
      g.morphAttributes.position?.forEach(attribute);
      g.morphAttributes.normal?.forEach(attribute);
    }
    if (skin) {
      attribute(g.getAttribute("skinIndex"));
      attribute(g.getAttribute("skinWeight"));
      skin.bindMatrix.elements.forEach(remember);
      skin.bindMatrixInverse.elements.forEach(remember);
      for (const bone of skin.skeleton.bones) bone.matrixWorld.elements.forEach(remember);
      for (const inverse of skin.skeleton.boneInverses) inverse.elements.forEach(remember);
    }
    if (!changed && at === this.stamp.length) return 0;
    this.stamp.length = at;

    const v = new THREE.Vector3(), base = new THREE.Vector3(), delta = new THREE.Vector3();
    const direction = new THREE.Vector4();
    const normals = g.morphAttributes.normal;
    for (let i = 0; i < p.count; i++) {
      mesh.getVertexPosition(i, v);
      this.position.setXYZ(i, v.x, v.y, v.z);
      if (!n) continue;
      base.fromBufferAttribute(n, i);
      v.copy(base);
      if (normals && weights) {
        for (let j = 0; j < normals.length; j++) {
          const w = weights[j];
          if (!w) continue;
          delta.fromBufferAttribute(normals[j], i);
          if (!g.morphTargetsRelative) delta.sub(base);
          v.addScaledVector(delta, w);
        }
      }
      if (skin) {
        skin.applyBoneTransform(i, direction.set(v.x, v.y, v.z, 0));
        v.set(direction.x, direction.y, direction.z);
      }
      v.normalize();
      this.normal.setXYZ(i, v.x, v.y, v.z);
    }
    this.position.needsUpdate = this.normal.needsUpdate = true;
    return this.position.array.byteLength;
  }

  dispose() {
    // The source mesh still owns its UVs, vertex colors and indices.
    this.position.dispose();
    this.normal.dispose();
  }
}

type Range = { start: number; count: number };
type Slice = {
  geometry: THREE.BufferGeometry;
  source: THREE.BufferAttribute | null;
  version?: number;
  ranges: Range[];
  frame: number;
};

type Upload = {
  source: WeakRef<THREE.BufferGeometry>;
  position?: THREE.BufferAttribute;
  index?: THREE.BufferAttribute;
};
type Attributes = { has?(a: THREE.BufferAttribute): boolean; delete(a: THREE.BufferAttribute): void };
type Owners = WeakMap<THREE.BufferAttribute, { count: number; borrowed: boolean }>;
const sharedOwners = new WeakMap<Attributes,Owners>();

export class RayGeometry {
  // Off-screen casters and meshlet-only draws bypass the ordinary geometry
  // registration. Own just the source attributes bound by ray queries.
  private readonly uploads = new WeakMap<THREE.BufferGeometry, Upload>();
  private readonly active = new Set<Upload>();
  private readonly owners: Owners;
  private readonly collected = new FinalizationRegistry<Upload>(entry => this.remove(entry));
  private readonly attributes?: Attributes;
  private readonly raster?: { has(a: THREE.BufferAttribute): boolean };

  constructor(attributes?: Attributes, raster?: { has(a: THREE.BufferAttribute): boolean }) {
    this.attributes = attributes;
    this.raster = raster;
    this.owners = (attributes && sharedOwners.get(attributes)) ?? new WeakMap();
    if (attributes) sharedOwners.set(attributes,this.owners);
  }

  track(g: THREE.BufferGeometry, p: THREE.BufferAttribute | undefined, i: THREE.BufferAttribute | null) {
    // Prepared poses, slice indices and placed instances own their copies.
    const position = p === g.attributes.position ? p : undefined;
    const index = i && i === g.index ? i : undefined;
    let entry = this.uploads.get(g);
    if (!entry) {
      if (!position && !index) return;
      entry = { source: new WeakRef(g) };
      this.uploads.set(g, entry);
      this.active.add(entry);
      this.collected.register(g, entry, entry);
      g.addEventListener("dispose", this.release);
    }
    if (entry.position !== g.attributes.position) entry.position = this.replace(entry.position, position);
    if (entry.index !== (g.index ?? undefined)) entry.index = this.replace(entry.index, index);
  }

  private replace(old?: THREE.BufferAttribute, next?: THREE.BufferAttribute) {
    if (old) {
      const owner = this.owners.get(old)!;
      if (--owner.count === 0) {
        this.owners.delete(old);
        // A raster draw can also adopt a buffer first uploaded for rays.
        // In particular, recorded bundles still refer to the original handle.
        if (!owner.borrowed && !this.raster?.has(old)) this.attributes?.delete(old);
      }
    }
    if (next) {
      const owner = this.owners.get(next);
      if (owner) owner.count++;
      else this.owners.set(next,{count:1, borrowed:!!this.attributes?.has?.(next)});
    }
    return next;
  }

  private readonly release = ({ target }: { target: THREE.BufferGeometry }) => {
    const entry = this.uploads.get(target);
    if (entry) this.remove(entry);
  };

  private remove(entry: Upload) {
    if (!this.active.delete(entry)) return;
    const g = entry.source.deref();
    if (g) {
      g.removeEventListener("dispose", this.release);
      this.uploads.delete(g);
      this.collected.unregister(entry);
    }
    this.replace(entry.position);
    this.replace(entry.index);
  }

  private readonly slices = new Map<object, Slice>();
  private readonly copies = new Map<Source, Prepared>();
  private frame = 0;
  preparedBytes = 0;

  begin() {
    this.preparedBytes = 0;
    this.frame++;
  }

  get(mesh: THREE.Mesh) {
    const g = mesh.geometry, p = g.getAttribute("position");
    const skin = mesh instanceof THREE.SkinnedMesh ? mesh : undefined;
    const deforming = skin || mesh.morphTargetInfluences?.some(w => w !== 0);
    if (!deforming && p instanceof THREE.BufferAttribute && p.array instanceof Float32Array) return g;
    const key = deforming ? mesh : g;
    let entry = this.copies.get(key);
    if (!entry || entry.position.count !== p.count) {
      entry?.dispose();
      this.copies.set(key, entry = new Prepared(p.count));
    }
    if (entry.frame !== this.frame) {
      this.preparedBytes += entry.update(mesh, skin);
      entry.frame = this.frame;
    }
    return entry.geometry;
  }

  // Draw calls may start in the middle of the source triangle list. In
  // that case only, canonicalize the index stream so the BLAS, normals and
  // UVs agree on primitive 0. The vertex attributes remain shared.
  align(mesh: object, g: THREE.BufferGeometry, parts: Range[]) {
    let whole = (g.index?.count ?? g.getAttribute("position").count) % 3 === 0;
    for (const { start } of parts) whole &&= start % 3 === 0;
    return whole ? g : this.slice(mesh, g, parts);
  }

  private slice(mesh: object, g: THREE.BufferGeometry, parts: Range[]) {
    const source = g.index;
    let slice = this.slices.get(mesh);
    if (!slice || slice.source !== source || slice.version !== source?.version ||
        source?.usage === THREE.DynamicDrawUsage || slice.ranges.length !== parts.length ||
        slice.ranges.some((r, i) => r.start !== parts[i].start || r.count !== parts[i].count)) {
      slice?.geometry.index?.dispose();
      const indices = new Uint32Array(parts.reduce((sum, p) => sum + p.count, 0));
      let i = 0;
      for (const {start, count} of parts) {
        for (let v = start; v < start + count; v++) indices[i++] = source ? source.array[v] : v;
      }
      const geometry = new THREE.BufferGeometry().setIndex(new THREE.BufferAttribute(indices, 1));
      slice = { geometry, source, version: source?.version, frame: this.frame,
        ranges: parts.map(({ start, count }) => ({ start, count })) };
      this.slices.set(mesh, slice);
      this.preparedBytes += indices.byteLength;
    }
    slice.frame = this.frame;
    slice.geometry.attributes = g.attributes;
    slice.geometry.morphAttributes = g.morphAttributes;
    let start = 0;
    for (const p of parts) { p.start = start; start += p.count; }
    return slice.geometry;
  }

  end() {
    for (const [key, slice] of this.slices) {
      if (slice.frame === this.frame) continue;
      slice.geometry.index?.dispose();
      this.slices.delete(key);
    }
    for (const [key, entry] of this.copies) {
      if (entry.frame === this.frame) continue;
      entry.dispose();
      this.copies.delete(key);
    }
  }

  dispose() {
    for (const entry of this.active) this.remove(entry);
    for (const entry of this.copies.values()) entry.dispose();
    this.copies.clear();
    for (const entry of this.slices.values()) entry.geometry.index?.dispose();
    this.slices.clear();
  }
}
