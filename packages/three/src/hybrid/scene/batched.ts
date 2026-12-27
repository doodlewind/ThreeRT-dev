// A BatchedMesh keeps many shapes in one geometry, and a matrix, a colour and one of the shapes for each of its objects.
// The renderer sorts and culls the objects for every camera. Rays need all of them, wherever the camera looks, under
// numbers that stay. To them a batch is an InstancedMesh that is never drawn: every object is the copy of its number,
// one that is hidden or deleted has no size, and each copy has the part of the geometry that is its shape.
import * as THREE from "three/webgpu";
import type { OwnShape } from "../view/motion.ts";
import { sectionFlags, type DrawSection } from "./sections.ts";

type Info = { visible: boolean; active: boolean; geometryIndex: number };
/** What r188 keeps of a batch. It has no number for a change of an object's shape or of which objects there are. */
type Batched = THREE.BatchedMesh & {
  _instanceInfo: Info[];
  _geometryInfo: {
    start: number; count: number; vertexStart: number; vertexCount: number; active: boolean;
    boundingSphere: THREE.Sphere | null;
  }[];
  _matricesTexture: THREE.DataTexture;
  _colorsTexture: THREE.DataTexture | null;
};

export const isBatched = (o: THREE.Object3D): o is THREE.BatchedMesh => (o as THREE.BatchedMesh).isBatchedMesh === true;

/** A part of the geometry. */
export interface Shape {
  /** The part that rays meet. It can lie elsewhere in a copy of the indices. */
  start: number;
  count: number;
  /** The versions of the vertices and of the indices at the last change within this part. */
  positions: number;
  indices: number;
  sections?: Uint32Array;
  sphere: THREE.Sphere;
}

type Range = { start: number; count: number };
/** `form`: another number whenever its triangles have other corners or lie elsewhere. */
type Entry = Shape & { from: number; first: number; size: number; form: number; edited: boolean };

/** The parts of an attribute that were written since the last look. */
class Writes {
  private attribute?: THREE.BufferAttribute;
  private version = 0;
  private ranges = 0;
  private last?: Range;
  /** Another attribute. */
  replaced = false;
  changed = false;
  readonly list: Range[] = [];

  look(attribute: THREE.BufferAttribute | null) {
    this.list.length = 0;
    this.replaced = this.attribute !== (attribute ?? undefined);
    this.changed = !!attribute && attribute.version !== this.version;
    this.attribute = attribute ?? undefined;
    if (!attribute || !(this.replaced || this.changed)) return;
    // An upload takes the ranges away, but the first one of an attribute leaves them.
    const { updateRanges: ranges, version } = attribute, known = this.ranges && ranges[this.ranges - 1] === this.last;
    for (let i = known ? this.ranges : 0; i < ranges.length; i++) this.list.push(ranges[i]);
    this.version = version;
    this.ranges = ranges.length;
    this.last = ranges[ranges.length - 1];
  }

  in(first: number, end: number) {
    return this.replaced || this.list.some(r => r.start < end && r.start + r.count > first);
  }
}

/** The colours of the objects. An InstancedMesh has no place for how opaque each copy is. */
export class ObjectColors extends THREE.InstancedBufferAttribute {
  readonly alphas: Float32Array;

  constructor(count: number, before?: ObjectColors) {
    super(new Float32Array(count * 3), 3);
    this.alphas = new Float32Array(count).fill(1);
    if (before) this.alphas.set(before.alphas);
  }
}

/** Where each object has vertices and triangles of its own, for a program that can give it another form than the others.
 * A hidden object keeps its place. */
export class ObjectLayout {
  /** For each object its first vertex, and the one that it is in the batch. */
  blocks = new Uint32Array(0);
  /** For each object its first corner. */
  starts = new Uint32Array(0);
  vertices = 0;
  corners = 0;
  /** Another number after every change. */
  version = 0;
  readonly parts: (Entry | undefined)[] = [];
  private readonly forms: number[] = [];

