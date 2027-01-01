// Objects that are one draw. Each has a row in a buffer with its place, its color and the other numbers of its material, and a
// view draws those rows that are in it.
import * as T from "three/webgpu";
import { attribute, Fn, materialColor, materialEmissive, materialMetalness, materialRoughness, normalGeometry, normalLocal, positionGeometry, storage, varying, vec3, vec4 } from "three/tsl";
import type { Pose, Poses } from "./poses.ts";
import type { Look } from "./rules.ts";

/** A row has so many numbers: three lines of a matrix (or where its bones begin), and two for the material. */
const ROW = 20;
/** What is compared of an object in each frame: 12 numbers of its matrix. */
const SEEN = 12;

/** What is known of a mesh of the application. */
export class Member {
  readonly mesh: T.Mesh;
  geometry?: T.BufferGeometry;
  material?: T.Material | T.Material[];
  look?: Look;
  flags = -1;
  layers = 0;
  order = 0;
  batch?: Batch;
  slot = -1;
  pose?: Pose;
  skeleton?: T.Skeleton;
  /** Its matrix is one that a batch cannot draw. */
  odd = false;
  /** Frames: when it was last in the scene, last written, and last moved. */
  seen = -1;
  wrote = -1;
  moved = -1000;
  constructor(mesh: T.Mesh) { this.mesh = mesh; }
}

/** The draw of one view. */
interface View { mesh: T.Mesh; rows: T.InstancedBufferAttribute; list: Uint32Array; count: number; used: number; geometry: T.InstancedBufferGeometry }

export class Batch {
  readonly key: string;
  readonly geometry: T.BufferGeometry;
  readonly look: Look;
  readonly skinned: boolean;
  readonly cast: boolean;
  readonly receive: boolean;
  readonly layers: number;
  readonly order: number;
  /** Those that are in the scene and visible. */
  live: Member[] = [];
  /** All that have a row, by its number. */
  readonly members: (Member | undefined)[] = [];
  made = false;
  /** The last frame with one of its objects in the scene. Too few for a batch have no row in it, but it is theirs. */
  used = 0;
  private readonly free: number[] = [];
  private capacity = 0;
  private attribute!: T.StorageBufferAttribute;
  private seen!: Float64Array;
  /** The balls around the objects in the world. */
  spheres!: Float64Array;
  private material!: T.NodeMaterial;
  private views = new Map<T.Camera, View>();
  private buffer = 0;

  constructor(key: string, of: Member) {
    const { mesh } = of;
    this.key = key;
    this.geometry = mesh.geometry;
    this.look = of.look!;
    this.skinned = (mesh as T.SkinnedMesh).isSkinnedMesh === true;
    this.cast = mesh.castShadow;
    this.receive = mesh.receiveShadow;
    this.layers = mesh.layers.mask;
    this.order = mesh.renderOrder;
  }

  leave(member: Member) {
    if (member.slot >= 0) { this.members[member.slot] = undefined; this.free.push(member.slot); }
    member.slot = -1;
    member.batch = undefined;
  }

