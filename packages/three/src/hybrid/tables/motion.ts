// Reprojection data for a view. The prepass writes octahedral world normals
// and two exact base-2048 digits to one RGBA16F attachment. The sign of
// the high digit distinguishes packed copies from individual rows.
import * as THREE from "three/webgpu";
import { Fn, batchIndirectIndex, instanceIndex, select, uniform, vec4 } from "three/tsl";
import { packNormal, packReceiver, unpackReceiver, zeroReflection } from "../shared/receiver.ts";
import { Rows } from "../graph/rows.ts";
import type { NativeWorld } from "../../three-compat.ts";
import { Ranges } from "../../virtual/pool.ts";
import type { OwnShape } from "../scene/batched.ts";
import { contentOf, type GeometryContent } from "../scene/geometry-content.ts";
import { regionCapacity, type ViewParams } from "../shared/view.ts";

export const motionRegionWGSL = /* wgsl */ `
// How many frames can add up at a place. Near something that moves it is a short tail, and not one frame, which would
// gather the light from scratch every time.
fn frameLimit(pos: vec3f) -> u32 {
  for (var i = 0u; i < params.regionCount; i++) {
    let region = params.regions[i];
    let d = pos-region.xyz;
    if (dot(d,d) <= region.w*region.w) { return min(4u,params.historyLimit); }
  }
  return params.historyLimit;
}
`;

type Bounded = Pick<THREE.BufferGeometry, "boundingSphere"> & { computeBoundingSphere?(): void };

// Tight world bounds for rigid motion. Fold nearby parts of a rigid
// assembly together before using a slot. Unbounded geometry only raises
// the residual test, it must not restart the whole temporal filter.
class MotionRegions {
  private readonly items: THREE.Sphere[] = [];
  private readonly first = new THREE.Sphere();
  private readonly second = new THREE.Sphere();
  /** Their number, and four numbers for each. */
  private readonly balls = new Float64Array(1 + 4 * regionCapacity);
  private readonly around = new Float32Array(4);
  count = 0;
  incomplete = false;

  begin() { this.count = 0; this.incomplete = false; }

  private include(s: THREE.Sphere) {
    if (!(s.radius > 0) || !Number.isFinite(s.radius + s.center.length())) {
      this.incomplete = true;
      return;
    }
    for (let i=0; i<this.count; i++) {
      const other = this.items[i];
      if (other.center.distanceToSquared(s.center) < Math.max(other.radius,s.radius)**2) {
        other.union(s);
        return;
      }
    }
    if (this.count >= regionCapacity) { this.incomplete = true; return; }
    (this.items[this.count++] ??= new THREE.Sphere()).copy(s);
  }

  moved(g: Bounded, from: THREE.Matrix4, to: THREE.Matrix4) {
    if (this.incomplete) return;
    if (!g.boundingSphere) g.computeBoundingSphere?.();
    const bounds = g.boundingSphere;
    if (!bounds) { this.incomplete = true; return; }
    const old = this.first.copy(bounds).applyMatrix4(from);
    const next = this.second.copy(bounds).applyMatrix4(to);
    // Include the receiving surfaces right outside the blocker. Distant
    // cast shadows are handled by the coherent radiance test.
    old.radius *= 1.5;
    next.radius *= 1.5;
    if (old.intersectsSphere(next)) this.include(old.union(next));
    else { this.include(old); this.include(next); }
  }

  /** Transform bounding sphere directly by affine row-major 3×4 matrices. */
  moved3x4(g: Bounded, from: Float32Array, fromOff: number, to: Float32Array, toOff: number) {
    if (!g.boundingSphere) g.computeBoundingSphere?.();
    const bounds = g.boundingSphere;
    if (!bounds) { this.incomplete = true; return; }
    const cx = bounds.center.x, cy = bounds.center.y, cz = bounds.center.z, r = bounds.radius * 1.5;
    const apply = (dst: THREE.Sphere, m: Float32Array, o: number) => {
      const m0 = m[o], m1 = m[o + 1], m2 = m[o + 2], m3 = m[o + 3];
      const m4 = m[o + 4], m5 = m[o + 5], m6 = m[o + 6], m7 = m[o + 7];
      const m8 = m[o + 8], m9 = m[o + 9], m10 = m[o + 10], m11 = m[o + 11];
      dst.center.set(m0 * cx + m1 * cy + m2 * cz + m3, m4 * cx + m5 * cy + m6 * cz + m7, m8 * cx + m9 * cy + m10 * cz + m11);
      const s0 = m0 * m0 + m4 * m4 + m8 * m8;
      const s1 = m1 * m1 + m5 * m5 + m9 * m9;
      const s2 = m2 * m2 + m6 * m6 + m10 * m10;
      dst.radius = r * Math.sqrt(Math.max(s0, s1, s2));
    };
    const old = this.first, next = this.second;
    apply(old, from, fromOff);
    apply(next, to, toOff);
    if (old.intersectsSphere(next)) this.include(old.union(next));
    else { this.include(old); this.include(next); }
  }

  /** For the copies of a batch that the GPU places, whose poses the host has. `own` has a ball for each of them. Returns
   * how many have moved. */
  placed(g: Bounded, world: NativeWorld, id: number, own?: Float32Array) {
    if (!own && !g.boundingSphere) g.computeBoundingSphere?.();
    const { items, balls, around } = this, bounds = g.boundingSphere;
    if (!own) {
      if (bounds) bounds.center.toArray(around);
      around[3] = bounds?.radius ?? NaN;
    }
    balls[0] = this.count;
    for (let i = 0; i < this.count; i++) {
      items[i].center.toArray(balls, 4 * i + 1);
      balls[4 * i + 4] = items[i].radius;
    }
    const moved = world.moved(id, own ?? around, balls);
    if (balls[0] < 0) this.incomplete = true;
    this.count = balls[0] < 0 ? ~balls[0] : balls[0];
    for (let i = 0; i < this.count; i++) {
      const item = items[i] ??= new THREE.Sphere();
      item.center.fromArray(balls, 4 * i + 1);
      item.radius = balls[4 * i + 4];
    }
    return moved;
  }

