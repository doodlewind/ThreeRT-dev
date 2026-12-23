// Skinned meshes and morph targets of scene code's own geometry, as three.js r188 has them (`Bone`, `Skeleton`,
// `SkinnedMesh`; `Mesh.morphTargetInfluences` over `BufferGeometry.morphAttributes`): its objects/Bone.js, Skeleton.js
// and SkinnedMesh.js ported to this package's classes (MIT licence, https://github.com/mrdoob/three.js).
//
// A renderer that traces rays has no vertex shader to deform a mesh in: the scene binding deforms it here, on the CPU
// (`Deformed`), into a geometry of its own that it sends again when a bone or a weight changed. That is for geometry
// scene code builds; a glTF model's skins and targets are the engine's (`GLTFModel`: skinned on the GPU).
import { Box3, MathUtils, Matrix4, Sphere, Vector3 } from "./math.ts";
import { BufferAttribute, BufferGeometry } from "./geometry.ts";
import { Mesh, Object3D, type MeshStandardMaterial } from "./core.ts";

export const AttachedBindMode = "attached";
export const DetachedBindMode = "detached";

/** three.js Bone: an object a skeleton poses a mesh by. */
export class Bone extends Object3D {
  readonly isBone = true;
  override type = "Bone";
}

const _offsetMatrix = new Matrix4();
const _identityMatrix = new Matrix4();

/** three.js Skeleton: bones, and the inverse of each one's world transform where the mesh was bound to it. */
export class Skeleton {
  uuid = MathUtils.generateUUID();
  bones: Object3D[];
  boneInverses: Matrix4[];
  /** Each bone's world transform times its inverse (`update`), 16 numbers a bone. */
  boneMatrices: Float32Array = new Float32Array(0);
  previousBoneMatrices: Float32Array | null = null;
  /** three.js keeps the matrices in a texture for its vertex shader; nothing reads one here. */
  boneTexture: null = null;
  previousBoneTexture: null = null;
  constructor(bones: Object3D[] = [], boneInverses: Matrix4[] = []) {
    this.bones = bones.slice(0);
    this.boneInverses = boneInverses;
    this.init();
  }
  init(): void {
    const bones = this.bones;
    this.boneMatrices = new Float32Array(bones.length * 16);
    if (this.boneInverses.length === 0) {
      this.calculateInverses();
    } else if (bones.length !== this.boneInverses.length) {
      console.warn("Skeleton: Number of inverse bone matrices does not match amount of bones.");
      this.boneInverses = [];
      for (let i = 0, il = this.bones.length; i < il; i++) this.boneInverses.push(new Matrix4());
    }
  }
  calculateInverses(): void {
    this.boneInverses.length = 0;
    for (let i = 0, il = this.bones.length; i < il; i++) {
      const inverse = new Matrix4();
      if (this.bones[i]) inverse.copy(this.bones[i]!.matrixWorld).invert();
      this.boneInverses.push(inverse);
    }
  }
  /** The bones back where the mesh was bound to them. */
  pose(): void {
    for (let i = 0, il = this.bones.length; i < il; i++) {
      const bone = this.bones[i];
      if (bone) bone.matrixWorld.copy(this.boneInverses[i]!).invert();
    }
    for (let i = 0, il = this.bones.length; i < il; i++) {
      const bone = this.bones[i];
      if (!bone) continue;
      if (bone.parent && (bone.parent as { isBone?: boolean }).isBone) {
        bone.matrix.copy(bone.parent.matrixWorld).invert();
        bone.matrix.multiply(bone.matrixWorld);
      } else {
        bone.matrix.copy(bone.matrixWorld);
      }
      bone.matrix.decompose(bone.position, bone.quaternion, bone.scale);
    }
  }
  update(): void {
    const { bones, boneInverses, boneMatrices } = this;
    for (let i = 0, il = bones.length; i < il; i++) {
      const matrix = bones[i] ? bones[i]!.matrixWorld : _identityMatrix;
      _offsetMatrix.multiplyMatrices(matrix, boneInverses[i]!);
      _offsetMatrix.toArray(boneMatrices, i * 16);
    }
  }
  clone(): Skeleton {
    return new Skeleton(this.bones, this.boneInverses);
  }
  /** three.js API: there is no bone texture to make here. */
  computeBoneTexture(): this {
    return this;
  }
  getBoneByName(name: string): Object3D | undefined {
    for (let i = 0, il = this.bones.length; i < il; i++) {
      const bone = this.bones[i]!;
      if (bone.name === name) return bone;
    }
    return undefined;
  }
  dispose(): void {}
}

