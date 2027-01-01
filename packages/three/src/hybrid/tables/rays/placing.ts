/// <reference types="@webgpu/types" />
// Puts the meshes of a frame into the ray scene, each copy at a slot of its own. A copy that is as it was in the last frame
// keeps its slot. Whoever has something at the slots hears of both kinds, see `InstanceReader`.
import * as THREE from "three/webgpu";
import { attributeBuffer, geometryManagers, nativeBackend, type NativeWorld, type RayScene } from "../../../three-compat.ts";
import { drawInstances, type Sent } from "../../scene/attributes.ts";
import { type InstanceVertices, ObjectVertices } from "../../scene/instance-vertices.ts";
import {
  CHANGED,
  DIRTY_COLOR,
  DIRTY_MOVED,
  DIRTY_TRANSFORM,
  DIRTY_VALID,
  InstanceTracker,
  type MeshRecord,
  type NativeSyncResult,
  WORLD_SYNC_STRIDE,
} from "../../scene/instances.ts";
import type { HybridStats } from "../../settings/options.ts";
import type { RayChunks } from "./chunks.ts";
import { RayGeometry } from "./geometry.ts";
import type { InstanceReader, Placed, TracedMesh } from "./reader.ts";

/** Who wants to know nothing but how many copies have moved. */
const nowhere = { balls: new Float32Array(4), regions: new Float64Array(1) };

/** The attributes of the mesh that is being placed, as the ray scene takes them. */
interface Vertices {
  positions: GPUBuffer | null;
  indices: GPUBuffer | null;
  count: number;
  version: number;
  index: THREE.BufferAttribute | null | undefined;
  indexVersion: number;
  /** They are finite, so the triangles stay the same ones. */
  deforming: boolean | "skin";
}

export class Placing {
  readonly geometry: RayGeometry;
  /** What every mesh was in the last frame. */
  private readonly instances = new InstanceTracker();
  private readonly renderer: THREE.WebGPURenderer;
  private readonly rays: RayScene;
  private readonly attributes: ReturnType<typeof geometryManagers>["_attributes"];
  /** The most bytes that a uniform buffer can have. */
  private readonly uniforms: number;
  /** Metres from which a figure's acceleration structure can lag behind its pose. */
  private readonly distantRefits?: number;
  private readonly poses = new WeakMap<THREE.Mesh, { geometry: THREE.BufferGeometry; revision: number }>();
  private readonly local = new THREE.Matrix4();
  private readonly world = new THREE.Matrix4();
  private readonly vertices: Vertices = { positions: null, indices: null, count: 0, version: 0, index: null, indexVersion: 0, deforming: false };
  private readonly mesh: Placed = {
    draw: null as unknown as TracedMesh, camera: null as unknown as THREE.Camera, met: 0, traced: false, count: 0, own: false, current: true,
    follows: false, frame: 0, kept: false, poses: false, slots: new Int32Array(0), highest: -1, slot: -1,
    moved: false, turned: false, tinted: false, renewed: false, at: 0, world: this.world,
  };
  /** Those that are up to date in this frame. */
  private readonly buffers = new Map<THREE.BufferAttribute, GPUBuffer>();
  /** The frame whose instances the ray scene has. */
  lastBuild = -1;
  private readers: readonly InstanceReader[] = [];
  /** Those that want to hear of the copies of this mesh. */
  private readonly active: InstanceReader[] = [];
  private stats!: HybridStats;
  private chunks?: RayChunks;

  constructor(renderer: THREE.WebGPURenderer, rays: RayScene, distantRefits?: number) {
    this.renderer = renderer;
    this.rays = rays;
    this.distantRefits = distantRefits;
    const { _attributes, _geometries } = geometryManagers(renderer);
    this.attributes = _attributes;
    this.uniforms = nativeBackend(renderer).device!.limits.maxUniformBufferBindingSize;
    this.geometry = new RayGeometry(_attributes, _geometries?.attributeCall);
  }

  record(o: THREE.Mesh) { return this.instances.of(o); }