  write(params: ViewParams) {
    params.regionCount = this.count;
    for (let i=0; i<this.count; i++) {
      const { center, radius } = this.items[i];
      center.toArray(params.regions,4*i);
      params.regions[4*i+3] = radius;
    }
  }
}

/** What a history belongs to. */
type Surface = {
  material: THREE.Material;
  materialVersion: number;
  /** Of its geometry, and of the vertices where a program computes them or a copy has a shape of its own. */
  content: number;
  revision: number;
};

type Previous = Surface & {
  /** Where a copy was, if it has a place of its own. All others are where their mesh is, and its record knows that. */
  matrix?: THREE.Matrix4;
  moved: boolean;
  nativeWorld?: NativeWorld;
  id: number;
  tint?: THREE.Color;
  colorWeights?: Float32Array;
};

/** Whether a history can go on with the surface of this frame. It belongs to that one from now on. A copy with a shape of its
 * own does not mind what is written for the others. */
function goesOn(old: Surface, m: THREE.Material, { attributes, revision: whole, dynamic }: GeometryContent, revision: number, own?: OwnShape) {
  const content = own ? attributes : whole;
  const same = old.material === m && old.materialVersion === m.version && old.content === content && old.revision === revision && !dynamic;
  old.material = m;
  old.materialVersion = m.version;
  old.content = content;
  old.revision = revision;
  return same;
}
/** Of nothing yet. */
const newborn = (material: THREE.Material): Previous => ({ id: 0, moved: false, material, materialVersion: -1, content: -1, revision: -1 });

/** The copies of a batch in arrays, in place of a record for each. */
type Copies = Surface & {
  /** Where each was in the last frame, as three rows of four. */
  poses: Float32Array;
  ids: Float64Array;
};

export type MotionBatch = {
  /** Without entries while there are `flat` ones. */
  instances: Previous[];
  flat?: Copies;
  registered: number;
  frame: number;
  frames?: Float64Array;
  copies: number;
  span: number;
  /** The rows from `offset` on that nobody else gets. */
  room: number;
  offset: number;
  receiver: number;
  skipReflection: boolean;
  color: number;
  metalness: number;
  rewrite: boolean;
  appearance?: Appearance;
  recolored?: boolean;
  /** The frame in which the GPU has written the motion of its copies last. */
  followed?: number;
  /** Of a mesh that holds some copies of a crowd: the row that the others have together, and which copy is at each place. */
  others?: { batch: MotionBatch; copies: Uint32Array };
};

/** An instanced mesh of which only some copies have a row of their own: those of another mesh, which nobody draws. */
export interface CrowdRows {
  readonly source: THREE.InstancedMesh;
  /** Which of its copies is at each place of the other mesh. */
  readonly copies: Uint32Array;
  /** The place of each of its copies, or `numberOutside`. */
  readonly numbers: THREE.InstancedBufferAttribute;
}

const MAX_ROWS = 2048 * 2048;
// A power of two leaves the low bits for an individual copy's history ID.
// Fall back to dense rows if a packed address would exceed 22 bits.
const COPIES_PER_ROW = 64;
/** The number of a copy that has no place. Paired with webgpu/src/ray/crowds.rs. */
export const numberOutside = (copy: number) => MAX_ROWS + copy % COPIES_PER_ROW;

class HistoryInputs {
  private readonly values: unknown[] = [];
  private at = 0;
  private count = 0;
  protected changed = false;

  protected begin() {
    this.at = 0;
    this.changed = false;
  }

  protected remember(value: unknown) {
    const i = this.at++;
    if (this.values[i] !== value) {
      this.values[i] = value;
      this.changed = true;
    }
  }

  protected finish() {
    const changed = this.count > 0 && (this.changed || this.at !== this.count);
    if (this.count !== this.at) this.values.length = this.count = this.at;
    return changed;
  }
}

// The shader version alone misses live edits to color, maps and UV
// transforms. Inspect these once per material during view submission.
class MaterialAppearance extends HistoryInputs {
  readonly uvs: string[] = [];
  frame = -1;
  revision = 0;

  private texture(t: THREE.Texture | null | undefined) {
    this.remember(t);
    if (!t) return;
    this.remember(t.version);
    this.remember(t.source.version);
    this.remember(t.channel);
    const name = t.channel ? "uv" + t.channel : "uv";
    if (!this.uvs.includes(name)) this.uvs.push(name);
    this.remember(t.matrixAutoUpdate);
    if (t.matrixAutoUpdate) {
      this.remember(t.offset.x); this.remember(t.offset.y);
      this.remember(t.repeat.x); this.remember(t.repeat.y);
      this.remember(t.center.x); this.remember(t.center.y);
      this.remember(t.rotation);
    } else {
      for (const element of t.matrix.elements) this.remember(element);
    }
    // These can acquire new pixels on the GPU without a version change.
    if (t.isRenderTargetTexture || t instanceof THREE.VideoTexture || t instanceof THREE.StorageTexture) this.changed = true;
  }

