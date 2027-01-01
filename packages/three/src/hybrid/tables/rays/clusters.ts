/// <reference types="@webgpu/types" />
// Rays meet the triangles of a virtual mesh that the camera draws, whatever their number: its clusters stay in the ray
// scene, and the GPU chooses among them for every instance in every frame (gpu/crates/rt-scene/src/clusters). Without that,
// and as long as there is no room for a mesh, rays meet its proxy, a coarse cut.
import * as THREE from "three/webgpu";
import type { RayScene } from "../../../three-compat.ts";
import { isVirtual, type Resident, type VirtualGeometry } from "../../../virtual/geometry.ts";
import type { VirtualPool } from "../../../virtual/pool.ts";
import type { HybridStats } from "../../settings/options.ts";
import { hitAt } from "../materials/layout.ts";
import type { InstanceReader, Placed, TracedMesh } from "./reader.ts";

type Native = NonNullable<RayScene["clusters"]>;
/** The pipeline that draws virtual meshes, as far as it says which clusters it draws. */
type Detail = { drawsClusters(mesh: THREE.Mesh): boolean; lodThreshold: number; info?: { lodBias?: number } };
/** What the ray scene has of a mesh. */
type Known = { resident: Resident; base: number; count: number };
const WORDS = 5;

export class RayClusters {
  private readonly native: Native;
  private readonly renderer: THREE.WebGPURenderer;
  private readonly known = new Map<VirtualGeometry, Known>();
  /** There was no room for these. */
  private readonly refused = new WeakSet<Resident>();
  private pool?: VirtualPool;
  private list = new Uint32Array(64 * WORDS);
  private finest = new Float32Array(this.list.buffer);
  private readonly view = new Float32Array(6);
  private count = 0;
  /** An emitter that rays look for by the numbers of its triangles has to keep them. */
  private readonly emitters: boolean;

  constructor(renderer: THREE.WebGPURenderer, native: Native, emitters: boolean) {
    this.renderer = renderer;
    this.native = native;
    this.emitters = emitters;
  }

  get buffers() { return this.pool?.buffers; }

  private get detail() {
    const pipeline = this.renderer.drawingPipeline as unknown as Detail | undefined;
    return typeof pipeline?.drawsClusters === "function" ? pipeline : undefined;
  }

  /** Whether rays may meet the clusters of a mesh, now or once they have arrived. */
  takes({ o, parts, deformed, batched, batch, group }: TracedMesh & { batch?: unknown; group?: unknown }) {
    const { geometry } = o;
    if (!isVirtual(geometry) || !geometry.record || parts.length !== 1 || deformed || batched || batch || group || !this.detail?.drawsClusters(o)) return false;
    const [{ traced, hit, decal }] = parts;
    if (decal || (traced as THREE.MeshStandardMaterial).wireframe) return false;
    return !this.emitters || !hit || Math.max(hit.values[hitAt.emissive], hit.values[hitAt.emissive + 1], hit.values[hitAt.emissive + 2]) === 0;
  }

  /** Before the meshes of a frame are placed. What has left goes first, for others can have come to its place. */
  begin() {
    this.count = 0;
    for (const [geometry, known] of this.known) {
      const { resident } = geometry, { base, count } = known;
      if (resident && resident.clusterBase === base && resident.chunkCount === count) { known.resident = resident; continue; }
      // Finer clusters come and go before the others, which stay where they are.
      const stays = resident && resident.pool === this.pool && resident.clusterBase + resident.chunkCount === base + count;
      if (stays && resident.clusterBase > base) {
        this.native.discard(base, resident.clusterBase - base);
        Object.assign(known, { resident, base: resident.clusterBase, count: resident.chunkCount });
      } else if (!stays) {
        this.native.discard(base, count);
        this.known.delete(geometry);
      }
    }
  }