  begin(cut: boolean) {
    if (cut) this.instances.invalidate();
    this.geometry.begin();
  }

  /** Whether the ray scene still has what it had in the frame before this one. */
  follows(frame: number) { return this.instances.follows(frame); }

  /** All meshes of the frame come between this and `end`. */
  start(frame: number, camera: THREE.Camera, stats: HybridStats, readers: readonly InstanceReader[], chunks?: RayChunks) {
    const { mesh } = this;
    mesh.frame = frame;
    mesh.camera = camera;
    mesh.follows = this.instances.follows(frame);
    this.stats = stats;
    this.readers = readers;
    this.chunks = chunks;
    for (const reader of readers) reader.begin?.();
  }

  end() {
    this.stats.rayChunks = this.chunks?.submit((slot, chunk) => this.other(slot, chunk)) ?? 0;
    for (const reader of this.readers) reader.end?.();
    this.geometry.end();
    this.stats.preparedVertexBytes = this.geometry.preparedBytes;
    this.readers = [];
    this.active.length = 0;
    this.buffers.clear();
    this.mesh.draw = null as unknown as TracedMesh;
    this.chunks = undefined;
  }

  /** Something that is no mesh of the frame has come to this slot: a chunk, or what has rows of its own. */
  other(slot: number, chunk?: number) { for (const reader of this.readers) reader.other?.(slot, chunk); }

  /** Where the copies of a mesh were in the last frame, as far as anyone knows. Before they are placed. */
  last({ draw: { o, record }, frame }: Placed, out: Float32Array) {
    if (o instanceof THREE.InstancedMesh) this.instances.poses(record, frame, out);
    else record.last.toArray(out);
  }

  /** `traced`: rays can meet it, if only with a mask of nothing. */
  place(draw: TracedMesh, traced: boolean, met: number) {
    const { mesh, vertices, active, stats } = this, { o, owner, geometry, parts, deformed, batched } = draw;
    const position = geometry.getAttribute("position") as THREE.BufferAttribute, placed = deformed?.instances;
    const index = vertices.index = placed?.index ?? geometry.index;
    if (traced) this.geometry.track(o.geometry, deformed ? undefined : position, index);
    const positions = vertices.positions = traced ? deformed?.buffer ?? this.buffer(position, 1) : null;
    vertices.indices = traced && index ? this.buffer(index, 2) : null;
    vertices.count = position.count;
    // The native side separately checks topology and indices. The shapes that the objects of a batch share are like those
    // of any other geometry.
    vertices.deforming = !!deformed && (!batched || !!placed) &&
      (o instanceof THREE.SkinnedMesh && !placed && !parts[0].vertex && !o.morphTargetInfluences?.length ? "skin" : true);
    // DynamicDrawUsage re-uploads even if the attribute version did not change.
    const latest = deformed?.revision ?? (position.usage === THREE.DynamicDrawUsage ? mesh.frame : position.version);
    vertices.version = vertices.deforming && !placed && this.distantRefits ? this.pose(o, geometry, latest, this.distantRefits) : latest;
    vertices.indexVersion = index?.usage === THREE.DynamicDrawUsage ? mesh.frame : index?.version ?? 0;

    const instances = o instanceof THREE.InstancedMesh ? o : undefined, count = placed?.count ?? (instances ? drawInstances(instances) : 1);
    const own = owner === o && o.count === count;
    mesh.draw = draw;
    mesh.met = met;
    mesh.count = count;
    mesh.chunk = positions ? this.chunks?.member(o) : undefined;
    mesh.traced = !!positions && mesh.chunk === undefined;
    mesh.own = own && (!deformed || (!!batched && !placed));
    mesh.current = vertices.version === latest;
    mesh.poses = mesh.renewed = mesh.clustered = false;
    mesh.history = mesh.tracks = mesh.rows = undefined;
    let listening = 0;
    for (const reader of this.readers) if (reader.open(mesh)) active[listening++] = reader;
    if (active.length > listening) active.length = listening;

    if (placed) this.whole(placed);
    else if (!mesh.traced) {
      if (active.length || mesh.chunk !== undefined) this.unplaced(instances);
      if (mesh.chunk === undefined) return;
      stats.instances++;
      stats.triangles += draw.triangles;
    } else {
      const before = stats.instances;
      if (!instances || instances.morphTexture || !mesh.own || !this.compared()) this.each(instances);
      stats.triangles += batched ? batched.triangles : draw.triangles * (stats.instances - before);
    }
  }