  update(m: THREE.MeshStandardMaterial, frame: number) {
    this.begin();
    this.uvs.length = 0;
    this.remember(m.version);
    this.remember(m.color?.r); this.remember(m.color?.g); this.remember(m.color?.b);
    this.remember(m.emissive?.r); this.remember(m.emissive?.g); this.remember(m.emissive?.b);
    this.remember(m.emissiveIntensity); this.remember(m.roughness); this.remember(m.metalness);
    this.remember(m.opacity); this.remember(m.alphaTest); this.remember(m.alphaHash);
    this.remember(m.alphaToCoverage); this.remember(m.wireframe);
    this.remember((m as THREE.MeshPhysicalMaterial).clearcoat);
    this.remember((m as THREE.MeshPhysicalMaterial).clearcoatRoughness);
    this.remember(m.vertexColors);
    this.texture(m.map); this.texture(m.alphaMap); this.texture(m.emissiveMap);
    this.texture(m.roughnessMap); this.texture(m.metalnessMap);
    this.texture(m.normalMap); this.texture(m.bumpMap);
    this.texture(m.aoMap); this.texture(m.lightMap);
    if (m.normalMap) {
      this.remember(m.normalScale.x); this.remember(m.normalScale.y);
    }
    if (m.bumpMap) this.remember(m.bumpScale);
    if (m.aoMap) this.remember(m.aoMapIntensity);
    if (m.lightMap) this.remember(m.lightMapIntensity);
    if (this.finish()) this.revision++;
    this.frame = frame;
  }
}

// Distinct meshes sharing the same material still have independent UV,
// normal, color and pose histories, even when their TLAS slots are retained.
class Appearance extends HistoryInputs {
  private attribute(a?: THREE.BufferAttribute | THREE.InterleavedBufferAttribute) {
    this.remember(a);
    if (!a) return;
    const data = a instanceof THREE.InterleavedBufferAttribute ? a.data : a;
    this.remember(data.version);
    if (data.usage === THREE.DynamicDrawUsage) this.changed = true;
  }

  update(mesh: THREE.Mesh, m: THREE.MeshStandardMaterial, appearance: MaterialAppearance) {
    const g = mesh.geometry;
    this.begin();
    this.remember(appearance);
    this.remember(appearance.revision);
    if (m.vertexColors) {
      this.attribute(g.getAttribute("color"));
      const colors = g.morphAttributes.color;
      if (colors?.length) {
        this.remember(g.morphTargetsRelative);
        for (const color of colors) this.attribute(color);
        if (mesh.morphTargetInfluences) for (const w of mesh.morphTargetInfluences) this.remember(w);
      }
    }
    this.attribute(g.getAttribute("normal"));
    if (m.normalMap) this.attribute(g.getAttribute("tangent"));
    for (const name of appearance.uvs) this.attribute(g.getAttribute(name));
    return this.finish();
  }
}

/** The numbers from zero on, one for each copy, by how many there are at least. */
const numbers = new Map<number, THREE.InstancedBufferAttribute>();
function numbersFor(copies: number) {
  const size = THREE.MathUtils.ceilPowerOfTwo(Math.max(1, copies));
  let row = numbers.get(size);
  if (!row) numbers.set(size, row = new THREE.InstancedBufferAttribute(Uint32Array.from({ length: size }, (_, i) => i), 1));
  return row;
}
/** The number of a copy as one of its values. That of the vertex stage counts the copies of a draw, which can leave out some
 * (view/draws/copies.ts). */
class CopyNumber extends THREE.ReferenceAttributeNode {
  static get type() { return "CopyNumber"; }
  private readonly _table: MotionTable;
  constructor(table: MotionTable) {
    super("copyNumber", "uint");
    this._table = table;
  }
  override getValueFromReference(mesh: object) {
    return this._table.numbersOf(mesh as THREE.InstancedMesh) ?? numbersFor((mesh as THREE.InstancedMesh).instanceMatrix.count);
  }
}
const VERTEX_BUFFERS = 8;
/** Beside the matrices, the color and the attributes of the geometry there has to be a vertex buffer left. */
export function numbered(object: THREE.Object3D | null, previous: boolean) {
  const mesh = object as THREE.InstancedMesh | null;
  return !!mesh?.isInstancedMesh &&
    Object.keys(mesh.geometry.attributes).length + 2 + Number(!!mesh.instanceColor) + Number(previous) <= VERTEX_BUFFERS;
}

const byte = (x: number) => Math.round(Math.max(0, Math.min(1, x)) * 255);

function colorMorphs(mesh: THREE.InstancedMesh, material: THREE.Material) {
  return material.vertexColors && mesh.geometry.morphAttributes.color?.length ? mesh.morphTexture : null;
}

export class MotionTable {
  classifyReflections = false;
  readonly rows = new Rows(16);
  /** Those with some copies in another mesh, and the histories that these have there, for each material or for all. */
  private crowds = new WeakMap<THREE.Object3D, { frame: number; numbers: THREE.InstancedBufferAttribute; tracks: Map<THREE.Material | undefined, MotionBatch> }>();
  /** For every instance that a ray can hit, one more than its row while it moves, and zero while it stands still. */
  readonly movers = new Rows(1);
  /** The frame of every place in there that is not zero. */
  private readonly moverFrames = new Map<number, number>();
  private readonly mover = new Float32Array(1);
  readonly bounds = new MotionRegions();
  /** The batches with a motion that the GPU writes, as pairs of their numbers in `world` and their first rows. To the
   * script their copies stand still. */
  private readonly followed: number[] = [];
  private world?: NativeWorld;
  /** The rows with a motion that only the GPU knows. */
  private written: { batch: MotionBatch; first: number; end: number }[] = [];
  private uploaded = 0;
  /** The last frame in which it has written into `movers`, if they are not as the script knows them. */
  private moversWritten = 0;
  private objects = new WeakMap<THREE.Object3D, MotionBatch>();
  private groups = new WeakMap<THREE.Object3D, WeakMap<THREE.Material, MotionBatch>>();
  private readonly appearances = new WeakMap<THREE.Material, MaterialAppearance>();
  private readonly validateColor: boolean;
  private readonly packCopies: boolean;
  private readonly transform = new THREE.Matrix4();
  private readonly values = new Float32Array(16);
  private frame = 0;
  private next = 0;
  private count = 0;
  private readonly free = new Ranges(MAX_ROWS);
  /** Those that have rows. */
  private readonly holding: MotionBatch[] = [];
  /** There was no room in one piece. The next frame hands out all rows again. */
  private crowded = false;
  moving = 0;
  renewed = false;