  update(objects: readonly Info[], shapes: readonly (Entry | undefined)[]) {
    const { parts, forms } = this, n = objects.length;
    let changed = parts.length !== n;
    parts.length = forms.length = n;
    for (let i = 0; i < n; i++) {
      const { active, geometryIndex } = objects[i], part = active ? shapes[geometryIndex] : undefined, form = part?.form ?? 0;
      changed ||= forms[i] !== form;
      parts[i] = part;
      forms[i] = form;
    }
    if (!changed) return;
    this.version++;
    if (this.starts.length < n) {
      this.starts = new Uint32Array(2 * n);
      this.blocks = new Uint32Array(4 * n);
    }
    this.vertices = this.corners = 0;
    for (let i = 0; i < n; i++) {
      const part = parts[i];
      this.blocks[2 * i] = this.vertices;
      this.blocks[2 * i + 1] = part?.first ?? 0;
      this.starts[i] = this.corners;
      this.vertices += part?.size ?? 0;
      this.corners += part?.count ?? 0;
    }
  }
}

/** The objects of a batch as the copies that they are to rays. */
export class ObjectCopies extends THREE.InstancedMesh<THREE.BufferGeometry, THREE.Material | THREE.Material[]> {
  readonly batch: THREE.BatchedMesh;
  readonly layout = new ObjectLayout();

  constructor(batch: THREE.BatchedMesh) {
    super(undefined, undefined, 0);
    this.batch = batch;
  }
}

const bounds = new THREE.Sphere();

export class BatchedObjects {
  readonly source: THREE.BatchedMesh;
  readonly mesh: ObjectCopies;
  /** The shape of each object that is there. */
  readonly shapes: (Shape | undefined)[] = [];
  /** For each object, another number whenever its history ends: a new shape or opacity, or another object in its place. */
  private readonly revisions: number[] = [];
  triangles = 0;
  /** An object that rays meet has got another shape or opacity, or another object has come in its place. */
  reshaped = false;
  /** Another number after every change of the objects but a move or a color. */
  edits = 0;
  private readonly own: OwnShape = { revision: 0, boundingSphere: null };

  private readonly parts: Entry[] = [];
  private readonly byId: (Entry | undefined)[] = [];
  private readonly infos: Info[] = [];
  private readonly vertices = new Writes();
  private readonly corners = new Writes();
  private matrices?: THREE.DataTexture;
  private matrixVersion = -1;
  private colors?: THREE.DataTexture;
  private colorVersion = -1;
  private fades = false;
  private forms = 0;

  constructor(source: THREE.BatchedMesh) {
    this.source = source;
    this.mesh = new ObjectCopies(source);
  }

  /** Whether the objects have a colour, and an opacity with it. */
  get tinted() {
    return !!(this.source as Batched)._colorsTexture;
  }

  /** Before its material and its geometry are looked at. */
  begin() {
    const { mesh, source } = this;
    mesh.name = source.name;
    // Its place and layers are those of the batch, not copies of them.
    mesh.matrixWorld = source.matrixWorld;
    mesh.layers = source.layers;
    mesh.geometry = source.geometry;
    mesh.material = source.material;
    mesh.userData = source.userData;
    mesh.castShadow = source.castShadow;
    mesh.receiveShadow = source.receiveShadow;
    mesh.onBeforeRender = source.onBeforeRender;
    mesh.onAfterRender = source.onAfterRender;
    mesh.count = (source as Batched)._instanceInfo.length;
    return mesh;
  }

  /** What the motion table has to know of an object. Good until the next call. `moved` counts the changes of vertices that
   * a program computes. */
  motion(object: number, moved = 0) {
    this.own.revision = this.revisions[object] + moved;
    this.own.boundingSphere = this.shapes[object]!.sphere;
    return this.own;
  }

  /** The parts of the geometry with a shape in them. */
  ranges() {
    const { parts, byId, source, vertices, corners } = this, { index } = source.geometry;
    const position = source.geometry.getAttribute("position") as THREE.BufferAttribute;
    const infos = (source as Batched)._geometryInfo;
    vertices.look(position);
    corners.look(index);
    parts.length = 0;
    byId.length = infos.length;
    let found = false;
    for (let id = 0; id < infos.length; id++) {
      const info = infos[id], { active, start, vertexStart: first, vertexCount: size } = info, count = info.count - info.count % 3;
      if (!active || count < 3) { byId[id] = undefined; continue; }
      let part = byId[id];
      // A geometry that is set has no sphere yet, or one of its own. Packing the buffers moves it.
      if (!part || part.sphere !== info.boundingSphere || part.from !== start || part.first !== first || part.count !== count ||
          vertices.in(first * 3, (first + size) * 3) || corners.in(start, start + count)) {
        source.getBoundingSphereAt(id, bounds);
        const kept = part && part.from === start && part.first === first && part.size === size && part.count === count && !corners.in(start, start + count);
        part = byId[id] = {
          from: start, first, size, start, count, edited: true, sections: part?.sections, sphere: info.boundingSphere!,
          positions: position.version, indices: index?.version ?? 0, form: kept ? part!.form : ++this.forms,
        };
        found = true;
      }
      part.start = start;
      parts.push(part);
    }
    // Written without a word about where.
    if (!found && (vertices.changed || corners.changed)) for (const part of parts) {
      part.positions = position.version;
      part.indices = index?.version ?? 0;
      part.edited = true;
      if (corners.changed) part.form = ++this.forms;
    }
    return parts;
  }