  /** Any number of meshes can have the same attribute. */
  private buffer(attribute: THREE.BufferAttribute, type: 1 | 2) {
    let buffer = this.buffers.get(attribute);
    if (!buffer) this.buffers.set(attribute, buffer = attributeBuffer(this.renderer, attribute, type));
    return buffer;
  }

  /** Object3D.id is independent of traversal order. Reserve 20 bits for the copy. A separate projection gets the last key in
   * this object's range, leaving the low keys available for ordinary instanced placement. */
  private get key() {
    const { owner, caster } = this.mesh.draw;
    return owner.id * 0x100000 + (caster ? 0xfffff : 0);
  }

  /** The record of the mesh if it still has what the copies were in the last frame. */
  private known(positions: GPUBuffer | null) {
    const { mesh, vertices } = this, { draw: { record, content, sections, deformed }, met, history, tracks, chunk } = mesh;
    if (!mesh.own || deformed) return;
    return this.instances.begin(record, mesh.frame, content, positions, vertices.indices, met, history,
      chunk === undefined ? sections : undefined, tracks, chunk !== undefined, this.sent);
  }

  /** What the camera has of the matrices or the colors of copies. */
  readonly sent = (a: THREE.InstancedBufferAttribute): Sent => {
    // The matrices of a few copies are uniforms, and three.js does not ask those for their version.
    if (a.usage === THREE.DynamicDrawUsage || a.itemSize === 16 && 64 * a.count <= this.uniforms) return "always";
    return this.attributes.has(a) ? this.attributes.get(a).version : undefined;
  };

  /** Copies that only the camera sees, and a mesh in a chunk. Their slots only say that they are what they were. */
  private unplaced(instances?: THREE.InstancedMesh) {
    const { mesh, active, stats } = this, { count, chunk } = mesh;
    const record = chunk !== undefined ? this.known(this.vertices.positions)
      : mesh.history && !instances?.morphTexture ? this.known(null) : undefined;
    mesh.slot = -1;
    if (record?.steady && !mesh.tracks) {
      mesh.slots = record.slots;
      const runs = record.runs();
      for (let i = 0; i < runs.length; i += 2) for (const reader of active) reader.keep(mesh, runs[i], runs[i + 1]);
      return;
    }
    if (record) mesh.slots = record.slots;
    if (record && instances && active.length === 1 && active[0].crowd?.(mesh)) return;
    for (let i = 0; i < count; i++) {
      const slot = record ? record.slots[i] : CHANGED;
      if (slot === CHANGED) {
        const there = this.find(i, instances);
        if (record) record.slots[i] = there ? 0 : -1;
        if (there) for (const reader of active) reader.change(mesh, i);
      } else if (slot >= 0) {
        const first = i;
        while (i + 1 < count && record!.slots[i + 1] >= 0) i++;
        for (const reader of active) reader.keep(mesh, first, i + 1);
        if (chunk !== undefined) stats.reusedInstances++;
      }
    }
  }

  /** Where a copy is that has changed. False: it has no size. */
  private find(i: number, instances?: THREE.InstancedMesh) {
    const { mesh, local, world } = this, { o: { matrixWorld }, record } = mesh.draw;
    mesh.moved = mesh.turned = true;
    mesh.tinted = false;
    if (instances) {
      instances.getMatrixAt(i, local);
      mesh.world = world.multiplyMatrices(matrixWorld, local);
      mesh.last = undefined;
    } else {
      mesh.world = matrixWorld;
      mesh.last = record.last;
    }
    const det = mesh.world.determinant();
    return Number.isFinite(det) && det !== 0;
  }