  // Callers that address per-copy hit IDs require dense history by default.
  constructor(validateColor = false, packCopies = !validateColor) {
    this.validateColor = validateColor;
    this.packCopies = packCopies;
  }

  begin(discontinuous = false) {
    // Stable IDs cross the shader interface as float32. Always reserve room
    // for a full frame of fresh IDs before assigning any, including after a
    // long run of dynamic geometry where every pose uses a new identity.
    this.renewed = this.next > 2 ** 24 - MAX_ROWS;
    if (this.renewed) {
      this.objects = new WeakMap();
      this.groups = new WeakMap();
      this.crowds = new WeakMap();
      this.next = 0;
    }
    this.release(this.renewed || this.crowded);
    this.count = this.moving = this.followed.length = this.now.length = 0;
    this.bounds.begin();
    this.rows.begin();
    this.movers.begin();
    // Leave a gap so neither scalar nor packed copies can use a pose
    // from a failed submission or from a different view.
    this.frame += discontinuous ? 2 : 1;
  }

  register(mesh: THREE.Mesh, count: number, material?: THREE.Material, placed = false) {
    let groups = this.groups.get(mesh);
    if (material && !groups) this.groups.set(mesh, groups = new WeakMap());
    let batch = material ? groups!.get(material) : this.objects.get(mesh);
    if (!batch) {
      batch = this.blank();
      if (material) groups!.set(material, batch);
      else this.objects.set(mesh, batch);
    }
    this.enroll(batch, mesh, count, (material ?? mesh.material) as THREE.MeshStandardMaterial, placed);
    return batch;
  }

  private blank(): MotionBatch {
    return { offset: 0, instances: [], registered: this.frame, frame: 0, copies: 1, span: 1, room: 0, receiver: 0,
      skipReflection: false, color: 0, metalness: 0, rewrite: false };
  }

  /** The camera draws the rows of `batch`, which are those of a mesh with some copies of the crowd, with the whole crowd.
   * The other copies stand still in it, so that one row says where all of them were. `last` is where the crowd was itself. */
  crowd(batch: MotionBatch, { source, copies, numbers }: CrowdRows, last: THREE.Matrix4, content: GeometryContent, material?: THREE.Material) {
    let crowd = this.crowds.get(source);
    if (crowd?.numbers !== numbers) this.crowds.set(source, crowd = { frame: 0, numbers, tracks: new Map() });
    crowd!.frame = this.frame;
    crowd!.tracks.set(material, batch);
    const others = batch.others?.batch ?? this.blank();
    batch.others = { batch: others, copies };
    this.enroll(others, source, COPIES_PER_ROW, (material ?? source.material) as THREE.MeshStandardMaterial, true, true);
    this.add(source, others, 0, source.matrixWorld, last, content, material);
  }

  /** The place of each copy, if not all of them have a row. */
  numbersOf(mesh: THREE.InstancedMesh) {
    const crowd = this.crowds.get(mesh);
    return crowd?.frame === this.frame ? crowd.numbers : undefined;
  }

  /** `alike`: nothing of these copies differs but their numbers. */
  private enroll(batch: MotionBatch, mesh: THREE.Mesh, count: number, m: THREE.MeshStandardMaterial, placed: boolean, alike = false) {
    const receiver = packReceiver(m, mesh);
    const skipReflection = this.classifyReflections && zeroReflection(m, mesh);
    const rgb = m.color ? byte(m.color.r) + byte(m.color.g)*256 + byte(m.color.b)*65536 : 0xffffff;
    // A node can read a new uniform without changing material.version.
    // Physical layers can also depend on the view (film, weave, glass).
    // A negative tag keeps motion reprojection but rejects camera color.
    const color = this.validateColor && (m instanceof THREE.NodeMaterial || m instanceof THREE.MeshPhysicalMaterial ||
      m instanceof THREE.MeshNormalMaterial || m instanceof THREE.ShadowMaterial || m instanceof THREE.NodeMaterialInstance ||
      m instanceof THREE.MeshPhongMaterial || m instanceof THREE.MeshToonMaterial || m instanceof THREE.MeshMatcapMaterial)
      ? -1-rgb : rgb;
    const metalness = m.metalness ?? 0;
    if (this.validateColor) {
      // Color edits do not require material.needsUpdate in Three. Reject
      // stale radiance without rebuilding the instance transform or BLAS.
      let inputs = this.appearances.get(m);
      if (!inputs) this.appearances.set(m, inputs = new MaterialAppearance());
      if (inputs.frame !== this.frame) inputs.update(m, this.frame);
      batch.recolored = (batch.appearance ??= new Appearance()).update(mesh, m, inputs);
    }
    // Placed copies get local motion from the vertex pass. Adaptive sampling
    // validates the shared material once, then uses a range of distinct IDs.
    // Hit reuse needs individual CPU IDs, and a tint or a color morph can
    // invalidate one copy without invalidating its neighbours.
    const shared = alike || placed && count > 1 && (!this.validateColor || (this.packCopies &&
      !(mesh instanceof THREE.InstancedMesh && (mesh.instanceColor || colorMorphs(mesh, m)))));
    const copies = shared ? count : 1;
    let span = this.packCopies && copies >= COPIES_PER_ROW ? COPIES_PER_ROW : 1;
    // Who has grown once does so again.
    const grows = batch.room > 0;
    let elsewhere = this.hold(batch, Math.ceil(count / span), grows);
    if (span > 1 && batch.offset * span + count > MAX_ROWS) {
      span = 1;
      elsewhere = this.hold(batch, count, grows) || elsewhere;
    }
    batch.rewrite = elsewhere || batch.span !== span || batch.receiver !== receiver ||
      batch.skipReflection !== skipReflection || batch.color !== color || batch.metalness !== metalness;
    batch.registered = this.frame;
    batch.span = span;
    batch.receiver = receiver;
    batch.skipReflection = skipReflection;
    batch.color = color;
    batch.metalness = metalness;
    this.count += count;
    if (batch.copies !== copies) batch.instances.length = 0;
    batch.copies = copies;
    const length = count / copies;
    batch.instances.length = length;
    // Keep timestamps contiguous for retained runs, without allocating a
    // separate array for a single mesh. Negative stamps mark moving rows.
    if (length > 1 && (!batch.frames || batch.frames.length < length)) {
      const frames = new Float64Array(Math.max(length, (batch.frames?.length ?? 0) * 2));
      if (batch.frames) frames.set(batch.frames);
      else frames[0] = batch.frame;
      batch.frames = frames;
    }
  }