const _vertex = new Vector3();
const _base = new Vector3();
const _placed = new Vector3();

/** three.js SkinnedMesh: a mesh whose vertices follow the bones of a skeleton (`skinIndex` / `skinWeight` attributes). */
export class SkinnedMesh extends Mesh {
  readonly isSkinnedMesh = true;
  override type = "SkinnedMesh";
  bindMode: typeof AttachedBindMode | typeof DetachedBindMode = AttachedBindMode;
  bindMatrix = new Matrix4();
  bindMatrixInverse = new Matrix4();
  boundingBox: Box3 | null = null;
  boundingSphere: Sphere | null = null;
  /** Set by `bind`. */
  declare skeleton: Skeleton;
  constructor(geometry: BufferGeometry, material?: MeshStandardMaterial | MeshStandardMaterial[]) {
    super(geometry, material);
  }
  computeBoundingBox(): void {
    const box = (this.boundingBox ??= new Box3()).makeEmpty();
    const n = this.geometry.getAttribute("position")?.count ?? 0;
    for (let i = 0; i < n; i++) box.expandByPoint(this.getVertexPosition(i, _vertex));
  }
  computeBoundingSphere(): void {
    const n = this.geometry.getAttribute("position")?.count ?? 0;
    const points = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      this.getVertexPosition(i, _vertex);
      points.set([_vertex.x, _vertex.y, _vertex.z], i * 3);
    }
    this.boundingSphere = (this.boundingSphere ?? new Sphere()).setFromArray(points);
  }
  override copy(source: Object3D, recursive = true): this {
    super.copy(source, recursive);
    if (source instanceof SkinnedMesh) {
      this.bindMode = source.bindMode;
      this.bindMatrix.copy(source.bindMatrix);
      this.bindMatrixInverse.copy(source.bindMatrixInverse);
      this.skeleton = source.skeleton;
      this.boundingBox = source.boundingBox?.clone() ?? null;
      this.boundingSphere = source.boundingSphere?.clone() ?? null;
    }
    return this;
  }
  /** Vertex `index` where its morph targets and its bones put it, in the mesh's own space. */
  override getVertexPosition(index: number, target: Vector3): Vector3 {
    super.getVertexPosition(index, target);
    this.applyBoneTransform(index, target);
    return target;
  }
  bind(skeleton: Skeleton, bindMatrix?: Matrix4): void {
    this.skeleton = skeleton;
    if (bindMatrix === undefined) {
      this.updateMatrixWorld();
      this.skeleton.calculateInverses();
      bindMatrix = this.matrixWorld;
    }
    this.bindMatrix.copy(bindMatrix);
    this.bindMatrixInverse.copy(bindMatrix).invert();
  }
  pose(): void {
    this.skeleton.pose();
  }
  normalizeSkinWeights(): void {
    const skinWeight = this.geometry.attributes.skinWeight!;
    for (let i = 0, l = skinWeight.count; i < l; i++) {
      const w = [0, 1, 2, 3].map((k) => skinWeight.getComponent(i, k));
      const scale = 1.0 / (Math.abs(w[0]!) + Math.abs(w[1]!) + Math.abs(w[2]!) + Math.abs(w[3]!));
      // (No weight at all: do something reasonable.)
      const v = scale !== Infinity ? w.map((x) => x * scale) : [1, 0, 0, 0];
      for (let k = 0; k < 4; k++) skinWeight.setComponent(i, k, v[k]!);
    }
  }
  override updateMatrixWorld(): void {
    super.updateMatrixWorld();
    this.updateBindInverse();
  }
  /** The bind matrix's inverse as the bind mode has it: the mesh's own world transform's while attached. */
  private updateBindInverse(): void {
    if (this.bindMode === AttachedBindMode) this.bindMatrixInverse.copy(this.matrixWorld).invert();
    else if (this.bindMode === DetachedBindMode) this.bindMatrixInverse.copy(this.bindMatrix).invert();
    else console.warn("SkinnedMesh: Unrecognized bindMode: " + this.bindMode);
  }
  /** A position of vertex `index` (in the mesh's space) moved by the bones that hold the vertex. */
  applyBoneTransform(index: number, target: Vector3): Vector3 {
    const { skeleton, geometry } = this;
    const skinIndex = geometry.attributes.skinIndex!, skinWeight = geometry.attributes.skinWeight!;
    _base.copy(target).applyMatrix4(this.bindMatrix);
    target.set(0, 0, 0);
    for (let i = 0; i < 4; i++) {
      const weight = skinWeight.getComponent(index, i);
      if (weight !== 0) {
        const boneIndex = skinIndex.getComponent(index, i);
        _placed.copy(_base).applyMatrix4(skeleton.boneInverses[boneIndex]!).applyMatrix4(skeleton.bones[boneIndex]!.matrixWorld);
        target.addScaledVector(_placed, weight);
      }
    }
    return target.applyMatrix4(this.bindMatrixInverse);
  }
}

