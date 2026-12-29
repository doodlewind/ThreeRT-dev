// Trace a scene's static meshes as chunks of space instead of one acceleration structure for each mesh. A ray enters
// every structure whose box it crosses. A city exported by material has hundreds of boxes the size of the city, all
// on top of each other; the same triangles in thirty chunks that lie apart are entered three or four at a time.
//
// Only what the rays see changes. The meshes keep their geometry, draws, motion and materials. A chunk's triangle
// leads back to its mesh through a table on the GPU, for passes that need to know what they hit.
import * as THREE from "three/webgpu";
import type { RayScene } from "../../../three-compat.ts";

/** A build needs scratch memory for all its triangles at once: 512 bytes for each on an Adreno 740. */
const CHUNK_TRIANGLES = 1 << 17;
const TRIANGLE_BITS = 20;
const MAX_TRIANGLES = 1 << TRIANGLE_BITS;
const MAX_MESHES = 1 << (32 - TRIANGLE_BITS);
/** Regrouping a few small meshes is not worth a table. */
const MIN_TRIANGLES = 1 << 12;
/** Away from the keys of scene objects, which are id * 2^20 + instance. */
const FIRST_KEY = 0x10_0000_0000_0000;

export interface Traced {
  o: THREE.Mesh;
  geometry: THREE.BufferGeometry;
  mask: number;
  /** What belongs above the mask, see facesOf in gather.ts. */
  faces?: number;
  /** One opaque material over all of the mesh, in the page's own static buffers. */
  solid?: boolean;
  parts: { hit?: unknown; vertex?: unknown }[];
  deformed?: unknown;
  sections?: unknown;
  owner: object;
}

interface Member {
  group: Group;
  /** Its number among all members of the scene. */
  id: number;
  geometry: THREE.BufferGeometry;
  position: THREE.BufferAttribute;
  version: number;
  index: THREE.BufferAttribute | null;
  indexVersion: number;
}

interface Chunk {
  key: number;
  buffer: GPUBuffer;
  vertices: number;
  origins: Uint32Array<ArrayBuffer>;
  slot: number;
}

interface Group {
  world: THREE.Matrix4;
  mask: number;
  meshes: THREE.Mesh[];
  chunks: Chunk[];
  first: number;
  /** Members seen this frame, and whether the first of them moved the group. */
  seen: number;
  placed: boolean;
  dirty: boolean;
}

export class RayChunks {
  private readonly device: GPUDevice;
  private readonly rays: RayScene;
  private readonly members = new Map<THREE.Object3D, Member>();
  private groups: Group[] = [];
  /** A mesh is considered once: with the others that arrive in the same frame. */
  private readonly known = new WeakSet<object>();
  private key = FIRST_KEY;
  private nextId = 0;
  private buffer?: GPUBuffer;
  private stale = false;
  /** The table's buffer changed. */
  version = 0;

  static supported(rays: RayScene) { return !!rays.chunks; }

  constructor(device: GPUDevice, rays: RayScene) {
    this.device = device;
    this.rays = rays;
  }

  /** Decide which of the frame's meshes the chunks stand for. `maskOf` is the instance mask a mesh would have. */
  arrange(visible: readonly Traced[], maskOf: (entry: Traced) => number) {
    for (const g of this.groups) {
      g.seen = 0;
      g.placed = false;
    }
    let fresh: Map<string, Traced[]> | undefined;
    for (const entry of visible) {
      const { o } = entry;
      const m = this.members.get(o);
      if (m) {
        if (this.same(m, entry) && maskOf(entry) === m.group.mask) this.follow(m.group, o.matrixWorld);
        continue;
      }
      if (this.known.has(o)) continue;
      this.known.add(o);
      const mask = this.eligible(entry) ? maskOf(entry) : 0;
      if (!mask) continue;
      const key = mask + " " + o.matrixWorld.elements.join(" ");
      fresh ??= new Map();
      const list = fresh.get(key);
      if (list) list.push(entry);
      else fresh.set(key, [entry]);
    }
    // One member that moved away, changed or left takes the group with it. They go back to structures of their own.
    const kept = this.groups.filter(g => g.seen === g.meshes.length || void this.dissolve(g));
    if (kept.length !== this.groups.length) this.groups = kept;
    if (fresh) for (const list of fresh.values()) this.form(list, maskOf(list[0]));
    if (this.stale) this.upload();
  }

  /** The number of a mesh that the chunks trace. */
  member(o: THREE.Object3D) { return this.members.get(o)?.id; }
  get count() { return this.nextId; }

  /** Put the chunks among the frame's instances. */
  submit(place: (slot: number, chunk: number) => void) {
    let number = 0;
    for (const g of this.groups) {
      for (const c of g.chunks) {
        if (g.dirty) {
          c.slot = this.rays.add(c.key, c.buffer, c.vertices, 0, null, 0, 0, 0, g.mask, g.world.elements);
        } else this.rays.retain!(c.slot);
        place(c.slot, number++);
      }
    }
    return number;
  }

  /** After the scene's build has been encoded. A structure keeps nothing of the positions it was made from. */
  built() {
    for (const g of this.groups) g.dirty = false;
    for (const c of this.fresh) c.buffer.destroy();
    this.fresh.length = 0;
  }
  private readonly fresh: Chunk[] = [];