  /** The number by which a history knows its copy again. Copies of a crowd have the same one in it and among the others, where
   * every 64th has the same. So a copy that changes sides goes on with its history. Reflections look for one copy by it. */
  private identity({ others, copies }: MotionBatch, instance: number) {
    if (others && !this.validateColor) return others.batch.instances[0].id + others.copies[instance] % COPIES_PER_ROW;
    const id = this.next + 1;
    this.next += copies;
    return id;
  }

  /** Takes the rows of the batches that were not there in the last frame, or of all. */
  private release(all: boolean) {
    const { holding } = this;
    let kept = 0;
    for (const batch of holding) {
      if (!all && batch.registered === this.frame) holding[kept++] = batch;
      else {
        this.free.give(batch.offset, batch.room);
        batch.room = 0;
      }
    }
    holding.length = kept;
    this.crowded = false;
  }

  /** Gives a batch `count` rows one after the other. It keeps those that it has as long as they are enough, whatever comes,
   * goes or grows before it: another place means that all of its rows are written. `grows`: there may soon be more. Returns
   * whether they are others. */
  private hold(batch: MotionBatch, count: number, grows: boolean) {
    if (batch.room >= count) return false;
    const room = grows ? THREE.MathUtils.ceilPowerOfTwo(count) : count;
    if (batch.room) this.free.give(batch.offset, batch.room);
    else this.holding.push(batch);
    batch.offset = this.free.take(batch.room = room);
    if (batch.offset < 0) {
      batch.offset = batch.room = 0;
      this.holding.splice(this.holding.lastIndexOf(batch), 1);
      this.crowded = true;
    }
    return true;
  }

  /** The camera draws the rows of `batch` with this object. */
  drawnBy(object: THREE.Object3D, batch: MotionBatch) { this.objects.set(object, batch); }

  retain(batch: MotionBatch, instance: number) {
    const { flat } = batch;
    if (flat) {
      const frames = batch.frames!, moved = frames[instance] < 0;
      frames[instance] = this.frame;
      if (batch.recolored) flat.ids[instance] = ++this.next;
      if (moved || batch.rewrite || batch.recolored) this.write3x4(batch, instance, flat.ids[instance], undefined, 0);
      else this.rows.retain(batch.offset + instance);
      return;
    }
    const old = batch.instances[instance];
    if (batch.frames) batch.frames[instance] = this.frame;
    else batch.frame = this.frame;
    // A stopped instance must cease reprojecting to its last moving pose.
    if (batch.recolored) old.id = ++this.next;
    if (old.moved || batch.rewrite || batch.recolored) {
      old.moved = false;
      this.transform.identity();
      this.write(batch, instance, old.id);
    } else this.rows.retain(batch.offset + instance);
  }

  // A retained run has one history entry per copy. A stopped copy still
  // needs one identity transform, even when both neighbours are static.
  retainRange(batch: MotionBatch, start: number, end: number) {
    const frames = batch.frames;
    if (!frames || batch.rewrite || batch.recolored) {
      for (let i = start; i < end; i++) this.retain(batch, i);
      return;
    }
    for (let i = start; i < end; i++) {
      if (frames[i] < 0) this.retain(batch, i);
      else frames[i] = this.frame;
    }
    this.rows.retain(batch.offset + end - 1);
  }