/** Whether a mesh is drawn deformed: skinned by a skeleton, or with morph targets. */
export function deforms(o: Mesh): boolean {
  return (o.morphTargetInfluences !== undefined && (o.geometry.morphTargets?.position?.length ?? 0) > 0) || skinnedBy(o) !== null;
}

/** The mesh as a skinned one, where it is one that a skeleton holds. */
function skinnedBy(o: Mesh): SkinnedMesh | null {
  const g = o.geometry;
  return o instanceof SkinnedMesh && o.skeleton !== undefined && g.attributes.skinIndex !== undefined && g.attributes.skinWeight !== undefined ? o : null;
}

/**
 * A deforming mesh's geometry as it is drawn: its own with the morph targets added by their influences (three.js's
 * morph: relative targets are added, absolute ones by their difference from the vertex) and then every vertex placed
 * by its bones (three.js's skinning: the bind matrix, the bones' matrices by the vertex's weights, the bind matrix's
 * inverse; a normal by the same matrices). `update` deforms again where something it is made of changed.
 */
export class Deformed {
  readonly geometry = new BufferGeometry();
  /** What the geometry was last made of: the source's version, the influences, the bones' and the bind matrices. */
  private key: number[] = [];
  update(o: Mesh): boolean {
    const g = o.geometry;
    const skinned = skinnedBy(o);
    const influences = o.morphTargetInfluences ?? [];
    const key: number[] = [g.version, influences.length, ...influences];
    if (skinned) {
      // (The bones where they are now, and the mesh: its bind matrix's inverse follows it while attached.)
      skinned.updateWorldMatrix(true, false);
      skinned.bindMatrixInverse.copy(skinned.bindMode === AttachedBindMode ? skinned.matrixWorld : skinned.bindMatrix).invert();
      for (const b of skinned.skeleton.bones) b?.updateWorldMatrix(true, false);
      skinned.skeleton.update();
      for (const m of [skinned.skeleton.boneMatrices, skinned.bindMatrix.elements, skinned.bindMatrixInverse.elements]) for (let i = 0; i < m.length; i++) key.push(m[i]!);
    }
    if (key.length === this.key.length && key.every((v, i) => v === this.key[i])) return false;
    const fresh = this.key[0] !== g.version;
    this.key = key;
    const out = this.geometry;
    if (fresh) {
      // What does not deform is the source's: its UVs, colours, index and groups.
      out.attributes = {};
      for (const name of ["uv", "color"]) if (g.attributes[name]) out.setAttribute(name, g.attributes[name]!);
      out.index = g.index;
      out.groups = g.groups.map((x) => ({ ...x }));
    }
    const n = g.vertexCount;
    const pos = Float32Array.from(g.positions), nrm = g.normals.length === n * 3 ? Float32Array.from(g.normals) : null;
    morph(g, influences, "position", pos, g.positions);
    if (nrm) morph(g, influences, "normal", nrm, g.normals);
    if (skinned) skin(skinned, pos, nrm);
    out.positions = pos;
    if (nrm) out.normals = nrm;
    out.changed();
    out.needsUpdate = true;
    return true;
  }
}