  /** Writes what changed since the last frame. */
  update(frame: number, poses: Poses) {
    const { live } = this;
    const needed = this.members.length - this.free.length + live.reduce((n, m) => n + (m.slot < 0 ? 1 : 0), 0);
    if (needed > this.capacity) this.grow(needed);
    if (!this.made || (this.skinned && this.buffer !== poses.buffer)) this.make(poses);
    const out = this.attribute.array as Float32Array, { seen, spheres, skinned } = this;
    let low = Infinity, high = -1;
    for (let i = 0; i < live.length; i++) {
      const m = live[i], fresh = m.slot < 0;
      if (fresh) { m.slot = this.free.pop() ?? this.members.length; this.members[m.slot] = m; }
      const e = m.mesh.matrixWorld.elements, s = m.slot * SEEN, r = m.slot * ROW;
      if (fresh || seen[s] !== e[0] || seen[s + 1] !== e[1] || seen[s + 2] !== e[2] || seen[s + 3] !== e[4] || seen[s + 4] !== e[5] || seen[s + 5] !== e[6] ||
        seen[s + 6] !== e[8] || seen[s + 7] !== e[9] || seen[s + 8] !== e[10] || seen[s + 9] !== e[12] || seen[s + 10] !== e[13] || seen[s + 11] !== e[14]) {
        seen[s] = e[0]; seen[s + 1] = e[1]; seen[s + 2] = e[2]; seen[s + 3] = e[4]; seen[s + 4] = e[5]; seen[s + 5] = e[6];
        seen[s + 6] = e[8]; seen[s + 7] = e[9]; seen[s + 8] = e[10]; seen[s + 9] = e[12]; seen[s + 10] = e[13]; seen[s + 11] = e[14];
        // The first place of an object is no movement.
        if (!fresh) m.moved = frame;
        this.place(m, e);
        if (skinned) out[r] = m.pose!.first;
        else for (let k = 0; k < 3; k++) { out[r + k * 4] = e[k]; out[r + k * 4 + 1] = e[k + 4]; out[r + k * 4 + 2] = e[k + 8]; out[r + k * 4 + 3] = e[k + 12]; }
        m.wrote = -1;
      }
      const look = m.look!;
      if (m.wrote < 0 || look.changed > m.wrote) {
        out.set(look.values, r + 12);
        m.wrote = frame;
        if (r < low) low = r;
        if (r > high) high = r;
      }
      if (skinned) { m.moved = frame; poses.use(m.pose!, frame); }
      if (spheres[m.slot * 4 + 3] === Infinity !== !m.mesh.frustumCulled) this.place(m, e);
    }
    if (high < 0) return;
    this.attribute.addUpdateRange(low, high + ROW - low);
    this.attribute.needsUpdate = true;
  }

  private place(m: Member, e: number[]) {
    const mesh = m.mesh as T.SkinnedMesh, g = mesh.geometry, at = m.slot * 4, out = this.spheres;
    // As three.js has it: a skinned mesh has one of its own, made from the first pose.
    if (this.skinned) { if (!mesh.boundingSphere) mesh.computeBoundingSphere(); }
    else if (!g.boundingSphere) g.computeBoundingSphere();
    const { center: c, radius } = (this.skinned ? mesh : g).boundingSphere!;
    const a = e[0] * e[0] + e[1] * e[1] + e[2] * e[2], b = e[4] * e[4] + e[5] * e[5] + e[6] * e[6], d = e[8] * e[8] + e[9] * e[9] + e[10] * e[10];
    out[at] = e[0] * c.x + e[4] * c.y + e[8] * c.z + e[12];
    out[at + 1] = e[1] * c.x + e[5] * c.y + e[9] * c.z + e[13];
    out[at + 2] = e[2] * c.x + e[6] * c.y + e[10] * c.z + e[14];
    out[at + 3] = mesh.frustumCulled ? radius * Math.sqrt(Math.max(a, b, d)) : Infinity;
    if (this.skinned) return;
    // The shader turns normals by the lengths of the axes, which is right while they stand on each other. A mirrored object
    // needs its triangles the other way round.
    const ab = e[0] * e[4] + e[1] * e[5] + e[2] * e[6], ad = e[0] * e[8] + e[1] * e[9] + e[2] * e[10], bd = e[4] * e[8] + e[5] * e[9] + e[6] * e[10];
    const turn = e[0] * (e[5] * e[10] - e[6] * e[9]) - e[4] * (e[1] * e[10] - e[2] * e[9]) + e[8] * (e[1] * e[6] - e[2] * e[5]);
    m.odd = !(turn > 0) || ab * ab > 1e-8 * a * b || ad * ad > 1e-8 * a * d || bd * bd > 1e-8 * b * d;
  }

  private grow(needed: number) {
    const capacity = Math.max(8, Math.ceil(needed * 1.5)), { attribute: old, seen, spheres } = this;
    this.capacity = capacity;
    this.attribute = new T.StorageBufferAttribute(new Float32Array(capacity * ROW), 4);
    this.seen = new Float64Array(capacity * SEEN);
    this.spheres = new Float64Array(capacity * 4);
    if (old) { this.attribute.array.set(old.array); this.seen.set(seen); this.spheres.set(spheres); }
    this.made = false;
  }