  /** Copies that no ray meets and that their own matrices place in the scene: a crowd, the traffic. Goes through all of
   * them at once, in arrays. `slots` are those of an `InstanceTracker`'s batch. False: the batch has to be added copy by copy. */
  addCopies(mesh: THREE.InstancedMesh, batch: MotionBatch, slots: Int32Array, count: number, content = contentOf(mesh.geometry).look()) {
    const { frames } = batch, local = mesh.instanceMatrix.array;
    if (!frames || this.validateColor || batch.copies !== 1 || !(local instanceof Float32Array) ||
        mesh.matrixWorld.elements.some((v, i) => v !== (i % 5 ? 0 : 1))) return false;
    const m = mesh.material as THREE.Material;
    let { flat } = batch;
    if (!flat || flat.ids.length < count) {
      const size = Math.max(count, (flat?.ids.length ?? 0) * 2), poses = new Float32Array(size * 12), ids = new Float64Array(size);
      if (flat) {
        poses.set(flat.poses);
        ids.set(flat.ids);
      } else {
        const { length } = batch.instances;
        batch.instances.length = 0;
        batch.instances.length = length;
      }
      flat = batch.flat = { material: m, materialVersion: -1, content: -1, revision: -1, ...flat, poses, ids };
    }
    const same = goesOn(flat, m, content, 0);
    const { poses, ids } = flat, { frame, pose: now, step } = this;
    for (let i = 0; i < count; i++) {
      if (slots[i] >= 0) {
        if (frames[i] < 0 || batch.rewrite) this.retain(batch, i);
        else { frames[i] = frame; this.rows.retain(batch.offset + i); }
        continue;
      }
      if (slots[i] === -1) continue;
      const o = i * 16, q = i * 12;
      const a = local[o], b = local[o + 4], c = local[o + 8], d = local[o + 1], e = local[o + 5], f = local[o + 9],
        h = local[o + 2], j = local[o + 6], k = local[o + 10], x = local[o + 12], y = local[o + 13], z = local[o + 14];
      const A = e * k - f * j, B = f * h - d * k, C = d * j - e * h, det = a * A + b * B + c * C;
      if (!Number.isFinite(det) || det === 0) { slots[i] = -1; continue; }
      const previous = Math.abs(frames[i]), valid = same && ids[i] > 0 && previous === frame - 1;
      now[0] = a; now[1] = b; now[2] = c; now[3] = x; now[4] = d; now[5] = e; now[6] = f; now[7] = y; now[8] = h; now[9] = j; now[10] = k; now[11] = z;
      let moved = false;
      if (valid) for (let n = 0; n < 12; n++) if (poses[q + n] !== now[n]) { moved = true; break; }
      if (!valid && previous !== frame) ids[i] = this.identity(batch, i);
      if (moved) {
        // From where it is now to where it was: the pose before times the inverse of this one.
        const s = 1 / det, A1 = (c * j - b * k) * s, B1 = (a * k - c * h) * s, C1 = (b * h - a * j) * s, A2 = (b * f - c * e) * s, B2 = (c * d - a * f) * s, C2 = (a * e - b * d) * s;
        const A0 = A * s, B0 = B * s, C0 = C * s, X = -(A0 * x + A1 * y + A2 * z), Y = -(B0 * x + B1 * y + B2 * z), Z = -(C0 * x + C1 * y + C2 * z);
        for (let r = 0; r < 12; r += 4) {
          const u = poses[q + r], v = poses[q + r + 1], w = poses[q + r + 2];
          step[r] = u * A0 + v * B0 + w * C0;
          step[r + 1] = u * A1 + v * B1 + w * C1;
          step[r + 2] = u * A2 + v * B2 + w * C2;
          step[r + 3] = u * X + v * Y + w * Z + poses[q + r + 3];
        }
        this.moving++;
        if (!this.bounds.incomplete) this.bounds.moved3x4(content.geometry, poses, q, now, 0);
      }
      this.write3x4(batch, i, ids[i], moved ? step : undefined, 0);
      frames[i] = moved ? -frame : frame;
      for (let n = 0; n < 12; n++) poses[q + n] = now[n];
      slots[i] = 0;
    }
    return true;
  }
  private readonly pose = new Float32Array(12);
  private readonly step = new Float32Array(12);
  /** Its copies are records again. None of them knows where it was. */
  private unpack(batch: MotionBatch) { batch.flat = undefined; }

  /** The GPU writes how far those of `count` copies came that have moved or come to rest. `moved` says how many move, and
   * `highest` the last slot of them. The host knows them as `id`. */
  follow(batch: MotionBatch, count: number, world: NativeWorld, id: number, moved: number, highest: number) {
    this.world = world;
    this.followed.push(id, batch.offset);
    this.movers.reserve(highest + 1);
    batch.followed = this.frame;
    if (!moved) return;
    this.moving += moved;
    this.now.push({ batch, first: batch.offset, end: batch.offset + count });
  }
  private now: typeof this.written = [];

  /** The rows of this frame, and `hits` for what rays meet. The GPU adds the motion that it knows. */
  upload(device: GPUDevice, hits = false) {
    const { rows, movers, followed, frame, written } = this, missed = this.uploaded !== frame - 1;
    // Nobody writes over these any more.
    const left = written.filter(({ batch }) => missed || batch.followed !== frame);
    for (const { first, end } of left) rows.renew(first, end);
    this.written = this.now;
    this.now = written;
    this.now.length = 0;
    this.uploaded = frame;
    let bytes = rows.upload(device);
    if (hits) {
      if (this.moversWritten && (left.length || this.moversWritten !== frame - 1)) movers.renew(0, movers.capacity);
      bytes += movers.upload(device);
      this.moversWritten = this.written.length ? frame : 0;
    }
    if (followed.length) this.world!.writeMotion(rows.buffer!, hits ? movers.buffer : undefined, new Uint32Array(followed), followed.length);
    return bytes;
  }