function morph(g: BufferGeometry, influences: number[], what: "position" | "normal", out: Float32Array, base: Float32Array): void {
  const targets = g.morphTargets?.[what];
  if (!targets) return;
  for (let m = 0; m < targets.length && m < influences.length; m++) {
    const w = influences[m]!, t = targets[m]!;
    if (!w) continue;
    const n = Math.min(out.length, t.count * 3);
    if (g.morphTargetsRelative) for (let i = 0; i < n; i++) out[i]! += t.getComponent((i / 3) | 0, i % 3) * w;
    else for (let i = 0; i < n; i++) out[i]! += (t.getComponent((i / 3) | 0, i % 3) - base[i]!) * w;
  }
}

function skin(mesh: SkinnedMesh, pos: Float32Array, nrm: Float32Array | null): void {
  const g = mesh.geometry;
  const skinIndex = g.attributes.skinIndex as BufferAttribute, skinWeight = g.attributes.skinWeight as BufferAttribute;
  const bones = mesh.skeleton.boneMatrices, bind = mesh.bindMatrix.elements, inv = mesh.bindMatrixInverse.elements;
  const m = new Float64Array(12), s = new Float64Array(12);
  const count = Math.min(pos.length / 3, skinIndex.count, skinWeight.count);
  // (Column-major 4 x 4 matrices; `m` and `s`: the three rows of an affine one.)
  const rows = (e: ArrayLike<number>, o: number, w: number) => {
    for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) s[r * 4 + c]! += e[o + c * 4 + r]! * w;
  };
  for (let v = 0; v < count; v++) {
    s.fill(0);
    for (let i = 0; i < 4; i++) {
      const w = skinWeight.getComponent(v, i);
      if (w !== 0) rows(bones, skinIndex.getComponent(v, i) * 16, w);
    }
    // skin = bindInverse x (the bones' matrices by the weights) x bind
    mul(s, bind, m);
    mulLeft(inv, m, s);
    const o = v * 3, x = pos[o]!, y = pos[o + 1]!, z = pos[o + 2]!;
    pos[o] = s[0]! * x + s[1]! * y + s[2]! * z + s[3]!;
    pos[o + 1] = s[4]! * x + s[5]! * y + s[6]! * z + s[7]!;
    pos[o + 2] = s[8]! * x + s[9]! * y + s[10]! * z + s[11]!;
    if (nrm) {
      const a = nrm[o]!, b = nrm[o + 1]!, c = nrm[o + 2]!;
      const nx = s[0]! * a + s[1]! * b + s[2]! * c, ny = s[4]! * a + s[5]! * b + s[6]! * c, nz = s[8]! * a + s[9]! * b + s[10]! * c;
      const l = Math.hypot(nx, ny, nz) || 1;
      nrm[o] = nx / l;
      nrm[o + 1] = ny / l;
      nrm[o + 2] = nz / l;
    }
  }
}

/** `out` = the affine rows `a` times the column-major matrix `b` (an affine one). */
function mul(a: Float64Array, b: ArrayLike<number>, out: Float64Array): void {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) out[r * 4 + c] = a[r * 4]! * b[c * 4]! + a[r * 4 + 1]! * b[c * 4 + 1]! + a[r * 4 + 2]! * b[c * 4 + 2]! + (c === 3 ? a[r * 4 + 3]! : 0);
  }
}

/** `out` = the column-major matrix `a` (an affine one) times the affine rows `b`. */
function mulLeft(a: ArrayLike<number>, b: Float64Array, out: Float64Array): void {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) out[r * 4 + c] = a[r]! * b[c]! + a[4 + r]! * b[4 + c]! + a[8 + r]! * b[8 + c]! + (c === 3 ? a[12 + r]! : 0);
  }
}