  /** A mesh, or copies that the host cannot compare. */
  private each(instances?: THREE.InstancedMesh) {
    const { mesh, vertices, rays, active, stats } = this, { draw: { deformed, batched, sections }, met, count } = mesh;
    const record = instances ? undefined : this.known(vertices.positions);
    if (record) mesh.slots = record.slots;
    for (let i = 0; i < count; i++) {
      const kept = record ? record.slots[i] : CHANGED;
      if (kept !== CHANGED) {
        if (kept < 0) continue;
        rays.retain(mesh.highest = kept);
        for (const reader of active) reader.keep(mesh, i, i + 1);
        stats.reusedInstances++;
        stats.instances++;
        continue;
      }
      if (!this.find(i, instances)) {
        if (record) record.slots[i] = -1;
        continue;
      }
      const shape = batched?.shapes[i], { index } = vertices;
      mesh.slot = rays.add(this.key + i, vertices.positions!, vertices.count, deformed ? vertices.version : shape?.positions ?? vertices.version,
        vertices.indices, index?.count ?? 0, index?.array.BYTES_PER_ELEMENT ?? 0, shape?.indices ?? vertices.indexVersion, met,
        mesh.world.elements, shape ? shape.sections : sections, vertices.deforming);
      if (record) record.slots[i] = mesh.slot;
      for (const reader of active) reader.change(mesh, i);
      stats.instances++;
    }
  }

  /** Copies that stay as they are, in as few calls as their slots allow. */
  private keep(record: MeshRecord, start: number, end: number) {
    const { slots, singularCount, rayHighest } = record, { mesh, rays, active, stats } = this;
    mesh.slots = slots;
    for (let i = start; i < end; i++) {
      let until = end;
      if (singularCount) {
        if (slots[i] < 0) continue;
        until = i + 1;
        while (until < end && slots[until] >= 0) until++;
      }
      const n = until - i;
      if (rayHighest !== undefined) mesh.highest = rayHighest;
      else if (n > 1) mesh.highest = rays.retainRange(slots, i, until);
      else rays.retain(mesh.highest = slots[i]);
      for (const reader of active) reader.keep(mesh, i, until);
      stats.reusedInstances += n;
      stats.instances += n;
      i = until - 1;
    }
  }

  /** The host compares the transforms of all copies, and the stream has those that are not as they were. False: it cannot. */
  private compared() {
    const { mesh, vertices, rays, active, stats } = this, { draw, met, count, history, tracks } = mesh;
    const { record, content, deformed, batched, sections } = draw, { positions, indices, index, version, indexVersion } = vertices;
    const { world: host } = rays;
    const native = this.instances.syncNative(record, mesh.frame, content, positions!, indices, met, version, indexVersion, host,
      history, sections, tracks, batched?.reshaped, mesh.poses, this.sent);
    if (!native) return false;
    const { dirty, outU32, outF32, placed: gpu } = native, { slots } = record, { key } = this;
    // The ray scene has these copies already.
    const direct = record.rayHighest !== undefined;
    mesh.renewed = !!gpu?.relook;
    if (gpu) this.follow(gpu, host);
    mesh.host = host;
    mesh.rows = outF32;
    let next = 0;
    for (let k = 0; k < dirty; k++) {
      const at = k * WORLD_SYNC_STRIDE, i = outU32[at], flags = outU32[at + 1];
      if (i > next) this.keep(record, next, i);
      next = i + 1;
      let slot = slots[i];
      if (!(flags & DIRTY_VALID)) {
        if (gpu && slot >= 0) this.leave(slot, host);
        record.setSlot(i, -1);
        continue;
      }
      const turned = (flags & DIRTY_TRANSFORM) !== 0 || slot < 0;
      if (!turned) {
        if (!direct) rays.retain(slot);
        stats.reusedInstances++;
      } else if (!direct || slot < 0) {
        const shape = batched?.shapes[i];
        slot = rays.addRowMajor(key + i, positions!, vertices.count, deformed ? version : shape?.positions ?? version, indices, index?.count ?? 0,
          index?.array.BYTES_PER_ELEMENT ?? 0, shape?.indices ?? indexVersion, met, outF32, at + 2, shape ? shape.sections : sections, vertices.deforming);
        record.setSlot(i, slot);
      }
      mesh.slot = slot;
      mesh.at = at + 2;
      mesh.turned = turned;
      mesh.moved = (flags & DIRTY_MOVED) !== 0;
      mesh.tinted = (flags & DIRTY_COLOR) !== 0;
      for (const reader of active) reader.change(mesh, i);
      stats.instances++;
    }
    if (next < count) this.keep(record, next, count);
    return true;
  }