  /** `last` is where its mesh was in the last frame. Without it the copy has a place of its own, which stays here until the
   * next one. `revision` counts the changes of vertices that a program computes. */
  add(mesh: THREE.Mesh, batch: MotionBatch, instance: number, world: THREE.Matrix4, last?: THREE.Matrix4,
      content = contentOf(mesh.geometry).look(), material?: THREE.Material, revision = 0, own?: OwnShape) {
    const m = (material ?? mesh.material) as THREE.MeshStandardMaterial;
    if (batch.flat) this.unpack(batch);
    const known = batch.instances[instance], old = known ?? (batch.instances[instance] = newborn(m));
    const previous = known ? Math.abs(batch.frames ? batch.frames[instance] : batch.frame) : -1;
    const from = last ?? old.matrix ?? world;
    let valid = goesOn(old, m, content, own?.revision ?? revision, own) && !old.nativeWorld && !batch.recolored && previous === this.frame - 1;
    old.nativeWorld = undefined;
    if (this.validateColor && mesh instanceof THREE.InstancedMesh) {
      // A morph texture can update many rows in one upload. Invalidate
      // only the instances whose color weights actually changed.
      const texture = colorMorphs(mesh, m);
      if (texture) {
        const {width,data} = texture.image;
        const count = width-1;
        if (old.colorWeights?.length !== count) {
          old.colorWeights = new Float32Array(count);
          valid = false;
        }
        for (let i=0;i<count;i++) {
          const weight = data![instance*width+1+i];
          if (old.colorWeights[i] !== weight) valid=false;
          old.colorWeights[i]=weight;
        }
      } else if (old.colorWeights) {
        old.colorWeights = undefined;
        valid = false;
      }
      const tint = mesh.instanceColor;
      if (tint) {
        const r = tint.getX(instance), g = tint.getY(instance), b = tint.getZ(instance);
        valid = valid && old.tint?.r === r && old.tint.g === g && old.tint.b === b;
        (old.tint ??= new THREE.Color()).setRGB(r,g,b);
      } else if (old.tint) {
        old.tint = undefined;
        valid = false;
      }
    }
    const stopped = old.moved;
    old.moved = valid && from !== world && !from.equals(world);
    if (old.moved) {
      this.moving += batch.copies;
      if (batch.copies === 1) this.bounds.moved(own ?? content.geometry, from, world);
      else this.bounds.incomplete = true;
      this.transform.copy(world).invert().premultiply(from);
    } else this.transform.identity();
    // Invalidate the identity across a missing frame or vertex edit. A
    // reused TLAS slot must never inherit another object's history.
    if (!valid && previous !== this.frame) old.id = this.identity(batch, instance);
    if (batch.copies === 1) this.write(batch, instance, old.id);
    else if (valid && !old.moved && !stopped && !batch.rewrite) {
      this.rows.retain(batch.offset + Math.ceil(batch.copies / batch.span) - 1);
    } else {
      for (let i = 0; i < batch.copies; i += batch.span) this.write(batch, i / batch.span, old.id + i);
    }
    const stamp = old.moved ? -this.frame : this.frame;
    if (batch.frames) batch.frames[instance] = stamp;
    else batch.frame = stamp;
    if (last) old.matrix = undefined;
    else (old.matrix ??= new THREE.Matrix4()).copy(world);
  }

  /** Fast path consuming precomputed row-major 3×4 world & motion transforms
   *  streamed from native `RetainedWorld.syncInstanced` (no JS matrix invert/mul). */
  addPrecomputed(
    mesh: THREE.Mesh,
    batch: MotionBatch,
    instance: number,
    nativeWorld: NativeWorld,
    world3x4: Float32Array,
    worldOff: number,
    motion3x4: Float32Array,
    motionOff: number,
    movedHint: boolean,
    colorChanged: boolean,
    content: GeometryContent,
    material?: THREE.Material,
    own?: OwnShape
  ) {
    const m = (material ?? mesh.material) as THREE.MeshStandardMaterial;
    if (batch.flat) this.unpack(batch);
    const known = batch.instances[instance], old = known ?? (batch.instances[instance] = newborn(m));
    const previous = known ? Math.abs(batch.frames ? batch.frames[instance] : batch.frame) : -1;
    const valid = goesOn(old, m, content, own?.revision ?? 0, own) && old.nativeWorld === nativeWorld && !batch.recolored &&
      !(this.validateColor && colorChanged) && previous === this.frame - 1;
    old.nativeWorld = nativeWorld;
    const stopped = old.moved;
    old.moved = valid && movedHint;
    if (old.moved) {
      this.moving += batch.copies;
      if (batch.copies !== 1) this.bounds.incomplete = true;
      else if (!this.bounds.incomplete) {
        const from = this.pose;
        for (let r = 0; r < 12; r += 4) {
          const a = motion3x4[motionOff + r], b = motion3x4[motionOff + r + 1], c = motion3x4[motionOff + r + 2];
          for (let k = 0; k < 4; k++) from[r + k] = a * world3x4[worldOff + k] + b * world3x4[worldOff + 4 + k] + c * world3x4[worldOff + 8 + k];
          from[r + 3] += motion3x4[motionOff + r + 3];
        }
        this.bounds.moved3x4(own ?? content.geometry, from, 0, world3x4, worldOff);
      }
    }
    if (!valid && previous !== this.frame) old.id = this.identity(batch, instance);
    if (batch.copies === 1) {
      this.write3x4(batch, instance, old.id, old.moved ? motion3x4 : undefined, motionOff);
    } else if (valid && !old.moved && !stopped && !batch.rewrite) {
      this.rows.retain(batch.offset + Math.ceil(batch.copies / batch.span) - 1);
    } else {
      const src = old.moved ? motion3x4 : undefined;
      for (let i = 0; i < batch.copies; i += batch.span) this.write3x4(batch, i / batch.span, old.id + i, src, motionOff);
    }
    const stamp = old.moved ? -this.frame : this.frame;
    if (batch.frames) batch.frames[instance] = stamp;
    else batch.frame = stamp;
  }

  private write3x4(batch: MotionBatch, instance: number, id: number, motion3x4: Float32Array | undefined, off: number) {
    const a = this.values;
    if (motion3x4) {
      for (let k = 0; k < 12; k++) a[k] = motion3x4[off + k];
    } else {
      a[0] = 1; a[1] = 0; a[2] = 0; a[3] = 0;
      a[4] = 0; a[5] = 1; a[6] = 0; a[7] = 0;
      a[8] = 0; a[9] = 0; a[10] = 1; a[11] = 0;
    }
    a[12] = batch.skipReflection ? -id : id;
    a[13] = batch.receiver;
    a[14] = batch.color;
    a[15] = batch.metalness;
    this.rows.set(batch.offset + instance, a);
  }

