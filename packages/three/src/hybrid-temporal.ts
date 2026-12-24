import { bounceHistoryWGSL } from "./hybrid-occlusion.ts";
import { reflectionSpatial, reflectionStateBinding, reflectionTemporal } from "./hybrid-reflection-filter.ts";
import { readReflectionDebug, type ReflectionDebugGrid, type ReflectionDebugView } from "./hybrid-reflection-debug.ts";
import { resizeHistory } from "./hybrid-regrid.ts";
// Reprojection data for a view. The prepass writes octahedral world normals
// and two exact base-2048 digits to one RGBA16F attachment. The sign of
// the high digit distinguishes packed copies from individual rows.
import * as THREE from "three/webgpu";
import { instanceIndex, uniform, vec4 } from "three/tsl";
import { classifyHistory, historyCoordinates, reflectionHistory } from "./hybrid-history.ts";
import { skyMotionControl } from "./hybrid-environment.ts";
import { SkyHistory, skyMotionWGSL } from "./hybrid-sky-motion.ts";
import { historyControl, LightRegions, MotionRegions, regionFloats, regionStart, regionWGSL } from "./hybrid-relight.ts";
import { LightHistory } from "./hybrid-light-history.ts";
import { packNormal, packReceiver, unpackReceiver, zeroReflection } from "./hybrid-receiver.ts";
import { Rows } from "./hybrid-surface.ts";
import type { NativeWorld } from "./three-compat.ts";

type Previous = {
  matrix?: THREE.Matrix4;
  moved: boolean;
  nativeWorld?: NativeWorld;
  id: number;
  tint?: THREE.Color;
  colorWeights?: Float32Array;
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  materialVersion: number;
  positions: THREE.BufferAttribute;
  indices: THREE.BufferAttribute | null;
  position: number;
  index: number;
};

type MotionBatch = {
  instances: Previous[];
  prevWorlds?: Float32Array;
  registered: number;
  frame: number;
  frames?: Float64Array;
  copies: number;
  span: number;
  offset: number;
  receiver: number;
  skipReflection: boolean;
  color: number;
  metalness: number;
  rewrite: boolean;
  appearance?: Appearance;
  recolored?: boolean;
};

const MAX_ROWS = 2048 * 2048;
// A power of two leaves the low bits for an individual copy's history ID.
// Fall back to dense rows if a packed address would exceed 22 bits.
const COPIES_PER_ROW = 64;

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

function colorMorphs(mesh: THREE.InstancedMesh, material: THREE.Material) {
  return material.vertexColors && mesh.geometry.morphAttributes.color?.length ? mesh.morphTexture : null;
}