  /** Two words for each chunk, the first origin and the first member. Then the origins. */
  get table() { return this.buffer; }

  private eligible({ o, geometry, mask, solid, parts, deformed, sections, owner }: Traced) {
    if (!mask || !solid || deformed || sections || owner !== o || parts.length !== 1 || parts[0].vertex) return false;
    if ((o as THREE.InstancedMesh).isInstancedMesh || (o as THREE.SkinnedMesh).isSkinnedMesh || geometry !== o.geometry) return false;
    // Its raster needs the instance a ray meets, to leave its own coarse cut.
    if ((geometry as { isVirtualGeometry?: boolean }).isVirtualGeometry) return false;
    const p = geometry.getAttribute("position") as THREE.BufferAttribute, index = geometry.index;
    const { start, count: limit } = geometry.drawRange, count = index?.count ?? p.count;
    const det = o.matrixWorld.determinant();
    return p.isBufferAttribute && p.itemSize === 3 && p.array instanceof Float32Array && p.array.length >= p.count * 3 &&
      p.usage === THREE.StaticDrawUsage && (!index || index.usage === THREE.StaticDrawUsage) &&
      (!index || index.array instanceof Uint16Array || index.array instanceof Uint32Array) &&
      count % 3 === 0 && count > 0 && count / 3 <= MAX_TRIANGLES && !start && limit >= count && Number.isFinite(det) && det !== 0;
  }

  private same(m: Member, { geometry, solid, deformed }: Traced) {
    const { index } = geometry;
    return !!solid && !deformed && m.geometry === geometry && m.position === geometry.getAttribute("position") &&
      m.version === m.position.version && m.index === index && m.indexVersion === (index?.version ?? 0);
  }

  // A car's parts move together: its chunks take the new place.
  private follow(g: Group, world: THREE.Matrix4) {
    if (!g.placed) {
      g.placed = true;
      if (!g.world.equals(world)) {
        const det = world.determinant();
        if (!Number.isFinite(det) || det === 0) return;
        g.world.copy(world);
        g.dirty = true;
      }
    } else if (!g.world.equals(world)) return;
    g.seen++;
  }

  private form(list: Traced[], mask: number) {
    let triangles = 0;
    for (const { geometry: g } of list) triangles += (g.index?.count ?? g.getAttribute("position").count) / 3;
    const { chunks: split } = this.rays;
    if (!split || list.length < 2 || triangles < MIN_TRIANGLES || this.nextId + list.length > MAX_MESHES) return;
    const group: Group = {
      world: list[0].o.matrixWorld.clone(), mask, meshes: [], chunks: [], first: this.nextId, seen: 0, placed: true, dirty: true,
    };
    try {
      for (const { o, geometry } of list) {
        const position = geometry.getAttribute("position") as THREE.BufferAttribute, { index } = geometry;
        const used = index && index.array.length !== index.count ? index.array.subarray(0, index.count) : index?.array;
        if (!split.add((position.array as Float32Array).subarray(0, position.count * 3), (used as Uint32Array) ?? null)) continue;
        this.members.set(o, {
          group, id: this.nextId++, geometry, position, version: position.version, index, indexVersion: index?.version ?? 0,
        });
        group.meshes.push(o);
      }
      const n = split.sort(CHUNK_TRIANGLES);
      for (let i = 0; i < n; i++) {
        const size = split.size(i);
        const buffer = this.device.createBuffer({
          label: "ThreeRT ray chunk", size: size * 36, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, mappedAtCreation: true,
        });
        const origins = new Uint32Array(size);
        split.take(i, new Float32Array(buffer.getMappedRange()), origins);
        buffer.unmap();
        const chunk = { key: this.key++, buffer, vertices: size * 3, origins, slot: -1 };
        group.chunks.push(chunk);
        this.fresh.push(chunk);
      }
    } finally {
      split.end();
    }
    this.groups.push(group);
    this.stale = true;
  }

  /** A view that cannot use chunks gives every mesh its own structure again. */
  suspend() {
    for (const g of this.groups) this.dissolve(g);
    this.groups.length = 0;
  }

  private dissolve(g: Group) {
    for (const o of g.meshes) this.members.delete(o);
    this.stale = true;
  }

  private upload() {
    this.stale = false;
    this.version++;
    this.buffer?.destroy();
    this.buffer = undefined;
    const chunks = this.groups.flatMap(g => g.chunks.map(c => ({ first: g.first, origins: c.origins })));
    if (!chunks.length) return;
    let at = chunks.length * 2;
    const words = chunks.reduce((sum, c) => sum + c.origins.length, at);
    const buffer = this.device.createBuffer({
      label: "ThreeRT ray chunk origins", size: Math.max(16, words * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      mappedAtCreation: true,
    });
    const table = new Uint32Array(buffer.getMappedRange());
    chunks.forEach(({ first, origins }, i) => {
      table[2 * i] = at;
      table[2 * i + 1] = first;
      table.set(origins, at);
      at += origins.length;
    });
    buffer.unmap();
    this.buffer = buffer;
  }

  dispose() {
    this.built();
    this.buffer?.destroy();
    this.buffer = undefined;
    this.groups = [];
    this.members.clear();
  }
}