  /** Whether the ray scene has the clusters of a mesh that the camera draws in this frame. Brings them if need be. */
  private has(geometry: VirtualGeometry) {
    const { resident } = geometry;
    if (!resident?.pool) return false;
    const { clusterBase: base, chunkCount: count, chunkArray, errors, errorScale = 1 } = resident;
    const known = this.known.get(geometry);
    if (known?.base === base && known.count === count) return true;
    if (this.refused.has(resident)) return false;
    if (resident.pool !== this.pool) {
      // One scene has the meshes of one store.
      if (this.known.size) return false;
      const { buffers, clusters } = resident.pool;
      if (!this.native.open(...buffers, clusters.size)) { this.refused.add(resident); return false; }
      this.pool = resident.pool;
    }
    const fresh = known ? known.base - base : count;
    if (!this.native.write(base, chunkArray.subarray(0, fresh * 20), errors.subarray(0, fresh), errorScale)) {
      if (known) this.native.discard(known.base, known.count);
      this.known.delete(geometry);
      this.refused.add(resident);
      return false;
    }
    this.known.set(geometry, { resident, base, count });
    return true;
  }

  /** An instance of the ray scene is to get the clusters of a mesh. */
  add(slot: number, { clusterBase, chunkCount, error, errorScale = 1 }: Resident, cutout: boolean) {
    const at = this.count++ * WORDS;
    if (at + WORDS > this.list.length) {
      const list = new Uint32Array(this.list.length * 2);
      list.set(this.list);
      this.list = list;
      this.finest = new Float32Array(list.buffer);
    }
    this.list[at] = slot;
    this.list[at + 1] = clusterBase;
    this.list[at + 2] = chunkCount;
    // (The table has this error in single precision.)
    this.finest[at + 3] = error * errorScale * (1 + 1e-6);
    this.list[at + 4] = Number(cutout);
  }

  reader(): InstanceReader { return new ClusterReader(this, geometry => this.has(geometry)); }

  /** After the ray scene has been built. `height`: the pixels of the picture, as the camera draws it. */
  build(camera: THREE.Camera, height: number, stats: HybridStats) {
    const { view, detail } = this, { elements: world } = camera.matrixWorld;
    // What rays met a few frames ago is no news once they meet none.
    if (!this.count) stats.rayClusters = stats.rayClusterInstances = stats.rayClusterLevel = 0;
    if (!this.pool || !detail) return;
    view[0] = world[12]; view[1] = world[13]; view[2] = world[14];
    view[3] = camera.projectionMatrix.elements[5] * height / 2;
    view[4] = detail.lodThreshold * (detail.info?.lodBias ?? 1);
    view[5] = Number(!(camera as THREE.PerspectiveCamera).isPerspectiveCamera);
    const done = this.native.build(view, this.list, this.count);
    if (!done || !this.count) return;
    stats.rayClusters = done[0];
    stats.rayClusterInstances = this.count;
    stats.rayClusterLevel = done[3];
    stats.rayClusterBytes = done[4] + done[5];
  }
}

class ClusterReader implements InstanceReader {
  private readonly clusters: RayClusters;
  private readonly has: (geometry: VirtualGeometry) => boolean;
  private resident!: Resident;
  private cutout = false;

  constructor(clusters: RayClusters, has: (geometry: VirtualGeometry) => boolean) {
    this.clusters = clusters;
    this.has = has;
  }

  begin() { this.clusters.begin(); }

  open(mesh: Placed) {
    const { draw, traced } = mesh, geometry = draw.o.geometry as VirtualGeometry;
    mesh.clustered = traced && this.clusters.takes(draw) && this.has(geometry);
    if (!mesh.clustered) return false;
    this.resident = geometry.resident!;
    this.cutout = !!draw.sections && draw.sections[2] !== 0;
    return true;
  }

  keep({ slots }: Placed, start: number, end: number) { for (let i = start; i < end; i++) this.clusters.add(slots[i], this.resident, this.cutout); }
  change({ slot }: Placed) { this.clusters.add(slot, this.resident, this.cutout); }
  whole() {}
}