export class MotionTable {
  classifyReflections = false;
  // A replayed bundle can bypass the per-draw visibility callback.
  hasBundle = false;
  readonly rows = new Rows(16);
  readonly bounds = new MotionRegions();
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
  private records = 0;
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
      this.next = 0;
    }
    this.count = this.records = this.moving = 0;
    this.hasBundle = false;
    this.bounds.begin();
    this.rows.begin();
    // Leave a gap so neither scalar nor packed copies can use a pose
    // from a failed submission or from a different view.
    this.frame += discontinuous ? 2 : 1;
  }

  register(mesh: THREE.Mesh, count: number, material?: THREE.Material, placed = false) {
    let groups = this.groups.get(mesh);
    if (material && !groups) this.groups.set(mesh, groups = new WeakMap());
    let batch = material ? groups!.get(material) : this.objects.get(mesh);
    if (!batch) {
      batch = { offset: 0, instances: [], registered: this.frame, frame: 0, copies: 1, span: 1, receiver: 0,
        skipReflection: false, color: 0, metalness: 0, rewrite: false };
      if (material) groups!.set(material, batch);
      else this.objects.set(mesh, batch);
    }
    const m = (material ?? mesh.material) as THREE.MeshStandardMaterial;
    const receiver = packReceiver(m, mesh);
    const skipReflection = this.classifyReflections && zeroReflection(m, mesh);
    const byte = (x: number) => Math.round(Math.max(0, Math.min(1, x)) * 255);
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
    const shared = placed && count > 1 && (!this.validateColor || (this.packCopies &&
      !(mesh instanceof THREE.InstancedMesh && (mesh.instanceColor || colorMorphs(mesh, m)))));
    const copies = shared ? count : 1;
    const span = this.packCopies && copies >= COPIES_PER_ROW && this.records * COPIES_PER_ROW + count <= MAX_ROWS
      ? COPIES_PER_ROW : 1;
    // Addresses can change on reordering even when TLAS slots stay put.
    batch.rewrite = batch.offset !== this.records || batch.span !== span || batch.receiver !== receiver ||
      batch.skipReflection !== skipReflection || batch.color !== color || batch.metalness !== metalness;
    batch.registered = this.frame;
    batch.offset = this.records;
    batch.span = span;
    batch.receiver = receiver;
    batch.skipReflection = skipReflection;
    batch.color = color;
    batch.metalness = metalness;
    this.count += count;
    this.records += Math.ceil(count / span);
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
    return batch;
  }

  retain(batch: MotionBatch, instance: number) {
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

  add(mesh: THREE.Mesh, batch: MotionBatch, instance: number, world: THREE.Matrix4, g = mesh.geometry, material?: THREE.Material, positionVersion?: number) {
    const m = (material ?? mesh.material) as THREE.MeshStandardMaterial;
    const p = g.getAttribute("position") as THREE.BufferAttribute;
    const idx = g.index?.version ?? 0;
    const revision = positionVersion ?? p.version;
    let old = batch.instances[instance];
    const previous = old ? Math.abs(batch.frames ? batch.frames[instance] : batch.frame) : -1;
    let valid = old && !old.nativeWorld && !batch.recolored && previous === this.frame - 1 && old.geometry === g && old.material === m &&
      old.materialVersion === m.version && old.positions === p && old.indices === g.index &&
      old.position === revision && old.index === idx && p.usage !== THREE.DynamicDrawUsage &&
      g.index?.usage !== THREE.DynamicDrawUsage;
    if (!old) {
      old = batch.instances[instance] = { id: 0, matrix: new THREE.Matrix4(), moved: false,
        material: m, materialVersion: m.version, geometry: g, positions: p, indices: g.index,
        position: revision, index: idx };
    } else if (old.nativeWorld) {
      old.nativeWorld = undefined;
    }
    const matrix = old.matrix ??= new THREE.Matrix4();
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
    old.moved = !!valid && !matrix.equals(world);
    if (old.moved) {
      this.moving += batch.copies;
      if (batch.copies === 1) this.bounds.moved(g, matrix, world);
      else this.bounds.incomplete = true;
      this.transform.copy(world).invert().premultiply(matrix);
    } else this.transform.identity();
    // Invalidate the identity across a missing frame or vertex edit. A
    // reused TLAS slot must never inherit another object's history.
    if (!valid && previous !== this.frame) {
      old.id = this.next + 1;
      this.next += batch.copies;
    }
    if (batch.copies === 1) this.write(batch, instance, old.id);
    else if (valid && !old.moved && !stopped && !batch.rewrite) {
      this.rows.retain(batch.offset + Math.ceil(batch.copies / batch.span) - 1);
    } else {
      for (let i = 0; i < batch.copies; i += batch.span) this.write(batch, i / batch.span, old.id + i);
    }
    const stamp = old.moved ? -this.frame : this.frame;
    if (batch.frames) batch.frames[instance] = stamp;
    else batch.frame = stamp;
    old.material = m;
    old.materialVersion = m.version;
    old.geometry = g;
    old.positions = p;
    old.indices = g.index;
    old.position = revision;
    old.index = idx;
    matrix.copy(world);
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
    g = mesh.geometry,
    material?: THREE.Material,
    positionVersion?: number
  ) {
    const m = (material ?? mesh.material) as THREE.MeshStandardMaterial;
    const p = g.getAttribute("position") as THREE.BufferAttribute;
    const idx = g.index?.version ?? 0;
    const revision = positionVersion ?? p.version;
    let old = batch.instances[instance];
    const previous = old ? Math.abs(batch.frames ? batch.frames[instance] : batch.frame) : -1;
    let prevWorlds = batch.prevWorlds;
    const need = batch.instances.length * 12;
    if (!prevWorlds || prevWorlds.length < need) {
      const next = new Float32Array(Math.max(need, (prevWorlds?.length ?? 0) * 2));
      if (prevWorlds) next.set(prevWorlds);
      prevWorlds = batch.prevWorlds = next;
    }
    const valid = old?.nativeWorld === nativeWorld && !batch.recolored && !(this.validateColor && colorChanged) &&
      previous === this.frame - 1 && old.geometry === g && old.material === m &&
      old.materialVersion === m.version && old.positions === p && old.indices === g.index &&
      old.position === revision && old.index === idx && p.usage !== THREE.DynamicDrawUsage &&
      g.index?.usage !== THREE.DynamicDrawUsage;
    if (!old) {
      old = batch.instances[instance] = {
        id: 0, moved: false, nativeWorld,
        material: m, materialVersion: m.version, geometry: g, positions: p, indices: g.index,
        position: revision, index: idx,
      };
    } else {
      old.nativeWorld = nativeWorld;
    }
    const prevOff = instance * 12;
    const stopped = old.moved;
    old.moved = valid && movedHint;
    if (old.moved) {
      this.moving += batch.copies;
      if (batch.copies === 1) this.bounds.moved3x4(g, prevWorlds, prevOff, world3x4, worldOff);
      else this.bounds.incomplete = true;
    }
    if (!valid && previous !== this.frame) {
      old.id = this.next + 1;
      this.next += batch.copies;
    }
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
    old.material = m;
    old.materialVersion = m.version;
    old.geometry = g;
    old.positions = p;
    old.indices = g.index;
    old.position = revision;
    old.index = idx;
    for (let k = 0; k < 12; k++) prevWorlds[prevOff + k] = world3x4[worldOff + k];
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

  offset(object: THREE.Object3D, material?: THREE.Material) {
    const batch = material ? this.groups.get(object)?.get(material) : this.objects.get(object);
    // An old batch retains the previous poses even when this view skipped
    // its material. Its former row may already belong to another draw.
    if (batch?.registered !== this.frame) return;
    return batch.span > 1 ? MAX_ROWS + batch.offset * batch.span : batch.offset;
  }

  prepassOffset(object: THREE.Object3D, material?: THREE.Material) {
    return this.offset(object, material) ?? 0;
  }

  pack(n: THREE.Node<"vec3">, material?: THREE.Material, row?: THREE.Node<"float">) {
    const index = row ?? uniform(0).onObjectUpdate(({ object }) =>
      this.prepassOffset(object!, material)).add(instanceIndex.toFloat());
    const oct = packNormal(n);
    // Binary16 represents every integer from -2048 through 2048 exactly.
    const high = index.div(2048).floor();
    return vec4(oct, index.mod(2048), high.greaterThanEqual(2048).select(high.sub(4096), high));
  }

  get fits() { return this.count <= MAX_ROWS; }
  dispose() { this.rows.buffer?.destroy(); }
}

export const decodeMotion = /* wgsl */ `
struct PackedMovement { x: vec4f, y: vec4f, z: vec4f, info: vec4f }
@group(0) @binding(28) var<storage,read> movement: array<PackedMovement>;
struct Movement { x: vec4f, y: vec4f, z: vec4f, info: vec4f, skipReflection: bool, lightUse: u32 }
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
  return Movement(row.x, row.y, row.z, info, row.info.x < 0.0, lightUse(row.info.y));
}
fn receiver(p: vec2i) -> vec4f {
  let val = textureLoad(normals,p,0);
  return vec4f(decodeOct(val.xy), movementAt(val).info.y);
}
fn receiverUse(p: vec2i) -> u32 { return movementAt(textureLoad(normals,p,0)).lightUse; }
`;

// Read history only from the surface visible at the reprojected point.
// The integer guide preserves the previous device depth and identity exactly.
// motion.xy is current-to-previous displacement in render pixels (no jitter).
export const motionBinding = 72;
type TemporalOptions = {
  bounce: boolean;
  adaptive: boolean;
  deformed?: boolean;
  guide: boolean;
  filterIrradiance: boolean;
  independent: boolean;
  probes?: boolean;
  interleavedAO?: boolean;
  interleavedGI?: boolean;
};

export const temporalWGSL = ({
  bounce, adaptive, deformed, guide, filterIrradiance, independent, interleavedAO, interleavedGI, probes,
}: TemporalOptions) => /* wgsl */ `
${historyCoordinates}
${skyMotionWGSL}
${deformed ? `@group(0) @binding(${motionBinding}) var vertexDelta: texture_2d<f32>;` : ""}
fn previousPose(p:vec2i, world:vec3f) -> vec4f {
  return vec4f(world${deformed ? " + textureLoad(vertexDelta,p,0).xyz" : ""},1);
}
${regionWGSL}
@group(0) @binding(29) var oldGuide: texture_2d<u32>;
@group(0) @binding(30) var newGuide: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(31) var velocityOut: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8,8)
fn reproject(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(depth);
  if (any(gid.xy >= size)) { return; }
  let px = vec2i(gid.xy);
  let z = textureLoad(depth, px, 0);
  let attr = textureLoad(normals, px, 0);
  let row = movementAt(attr);
  ${guide ? `let surface = textureLoad(reflectionSurface,px,0);
  let tag = reflectionTag(surface);` : ""}
  let id = select(0u, u32(row.info.x), z < 1.0);
  ${adaptive ? "var flags = FULL_BUDGET;" : ""}
  var age = 1u;
  var relit = false;
  var velocity = vec2f(0);
  let hasMotion = params.historyValid.w > 0.0 && id > 0u;
  if (hasMotion) {
    let w = vec4f(unproject(px, size, z).xyz, 1.0);
    // A light switch can affect both sides of a subpixel edge. Test its
    // region even where the old ray guide hit a different surface.
    let localLimit = localAge(w.xyz, 255u);
    relit = localLimit == 1u;
    let pose = previousPose(px,w.xyz);
    let prevWorld = vec4f(dot(row.x,pose), dot(row.y,pose), dot(row.z,pose), 1.0);
    let prevClip = params.prevClipFromWorld * prevWorld;
    let prevNdc = prevClip.xyz / max(0.000001,prevClip.w);
    let prevPixel = (prevNdc.xy * vec2f(0.5,-0.5) + 0.5) * vec2f(size);
    velocity = historyVelocity(prevPixel - (vec2f(px) + 0.5));
    if (params.history.y > 0.0 && prevClip.w > 0.0 && prevNdc.z >= 0.0 && prevNdc.z < 1.0 &&
        all(prevPixel >= vec2f(0)) && all(prevPixel < vec2f(size))) {
      let q = historyPixel(px,size,velocity);
      let prev = textureLoad(oldGuide, q, 0);
      let normal = decodeOct(unpack2x16snorm(prev.y));
      let uv = (vec2f(q) + 0.5) / vec2f(size);
      let prevVisible = worldFromDepth(params.prevWorldFromClip, uv, bitcast<f32>(prev.x));
      let delta = prevVisible.xyz / prevVisible.w - prevWorld.xyz;
      // Reject disocclusions in world units, measured along the old plane.
      let tolerance = max(0.0005, 1.75 * prevClip.w / f32(size.y));
      if (prev.z == id && dot(normal, decodeOct(attr.xy)) > 0.87 &&
          abs(dot(delta,normal)) < tolerance && length(delta) < tolerance * 10.0) {
        let previousAge = prev.w & 255u;
        age = min(localLimit, min(previousAge + 1u, u32(abs(params.history.z))));
        ${adaptive ? `// Geometry may still match after a local lighting reset. Only trust the
        // old budget when the lighting accumulator can use the same history.
        if (age > 1u && all(px == sourcePixel(px/stride,size))) {
          let dir = normalize(params.eye.xyz-w.xyz*params.eye.w);
          ${guide ? `let lobe = resolvedLobe(surface,vec4f(decodeOct(attr.xy),row.info.y));
          let info = vec4f(row.info.x,lobe.w,row.info.zw);
          flags = budgetFlags(q,length(velocity),info,dot(dir,lobe.xyz),select(-1.0,surface.w,surface.z >= 0.0),previousAge >= 2u);
          if (!sameReflection(tag,prev.w)) { flags |= FULL_REFLECTION | SECOND_REFLECTION; }` :
          "flags = budgetFlags(q, length(velocity), row.info, dot(dir,decodeOct(attr.xy)), -1.0, previousAge >= 2u);"}
        }` : ""}
      }
    }
  } else if (z == 1.0 && params.skyMotion > 0.0) {
    // Only supply motion to reconstruction. Keep ID zero and age one
    // so the background cannot inherit a receiver's lighting or color.
    velocity = skyVelocity(px,size);
  }
  ${adaptive && bounce ? `// Diffuse rays light the widest lobe too. Without them it needs its own.
  if (params.bounce.x > 0.0 && (row.skipReflection${guide ? " || (surface.z >= 0.0 && surface.w < 0.0)" : ""})) { flags |= SKIP_REFLECTION; }` : ""}
  textureStore(newGuide, px, vec4u(bitcast<u32>(z), pack2x16snorm(attr.xy), id, age${guide ? " | tag" : ""}));
  // Zero marks a hard shading change for native reconstruction. Like age
  // one it has no lighting history. Keep the new guide's actual age above.
  let lightingAge = select(f32(age), 0.0, relit);
  textureStore(velocityOut, px, vec4f(velocity, lightingAge, ${adaptive ? "f32(flags)" : "z"}));
}

@group(0) @binding(32) var velocity: texture_2d<f32>;
@group(0) @binding(33) var previousMask: texture_2d<f32>;
${bounce ? `
@group(0) @binding(34) var previousDiffuse: texture_2d<f32>;
@group(0) @binding(35) var previousSpecular: texture_2d<f32>;` : interleavedGI ? "@group(0) @binding(34) var previousDiffuse: texture_2d<f32>;" : ""}

${adaptive ? classifyHistory(bounce) : ""}
${bounce ? reflectionHistory(guide,independent) : ""}
${independent ? reflectionTemporal : ""}
// Radiance and its validated history coordinate travel together. Only
// reflection returns acceptance in alpha. Preserve every other channel.
const MASK_SIGNAL = 0u;
const DIFFUSE_SIGNAL = 1u;
const REFLECTION_SIGNAL = 2u;
fn bounded(image: texture_2d<f32>, previous: texture_2d<f32>, p: vec2i, q: vec2i, filtered: vec4f,
    weight: f32, bias: f32, spread: f32, sharp: f32, incident: bool, signal: u32, signalStride: i32) -> vec4f {
  let masks = signal == MASK_SIGNAL;
  let value = textureLoad(image, p, 0);
  if (weight <= 0.0 && !incident) { return value; }${filterIrradiance ? `
  // Filter only this frame's incident diffuse estimate. Never diffuse
  // history, material colour, direct shadows or a view-dependent lobe.
  let size = textureDimensions(image);
  var center = vec3f(0);
  var face = vec3f(0);
  var tolerance = 0.0;
  var surfaceId = 0u;
  var irradiance = value.rgb;
  var support = 1.0;
  if (incident) {
    let z = textureLoad(depth,p,0);
    if (z>=1.0) { return value; }
    let attr = textureLoad(normals,p,0);
    surfaceId = rowId(attr);
    face = decodeOct(attr.xy);
    let world = unproject(p,size,z);
    center = world.xyz;
    // A third of a pixel in world units at the receiver.
    tolerance = max(1e-5,abs(world.w)*length(params.worldFromClip[1].xyz)*(2.0/3.0)/f32(size.y));
  }` : ""}
  let difference = value.rgb-filtered.rgb;
  let contrast = dot(difference,difference);
  let reactiveWeight = max(sharp, select(0.0, 1.0, params.relight.y > 0.0 || params.relight.x > 0.0));
  let reactive = reactiveWeight > 0.0 && (contrast > 1e-5 || (masks && value.a != filtered.a));
  var change = vec4f(0.0);${independent ? `
  var projectedSquare = 0.0;
  // Motion tightens the history bounds, but the current samples still
  // share a ray footprint. Estimate changes across it even during a pan.
  let lobe = select(0.0,1.0-sharp,signal == REFLECTION_SIGNAL);` : ""}
  var lo = value;
  var hi = value;
  let limit = vec2i(textureDimensions(image)) - 1;
  // Adjacent resolved pixels share nearly all the same rays. For broad
  // lobes use the radius of the spatial kernel to estimate the range of
  // current light. Reuse these taps for diffuse light just outside the
  // radius-two resolve, rejecting other surfaces and strong light edges.
  let jump = select(1 + i32(round(${independent ? "max(spread,lobe)" : "spread"} * f32(2 * signalStride - 1))),3*signalStride,incident);
  for (var i = 0; i < 4; i++) {
    let d = array<vec2i,4>(vec2i(0,1),vec2i(0,-1),vec2i(1,0),vec2i(-1,0))[i];
    let tap = clamp(p+d*jump,vec2i(0),limit);
    let c = textureLoad(image,tap,0);${filterIrradiance ? `
    if (incident) {
      let z = textureLoad(depth,tap,0);
      let attr = textureLoad(normals,tap,0);
      if (z<1.0 && surfaceId==rowId(attr)) {
        let n = decodeOct(attr.xy);
        let delta = unproject(tap,size,z).xyz-center;
        let error = max(abs(dot(delta,n)),abs(dot(delta,face)));
        if (dot(n,face)>0.955 && error<tolerance) {
          let contrastRatio = length(c.rgb-value.rgb)/(0.08+length(c.rgb+value.rgb));
          let w = 0.65*(1.0-smoothstep(0.5,0.96,contrastRatio));
          support += w;
          irradiance += c.rgb*w;
        }
      }
    }` : ""}
    if (reactive) {
      let delta = c-textureLoad(previous,clamp(q+d*jump,vec2i(0),limit),0);
      change += delta;${independent ? `
      if (lobe > 0.0) {
        let projection = dot(difference,delta.rgb);
        projectedSquare += projection*projection;
      }` : ""}
    }
    lo = min(lo,c);
    hi = max(hi,c);
  }
  // A sparse emitter can miss the whole local footprint. Only when it is
  // nearly black, check a wider ring before discarding a valid weak signal.
  if (jump > 1 && all(max(abs(lo.rgb),abs(hi.rgb)) <= vec3f(bias))) {
    for (var i = 0; i < 4; i++) {
      let d = array<vec2i,4>(vec2i(1,1),vec2i(1,-1),vec2i(-1,1),vec2i(-1,-1))[i];
      let c = textureLoad(image,clamp(p+d*(2*jump),vec2i(0),limit),0);
      lo = min(lo,c);
      hi = max(hi,c);
    }
  }
  // A rapidly changing light or reflection can move independently of the
  // receiving surface. Limit its old radiance to the current neighbourhood.
  // A black neighbourhood must remain black when a light goes out.
  // Bound the absolute tolerance by the observed signal in each channel.
  let magnitudeBound = max(abs(lo),abs(hi));
  let pad = (hi - lo) * mix(0.25,0.5,spread) + min(vec4f(bias),magnitudeBound) + magnitudeBound * (0.12 * spread);
  ${interleavedAO ? `// A frame has occlusion samples in a quarter of the cells. Their spread is noise, not the bounds of the signal.
  let slack = select(vec4f(0),vec4f(0,0,0,0.35),masks);
  let old = clamp(filtered,lo-pad-slack,hi+pad+slack);` : "let old = clamp(filtered,lo-pad,hi+pad);"}
  // These four channels are three unrelated lights and AO. Culling an
  // unlit source must not change a neighbouring source's history weight.
  // The one-dimensional counterpart of the RGB projection below is a
  // signed shift, with an independent footprint and scale per channel.
  if (masks) {
    // A reassigned channel has no history. AO and unchanged lights survive.
    let maskWeight = min(vec4f(weight),vec4f(params.historyValid.xyz,1.0));
    if (!reactive) { return mix(value,old,maskWeight); }
    let shift = max(vec4f(0),sign(value-filtered)*change*0.25);
    let magnitude = vec4f(0.05)+max(abs(value),abs(filtered))+select(0.20,0.48,signalStride==2)*(hi-lo);
    let threshold = vec4f(select(0.18,0.35,signalStride==2));
    let trust = vec4f(1)-reactiveWeight*smoothstep(threshold,threshold+vec4f(0.24),shift/magnitude);
    return mix(value,old,maskWeight*trust);
  }
  var radianceWeight = weight;
  var confidence = 1.0;
  if (reactive) {
    // A changing reflection can move independently of the reflector.
    // Opposing errors cancel under sampling noise. A coherent shift
    // across the same taps indicates stale radiance, even for equal
    // luminance color changes or transparent layers at a fixed depth.
    let shift = max(0.0,dot(difference,change.rgb*0.25))*inverseSqrt(contrast);${independent ? `
    let centerShift = sqrt(contrast);
    let signalShift = reflectionShift(shift,0.25*projectedSquare/contrast,centerShift,lobe);
    // A moving reflected feature can be far outside the receiver's
    // motion bounds. Shorten the radiance tail towards four observations
    // only when the centre and its neighbours agree on a relative shift.
    // The reprojection can still be valid, so keep the variance history.
    if (signal == REFLECTION_SIGNAL && weight > 0.75) {
      let meanLevel = 0.5*(length(value.rgb)+length(filtered.rgb))+bias;
      let lag = smoothstep(0.125,0.5,min(signalShift,centerShift)/meanLevel);
      radianceWeight = mix(weight,0.75,lag);
    }` : ""}
    // The rotating 2x2 grid needs a wider tolerance for stochastic
    // coverage. A broad reflection has already discounted that variation
    // using its observed scatter. Applying both allowances leaves trails.
    let coverage = select(0.0,${independent ? "1.0-lobe" : "1.0"},signalStride==2);
    let footprint = length(hi.rgb-lo.rgb);
    let magnitude = 0.05+max(length(value.rgb),length(filtered.rgb))+mix(0.20,0.48,coverage)*footprint;
    let threshold = mix(0.18,0.35,coverage);
    confidence -= reactiveWeight*smoothstep(threshold,threshold+0.24,${independent ? "signalShift" : "shift"}/magnitude);
  }
  let result = mix(${filterIrradiance ? "vec4f(irradiance/support,value.a)" : "value"},old,radianceWeight*confidence);
  return vec4f(result.rgb,select(result.w,confidence,signal == REFLECTION_SIGNAL));
}

@compute @workgroup_size(8,8)
fn accumulate(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(velocity);
  if (any(gid.xy >= size)) { return; }
  let p = vec2i(gid.xy);
  let v = textureLoad(velocity,p,0);
  let q = historyPixel(p,size,v.xy);
  let speed = length(v.xy);
  let weight = select(0.0, min(1.0 - 1.0/max(1.0,v.z), 0.94), params.history.z > 0.0);
  textureStore(visibility,p,bounded(raw,previousMask,p,q,textureLoad(previousMask,q,0),
    weight,0.025,0.0,0.0,false,MASK_SIGNAL,shadowStride));
  ${interleavedGI ? bounceHistoryWGSL : ""}
  ${bounce ? `
  // Keep the original tight bounds on fast motion and smooth mirrors.
  let stable = 1.0 - smoothstep(0.2,5.0,speed);
  ${probes ? `// Light from the probes is a plain average of ten frames. Without any, the history counts for more.
  let taken = textureLoad(diffuseIn,p,0);
  let frames = select(0.0, min(max(v.z,1.0)-1.0,10.0), params.history.z > 0.0);
  let part = 1.0/(1.0+frames*select(1.0,4.0,taken.r < 0.0));
  let diffuse = vec4f(mix(textureLoad(previousDiffuse,q,0).rgb,max(taken.rgb,vec3f(0)),part),taken.a);` : `let diffuse = bounded(diffuseIn,previousDiffuse,p,q,textureLoad(previousDiffuse,q,0),
    weight,0.015,stable,0.0,${filterIrradiance},DIFFUSE_SIGNAL,diffuseStride);`}
  let rough = textureLoad(diffuseIn,p,0).a;
  let broad = smoothstep(0.06,0.34,rough) * stable;
  let sharp = 1.0-smoothstep(MIRROR_WIDTH,0.17,rough);
  // In a half-rate view only one phase in four has a ray centred on
  // this pixel. Trust an established, stationary footprint longer. A
  // rejected guide always starts at age one with zero weight.
  let trust = select(0.0,0.5,reflectionStride==2)*stable*smoothstep(4.0,10.0,v.z);
  let mirror = mirrorHistory(p,q,size,weight+(1.0-weight)*trust,v.xy);
  ${independent ? `let history = reflectionSample(p,q,mirror,rough,v.z,v.xy);
  let specQ = history.pixel;
  let prior = history.color;
  let trustWeight = history.weight;` : `let specQ = vec2i(floor(mirror.xy+0.5));
  var prior = textureLoad(previousSpecular,specQ,0);
  if (sharp > 0.0 && mirror.z > 0.0) { prior = previousReflection(mirror.xy,specQ,prior); }
  let trustWeight = mirror.z;`}
  ${probes ? "var" : "let"} radiance = bounded(specularIn,previousSpecular,p,specQ,prior,
    trustWeight,0.006,broad,sharp,false,REFLECTION_SIGNAL,reflectionStride);
  ${probes ? `if (rough >= 0.4) {
    // A surface that was smooth has a history of rays, and shows a sharp image.
    let before = textureLoad(previousSpecular,q,0);
    radiance = vec4f(mix(before.rgb,textureLoad(specularIn,p,0).rgb,select(1.0,part,before.w < 0.0)),radiance.w);
  }` : ""}
  ${independent ? "let moments = updateReflection(p,history,v.z,select(0.0,radiance.w,trustWeight>0.0),rough);" : ""}
  ${adaptive ? `let residual = encodeResidual(p,q,specQ,v.z,${independent ? "reflectionRisk(moments)" : "0.0"});
  textureStore(diffuseOut,p,vec4f(diffuse.rgb,residual));` : "textureStore(diffuseOut,p,diffuse);"}
  // Reprojection needs the current hit distance, never a trail of old depths.
  textureStore(specularOut,p,vec4f(radiance.rgb,textureLoad(specularIn,p,0).w));` : ""}
}
${independent ? reflectionSpatial(guide, probes) : ""}
`;

// The stable output textures belong to Three's lighting context. A second
// pair of guides and one copy of each resolved signal retain the last frame.
export class TemporalFilter {
  readonly motion: MotionTable;
  readonly jitter = new THREE.Vector2();
  private readonly previousJitter = new THREE.Vector2();
  joint = false;
  dynamicResize = false;
  readonly accumulateLighting: boolean;
  private readonly vp = new THREE.Matrix4();
  private readonly worldFromClip = new THREE.Matrix4();
  private readonly eye = new THREE.Vector3();
  private readonly position = new THREE.Vector3();
  private readonly rotation = new THREE.Quaternion();
  private readonly current = new THREE.Quaternion();
  private readonly guides: GPUTexture[] = [];
  private readonly history: GPUTexture[] = [];
  private readonly filtered: GPUTexture[] = [];
  private readonly moments: GPUTexture[] = [];
  private readonly groups: GPUBindGroup[] = [];
  private readonly limit: number;
  private reproject?: GPUComputePipeline;
  private accumulate?: GPUComputePipeline;
  private spatial?: GPUComputePipeline;
  private readonly spatialGroups: GPUBindGroup[] = [];
  private readonly blends: GPUBindGroup[] = [];
  private camera?: THREE.Camera;
  private scene?: THREE.Scene;
  private target?: THREE.RenderTarget | null;
  readonly lighting = new LightHistory();
  readonly regions = new LightRegions();
  private projectionScale = 1;
  private parity = 0;
  private frame = 0;
  private historyFrames = 0;
  private readonly shadowIds = [-1, -1, -1];
  private readonly shadowAges = [0, 0, 0];
  private readonly sky = new SkyHistory();
  velocity?: GPUTexture;

  constructor(limit: number, accumulateLighting = true, validateColor = false, packCopies = !validateColor) {
    this.motion = new MotionTable(validateColor, packCopies);
    this.limit = limit;
    this.accumulateLighting = accumulateLighting;
  }

  readDebug(device: GPUDevice, view: ReflectionDebugView, grid: ReflectionDebugGrid) {
    const state = this.moments[this.parity];
    if (!this.spatial || !this.usesLightingHistory || !this.historyFrames || !this.velocity || !state) return null;
    return readReflectionDebug(device, view, [this.velocity, this.filtered[1], this.history[2], state], this.limit, grid);
  }

  get reflectionBytes() {
    const image = this.moments[0];
    return image ? image.width * image.height * this.moments.length * 4 : 0;
  }

  get previousDiffuse(): GPUTexture | undefined {
    return this.history[1];
  }

  // Motion guides may exist without a lighting history. A joint provider
  // takes ownership only for views where it actually runs.
  get usesLightingHistory() {
    return this.accumulateLighting && !this.joint;
  }

  // After prepare(), the view sequence includes the current frame.
  // A lighting cut can restart radiance without interrupting motion.
  get hasPreviousView() {
    return this.frame > 1;
  }

  reset() {
    this.frame = this.historyFrames = 0;
  }

  // A light edit invalidates old radiance. Preserve the sample sequence so
  // an animated light cannot pin a half-resolution pass to one subpixel.
  invalidateLighting() {
    this.historyFrames = 0;
  }

  hasView(scene: THREE.Scene, camera: THREE.Camera) {
    return this.scene === scene && this.camera === camera;
  }

  prepare(params: Float32Array, scene: THREE.Scene, camera: THREE.Camera, target: THREE.RenderTarget | null, lights: THREE.Light[], sceneLights?: readonly THREE.Light[], emission = false, sky?: THREE.Texture) {
    // Local light regions feed the motion guides even when a provider
    // owns the denoised image.
    const scoped = params.length >= regionStart + regionFloats;
    const regions = scoped ? this.regions : undefined;
    const overflow = regions?.update(params,sceneLights ?? lights,this.lighting.writer,emission);
    const cut = this.lighting.update(params, scene, lights, sceneLights, regions) || overflow || (!scoped && emission);
    if (scoped) this.motion.bounds.append(params,params[regionStart]);
    camera.getWorldPosition(this.position);
    camera.getWorldQuaternion(this.current);
    const scale = camera.projectionMatrix.elements[5]!;
    // A camera cut discards screen-space history. A recent, unchanged
    // world surface can still be valid when the camera turns back.
    if (cut || this.scene !== scene) this.invalidateLighting();
    if (this.motion.renewed || this.scene !== scene || this.camera !== camera || this.target !== target) this.reset();
    else if (Math.abs(this.rotation.dot(this.current)) < 0.94 || this.eye.distanceToSquared(this.position) > 16 ||
        Math.abs(1 - scale / this.projectionScale) > 0.18) this.reset();
    for (let i = 0; i < this.shadowIds.length; i++) {
      const id = lights[i]?.id ?? -1;
      const kept = this.historyFrames > 0 && id >= 0 && this.shadowIds[i] === id;
      // A receiver can be older than its lamp's place in this channel. Cap
      // the weight at a plain average of the frames the lamp has been here.
      // After a full reset the receiver's own age already does the same.
      const age = this.shadowAges[i] = kept ? Math.min(this.shadowAges[i]! + 1, this.limit)
        : this.historyFrames > 0 ? 0 : this.limit;
      params[historyControl+i] = !kept ? 0 : age < this.limit ? age / (age + 1) : 1;
      this.shadowIds[i] = id;
    }
    // A radiance change doesn't invalidate geometric motion.
    const frame = this.frame++;
    params[historyControl+3] = Number(this.hasPreviousView);
    const stableSky = this.sky.update(scene, this.motion.hasBundle ? undefined : sky);
    params[skyMotionControl] = Number(this.hasPreviousView && stableSky && !this.rotation.equals(this.current));
    this.camera = camera;
    this.target = target;
    this.scene = scene;
    this.eye.copy(this.position);
    this.rotation.copy(this.current);
    this.projectionScale = scale;
    this.vp.toArray(params, 112);
    this.worldFromClip.toArray(params, 128);
    this.vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.worldFromClip.fromArray(params, 0);
    // Rotate samples and visit all four half-resolution sub-pixels.
    params[31] = this.accumulateLighting ? frame % 65536 : 0;
    params[145] = this.historyFrames > 0 ? 1 : 0;
    // Negative means guides are available without our lighting accumulation.
    params[146] = !this.usesLightingHistory ? -this.limit : this.limit;
    this.jitter.toArray(params, 148);
    this.previousJitter.toArray(params, 150);
    this.previousJitter.copy(this.jitter);
    params[147] = this.accumulateLighting ? [0, 3, 1, 2][frame % 4]! : 0;
    this.historyFrames = Math.min(this.historyFrames + 1, this.limit);
    return this.historyFrames;
  }

  usePipelines(reproject: GPUComputePipeline, accumulate?: GPUComputePipeline, spatial?: GPUComputePipeline) {
    this.reproject = reproject;
    this.accumulate = accumulate;
    this.spatial = spatial;
  }

  bind(device: GPUDevice, shared: GPUBindGroupEntry[], outputs: GPUTexture[], adaptive = false, light?: GPUBindGroupEntry) {
    const { width, height } = outputs[0]!;
    const create = (format: GPUTextureFormat, usage: GPUTextureUsageFlags) => device.createTexture({
      size: [width, height], format, usage: GPUTextureUsage.TEXTURE_BINDING | usage,
    });
    const storage = GPUTextureUsage.STORAGE_BINDING;
    this.velocity ??= create("rgba16float", storage);
    this.guides[0] ??= create("rgba32uint", storage);
    this.guides[1] ??= create("rgba32uint", storage);
    const feedback: GPUBindGroupEntry[] = [];
    if (adaptive) {
      for (const i of outputs.length > 2 ? [0,1] : [0]) {
        this.history[i] ??= create(outputs[i].format, GPUTextureUsage.COPY_DST);
        feedback.push({ binding: 33 + i, resource: this.history[i].createView() });
      }
    }
    for (let i = 0; i < 2; i++) {
      this.groups[i] = device.createBindGroup({ layout: this.reproject!.getBindGroupLayout(0), entries: [
        ...shared, ...feedback,
        { binding: 29, resource: this.guides[i]!.createView() },
        { binding: 30, resource: this.guides[1 - i]!.createView() },
        { binding: 31, resource: this.velocity.createView() },
      ] });
    }
    if (!this.usesLightingHistory) return outputs;
    const mirror = outputs.length > 2;
    const entries: GPUBindGroupEntry[] = mirror ? [...shared] : [shared.find(e => e.binding === 4)!];
    entries.push({ binding: 32, resource: this.velocity.createView() });
    if (light) entries.push(light);
    for (const [i, out] of outputs.entries()) {
      this.filtered[i] ??= create(out.format, storage);
      this.history[i] ??= create(out.format, GPUTextureUsage.COPY_DST);
      const binding = [3, 7, 8][i]!;
      entries.push({ binding, resource: out.createView() },
        { binding: binding + 2, resource: this.filtered[i]!.createView() },
        { binding: 33 + i, resource: this.history[i]!.createView() });
    }
    const layout = this.accumulate!.getBindGroupLayout(0);
    if (mirror) {
      if (this.spatial) {
        this.moments[0] ??= create("r32uint", storage);
        this.moments[1] ??= create("r32uint", storage);
      }
      for (let i = 0; i < 2; i++) {
        const inputs = [...entries, { binding: 29, resource: this.guides[i].createView() }];
        if (this.spatial) {
          inputs.push(
            { binding: reflectionStateBinding, resource: this.moments[i].createView() },
            { binding: reflectionStateBinding + 1, resource: this.moments[1-i].createView() }
          );
          this.spatialGroups[i] = device.createBindGroup({
            layout: this.spatial.getBindGroupLayout(0),
            entries: inputs.filter(e => [4, 8, 9, 29, 35, reflectionStateBinding].includes(e.binding)),
          });
        }
        this.blends[i] = device.createBindGroup({ layout, entries: inputs });
      }
    } else this.blends[0] = this.blends[1] = device.createBindGroup({ layout, entries });
    return this.filtered;
  }

  // Adaptive sampling and reflections can consume motion before shading. All
  // other paths keep the original single compute pass after ray tracing.
  reprojectFirst(encoder: GPUCommandEncoder, width: number, height: number) {
    const compute = encoder.beginComputePass();
    compute.setPipeline(this.reproject!);
    compute.setBindGroup(0, this.groups[this.parity]!);
    compute.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    compute.end();
  }

  encode(encoder: GPUCommandEncoder, outputs: GPUTexture[], reprojected = false) {
    if (reprojected && !this.usesLightingHistory) {
      this.parity = 1 - this.parity;
      return;
    }
    const { width, height } = outputs[0]!;
    const compute = encoder.beginComputePass();
    const dispatch = (pipeline: GPUComputePipeline, group: GPUBindGroup) => {
      compute.setPipeline(pipeline);
      compute.setBindGroup(0, group);
      compute.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    };
    if (!reprojected) dispatch(this.reproject!, this.groups[this.parity]!);
    if (this.usesLightingHistory) dispatch(this.accumulate!, this.blends[this.parity]!);
    compute.end();
    this.parity = 1 - this.parity;
    if (!this.usesLightingHistory) return;
    for (const [i, texture] of outputs.entries()) {
      encoder.copyTextureToTexture({ texture }, { texture: this.history[i]! }, [width, height]);
    }
    if (this.spatial) {
      const filter = encoder.beginComputePass();
      filter.setPipeline(this.spatial);
      filter.setBindGroup(0, this.spatialGroups[this.parity]);
      filter.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
      filter.end();
    }
  }

  resize(device?: GPUDevice, width = 0, height = 0) {
    const old = this.guides[this.parity];
    let transferred: GPUTexture[] | undefined;
    let state: GPUTexture | undefined;
    if (device && width && height && this.dynamicResize && old &&
        this.historyFrames && (!this.usesLightingHistory || this.history.length)) {
      // A compatible size step still needs the previous surface IDs,
      // depth and phase when the provider owns all radiance history.
      const sources = this.usesLightingHistory ? [old, ...this.history] : [old];
      transferred = resizeHistory(device, sources, width, height);
      // A second dispatch keeps the transfer within four storage textures.
      if (this.usesLightingHistory && this.moments[this.parity])
        [state] = resizeHistory(device, [this.moments[this.parity]], width, height);
      this.previousJitter.x *= width / old.width;
      this.previousJitter.y *= height / old.height;
    } else this.reset();
    this.velocity?.destroy();
    this.velocity = undefined;
    for (const list of [this.filtered, this.history, this.guides, this.moments]) {
      for (const t of list) t.destroy();
      list.length = 0;
    }
    if (transferred) {
      this.parity = 0;
      this.guides.push(transferred[0]);
      if (state) this.moments.push(state);
      this.history.push(...transferred.slice(1));
    }
    this.groups.length = 0;
    this.blends.length = 0;
    this.spatialGroups.length = 0;
  }

  dispose() {
    this.resize();
    this.motion.dispose();
    this.camera = this.scene = this.target = undefined;
  }
}