  /** What the script has to know of copies that the GPU places. */
  private follow(gpu: NonNullable<NativeSyncResult["placed"]>, host: NativeWorld) {
    const { id, moved, stopped, gone } = gpu;
    for (const slot of gone) if (slot >= 0) this.leave(slot, host);
    if (!moved && !stopped) return;
    let moving: number | undefined;
    for (const reader of this.readers) moving = reader.follow?.(this.mesh, gpu, host) ?? moving;
    this.stats.reusedInstances -= moving ?? (moved ? host.moved(id, nowhere.balls, nowhere.regions) : 0);
  }

  private leave(slot: number, host: NativeWorld) {
    host.leave(slot);
    for (const reader of this.readers) reader.leave?.(slot);
  }

  /** The compute pass has put the vertices of all copies in their places: one structure with all of them. */
  private whole(placed: InstanceVertices) {
    const { mesh, vertices, rays, active, stats } = this, { draw: { o, geometry, deformed, batched, sections, triangles }, met, count } = mesh;
    if (!this.find(0)) return;
    mesh.runs = undefined;
    let packed: Uint32Array | undefined, there = mesh.traced;
    if (placed instanceof ObjectVertices) {
      if (there) mesh.runs = placed.packets(batched!.shapes, batched!.edits);
      packed = mesh.runs?.sections;
      there &&= mesh.runs!.objects.length > 0;
    } else packed = (mesh.packet = placed.packet(geometry.index?.count ?? vertices.count, sections)).sections;
    mesh.slot = there ? rays.add(this.key, vertices.positions!, deformed!.total, vertices.version, vertices.indices, placed.indexCount,
      vertices.index?.array.BYTES_PER_ELEMENT ?? 0, vertices.indexVersion, met, o.matrixWorld.elements, packed, vertices.deforming) : -1;
    for (const reader of active) reader.whole(mesh);
    if (mesh.slot < 0) return;
    stats.instances++;
    stats.triangles += batched ? batched.triangles : triangles * count;
  }

  /** The revision of a figure's positions to trace: the latest near the camera, else that of a recent frame. */
  private pose(o: THREE.Mesh, geometry: THREE.BufferGeometry, revision: number, near: number) {
    const { camera, frame } = this.mesh, traced = this.poses.get(o);
    const a = o.matrixWorld.elements, b = camera.matrixWorld.elements;
    const distance = Math.hypot(a[12] - b[12], a[13] - b[13], a[14] - b[14]);
    const period = distance < near ? 1 : distance < 3 * near ? 2 : 4;
    if (traced?.geometry === geometry && (frame + o.id) % period) return traced.revision;
    if (traced) {
      traced.geometry = geometry;
      traced.revision = revision;
    } else this.poses.set(o, { geometry, revision });
    return revision;
  }

  /** The ray scene has been built. False: the next frame has nothing to go on from. */
  commit(frame: number) {
    this.lastBuild = frame;
    return this.instances.commit(frame, this.rays.world);
  }

  abort() {
    this.buffers.clear();
    this.instances.abort();
  }

  dispose() {
    this.instances.clear();
    this.geometry.dispose();
  }
}