  /** After `ranges`. */
  arrange() { this.mesh.layout.update((this.source as Batched)._instanceInfo, this.byId); }

  /** After `ranges`, with the one section of the material. `fades`: its opacity matters. */
  place(section: DrawSection, mixedGlass: boolean, fades: boolean) {
    const { parts, byId, infos, shapes, revisions, mesh } = this;
    const { _instanceInfo: objects, _matricesTexture: matrices, _colorsTexture: colors } = this.source as Batched;
    const flags = sectionFlags(section, false, mixedGlass);
    for (const part of parts) {
      const { start, count, sections: old } = part;
      if (old && old[0] === start && old[1] === count && old[2] === flags) continue;
      part.sections = Uint32Array.of(start, count, flags);
      part.edited = true;
    }
    const n = objects.length, from = matrices.image.data as Float32Array;
    let all = this.matrices !== matrices || this.matrixVersion !== matrices.version, changed = all;
    if (mesh.instanceMatrix.count < n) {
      const size = Math.min(this.source.maxInstanceCount, Math.max(n, 2 * mesh.instanceMatrix.count));
      mesh.instanceMatrix = new THREE.InstancedBufferAttribute(new Float32Array(size * 16), 16);
      all = changed = true;
    }
    let tints = mesh.instanceColor as ObjectColors | null, rgba: Float32Array | undefined;
    if (!colors) mesh.instanceColor = tints = null;
    else if (this.colors !== colors || this.colorVersion !== colors.version || this.fades !== fades || (tints?.count ?? 0) < n) {
      rgba = colors.image.data as Float32Array;
      if (!tints || tints.count < n) mesh.instanceColor = tints = new ObjectColors(mesh.instanceMatrix.count, tints ?? undefined);
      const rgb = tints.array as Float32Array;
      for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) rgb[i * 3 + k] = rgba[i * 4 + k];
      tints.needsUpdate = true;
      this.colorVersion = colors.version;
    }
    this.colors = colors ?? undefined;
    this.fades = fades;

    const to = mesh.instanceMatrix.array as Float32Array;
    if (all) to.set(from.subarray(0, n * 16));
    infos.length = shapes.length = revisions.length = n;
    this.triangles = 0;
    this.reshaped = false;
    for (let i = 0; i < n; i++) {
      const info = objects[i], part = info.visible && info.active ? byId[info.geometryIndex] : undefined;
      const alpha = fades && rgba ? rgba[i * 4 + 3] : 1, faded = !!rgba && alpha !== tints!.alphas[i];
      const other = info !== infos[i] || part !== shapes[i] || !!part?.edited || faded;
      if (other) {
        if (faded) tints!.alphas[i] = alpha;
        infos[i] = info;
        shapes[i] = part;
        revisions[i] = (revisions[i] ?? 0) + 1;
        this.reshaped ||= !!part;
        this.edits++;
      } else if (!all) {
        if (part) this.triangles += part.count / 3;
        continue;
      }
      changed = true;
      const at = i * 16;
      if (!part) { to.fill(0, at, at + 16); continue; }
      this.triangles += part.count / 3;
      if (!all) for (let k = 0; k < 16; k++) to[at + k] = from[at + k];
      // Copies are compared by the bits of their matrices. The last row says nothing about a place, so the sign of its
      // first zero can say that the object has become another one where it stands.
      to[at + 3] = revisions[i] % 2 ? -0 : 0;
    }
    for (const part of parts) part.edited = false;
    if (changed) mesh.instanceMatrix.needsUpdate = true;
    this.matrices = matrices;
    this.matrixVersion = matrices.version;
  }
}