  private write(batch: MotionBatch, instance: number, id: number) {
    const e = this.transform.elements, a = this.values;
    for (let i = 0; i < 3; i++) {
      a[4*i] = e[i]; a[4*i+1] = e[i+4]; a[4*i+2] = e[i+8]; a[4*i+3] = e[i+12];
    }
    // IDs are positive exact f32 integers. Use the spare sign bit on the
    // wire only. Keep material channels unchanged for native reconstruction.
    a[12] = batch.skipReflection ? -id : id;
    a[13] = batch.receiver;
    a[14] = batch.color;
    a[15] = batch.metalness;
    this.rows.set(batch.offset + instance, a);
  }

  /** Rays hit this instance at `slot`, or not at all without one. */
  place(batch: MotionBatch, instance: number, slot: number) {
    if (slot < 0 || !batch.instances[instance].moved) return;
    this.moverFrames.set(slot, this.frame);
    this.mover[0] = batch.offset + instance + 1;
    this.movers.set(slot, this.mover);
  }

  /** Rays no longer meet anything at `slot`. */
  leave(slot: number) { this.movers.renew(slot, slot + 1); }

  /** All instances have their places. */
  end() {
    this.mover[0] = 0;
    for (const [slot, frame] of this.moverFrames) if (frame !== this.frame) {
      this.movers.set(slot, this.mover);
      this.moverFrames.delete(slot);
    }
  }

  private drawn(object: THREE.Object3D, material?: THREE.Material) {
    const crowd = this.crowds.get(object);
    const batch = crowd?.frame === this.frame ? crowd.tracks.get(material)
      : material ? this.groups.get(object)?.get(material) : this.objects.get(object);
    // An old batch retains the previous poses even when this view skipped
    // its material. Its former row may already belong to another draw.
    if (batch?.registered === this.frame) return batch;
  }

  /** The number of its first copy. */
  private addressOf({ span, offset }: MotionBatch) { return span > 1 ? MAX_ROWS + offset * span : offset; }

  offset(object: THREE.Object3D, material?: THREE.Material) {
    const batch = this.drawn(object, material);
    return batch && this.addressOf(batch);
  }

  prepassOffset(object: THREE.Object3D, material?: THREE.Material) {
    return this.offset(object, material) ?? 0;
  }

  /** The same for a copy whose number is `numberOutside`. */
  prepassOffsetOutside(object: THREE.Object3D, material?: THREE.Material) {
    const others = this.drawn(object, material)?.others?.batch;
    return others ? this.addressOf(others) - MAX_ROWS : 0;
  }

  pack(n: THREE.Node<"vec3">, material?: THREE.Material, row?: THREE.Node<"float">) {
    const first = uniform(0).onObjectUpdate(({ object }) => this.prepassOffset(object!, material));
    const outside = uniform(0).onObjectUpdate(({ object }) => this.prepassOffsetOutside(object!, material));
    const index = row ?? Fn((_: [], builder: THREE.NodeBuilder) => {
      const { object } = builder;
      if (numbered(object, (builder as unknown as { needsPreviousData(): boolean }).needsPreviousData())) {
        const copy = (new CopyNumber(this) as unknown as THREE.Node<"uint">).toFloat();
        return copy.add(select(copy.lessThan(MAX_ROWS), first, outside));
      }
      // The draws of a BatchedMesh are in another order for every camera.
      return first.add(((object as THREE.BatchedMesh).isBatchedMesh ? batchIndirectIndex : instanceIndex).toFloat());
    })();
    const oct = packNormal(n);
    // Binary16 represents every integer from -2048 through 2048 exactly.
    const high = index.div(2048).floor();
    return vec4(oct, index.mod(2048), high.greaterThanEqual(2048).select(high.sub(4096), high));
  }

  get fits() { return this.count <= MAX_ROWS && !this.crowded; }
  dispose() {
    this.rows.buffer?.destroy();
    this.movers.buffer?.destroy();
  }
}

export const decodeMotion = /* wgsl */ `
struct PackedMovement { x: vec4f, y: vec4f, z: vec4f, info: vec4f }
@group(0) var<storage,read> movement: array<PackedMovement>;
struct Movement { x: vec4f, y: vec4f, z: vec4f, info: vec4f, skipReflection: bool, lightUse: u32, lightKnown: bool }
${unpackReceiver}

// Neighbour checks need a distinct address even for copies sharing a row.
fn rowId(val: vec4f) -> u32 {
  return u32(val.z) + u32(select(val.w, val.w + 4096.0, val.w < 0.0)) * 2048u;
}
fn movementAt(val: vec4f) -> Movement {
  let id = rowId(val);
  let packed = id >= ${MAX_ROWS}u;
  let slot = select(id, (id % ${MAX_ROWS}u) / ${COPIES_PER_ROW}u, packed);
  let row = movement[slot];
  let copy = select(0u, id % ${COPIES_PER_ROW}u, packed);
  let info = vec4f(abs(row.info.x) + f32(copy), lobeWidth(row.info.y), row.info.zw);
  return Movement(row.x, row.y, row.z, info, row.info.x < 0.0, lightUse(row.info.y), lightKnown(row.info.y));
}
fn receiver(p: vec2i) -> vec4f {
  let val = textureLoad(normals,p,0);
  return vec4f(decodeOct(val.xy), movementAt(val).info.y);
}
fn receiverUse(p: vec2i) -> u32 { return movementAt(textureLoad(normals,p,0)).lightUse; }
fn receiverKnown(p: vec2i) -> bool { return movementAt(textureLoad(normals,p,0)).lightKnown; }
`;