  private make(poses: Poses) {
    this.views.clear();
    this.material?.dispose();
    const material = this.material = this.look.shared(), rows = storage(this.attribute, "vec4").toReadOnly();
    const row = attribute("batchRow", "uint").mul(ROW / 4), line = (i: number) => rows.element(row.add(i));
    if (this.skinned) {
      this.buffer = poses.buffer;
      const bones = poses.node;
      material.positionNode = Fn(() => {
        const index = attribute("skinIndex", "uvec4"), weight = attribute("skinWeight", "vec4"), first = line(0).x.toUint().toVar();
        const sum = (k: number) => {
          const at = (c: "x" | "y" | "z" | "w") => bones.element(first.add(index[c].mul(3)).add(k)).mul(weight[c]);
          return at("x").add(at("y")).add(at("z")).add(at("w")).toVar();
        };
        const a = sum(0), b = sum(1), c = sum(2), p = vec4(positionGeometry, 1), n = normalGeometry;
        normalLocal.assign(vec3(a.xyz.dot(n), b.xyz.dot(n), c.xyz.dot(n)).normalize());
        return vec3(a.dot(p), b.dot(p), c.dot(p));
      })();
    } else
      material.positionNode = Fn(() => {
        const a = line(0).toVar(), b = line(1).toVar(), c = line(2).toVar(), p = vec4(positionGeometry, 1);
        const n = normalGeometry.div(a.xyz.mul(a.xyz).add(b.xyz.mul(b.xyz)).add(c.xyz.mul(c.xyz)));
        normalLocal.assign(vec3(a.xyz.dot(n), b.xyz.dot(n), c.xyz.dot(n)));
        return vec3(a.dot(p), b.dot(p), c.dot(p));
      })();
    const one = varying(line(3)).setInterpolation(T.InterpolationSamplingType.FLAT), two = varying(line(4)).setInterpolation(T.InterpolationSamplingType.FLAT);
    const m = material as T.MeshStandardNodeMaterial;
    m.colorNode = materialColor.mul(vec4(one.xyz, 1));
    if (m.emissive) m.emissiveNode = materialEmissive.mul(two.yzw);
    if ("roughness" in this.look.material) { m.roughnessNode = materialRoughness.mul(one.w); m.metalnessNode = materialMetalness.mul(two.x); }
    this.made = true;
  }

  /** The draw for this camera of those that it can see, or of those that `pick` says. Undefined: of none. */
  draw(camera: T.Camera, planes: Float64Array, frame: number, pick?: (m: Member) => boolean): T.Mesh | undefined {
    let view = this.views.get(camera);
    if (!view) this.views.set(camera, view = this.view());
    view.used = frame;
    const { live, spheres } = this, { list } = view;
    let n = 0, changed = false;
    next: for (let i = 0; i < live.length; i++) {
      const m = live[i];
      if (m.odd || (pick && !pick(m))) continue;
      const at = m.slot * 4, x = spheres[at], y = spheres[at + 1], z = spheres[at + 2], r = -spheres[at + 3];
      for (let p = 0; p < 24; p += 4) if (planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3] < r) continue next;
      if (list[n] !== m.slot) { list[n] = m.slot; changed = true; }
      n++;
    }
    if (changed) { view.rows.clearUpdateRanges(); view.rows.addUpdateRange(0, n); view.rows.needsUpdate = true; }
    view.count = view.geometry.instanceCount = n;
    return n ? view.mesh : undefined;
  }

  private view(): View {
    const geometry = new T.InstancedBufferGeometry(), { geometry: from } = this, list = new Uint32Array(this.capacity).fill(0xffffffff);
    geometry.index = from.index;
    Object.assign(geometry.attributes, from.attributes);
    geometry.drawRange = from.drawRange;
    geometry.boundingSphere = from.boundingSphere ?? new T.Sphere();
    const rows = new T.InstancedBufferAttribute(list, 1);
    geometry.setAttribute("batchRow", rows);
    const mesh = new T.Mesh(geometry, this.material);
    mesh.name = "Batch";
    mesh.castShadow = this.cast;
    mesh.receiveShadow = this.receive;
    mesh.layers.mask = this.layers;
    mesh.renderOrder = this.order;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = mesh.matrixWorldAutoUpdate = false;
    return { mesh, rows, list, count: 0, used: 0, geometry };
  }

  /** How many a view has, for the numbers that an application can show. */
  shown(camera: T.Camera) { return this.views.get(camera)?.count ?? 0; }

  /** Forgets objects and views that have been gone since. True if nobody is left. */
  sweep(before: number) {
    for (const m of this.members) if (m && m.seen < before) this.leave(m);
    for (const [camera, view] of this.views) if (view.used < before) this.views.delete(camera);
    return this.used < before && this.members.length === this.free.length;
  }

  dispose() {
    this.material?.dispose();
    this.views.clear();
  }
}
