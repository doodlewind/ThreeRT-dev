// Which copies rays meet, when a scene has more of them than a ray scene holds. The camera draws all copies of an
// InstancedMesh as ever. Those that look largest from where it is are also the copies of another mesh, which nobody draws,
// and that one goes to the ray scene in its place. So everything that keeps something for a copy has as much of it as there
// is room for, and not as much as the scene has copies. The host sorts them, see `webgpu/src/ray/crowds.rs`.
import * as THREE from "three/webgpu";
import { crowdReport, type Crowds as Host, type RayScene } from "../../../three-compat.ts";
import { drawInstances, type Range, type Sent, Written } from "../../scene/attributes.ts";
import { sphereOf } from "../../scene/geometry-content.ts";
import { comparable } from "../../scene/instances.ts";
import { type CrowdRows, numbered, numberOutside } from "../../tables/motion.ts";
import type { Placing } from "../../tables/rays/placing.ts";
import type { Drawn } from "./drawn.ts";

/** The most instances that a ray scene has. */
export const MAX_INSTANCES = 1 << 20;
/** A mesh with fewer copies stays as it is. As many share the row of those that have none. */
const FEWEST = 64;
/** Frames for which a mesh that is not in the scene is kept. */
const KEPT = 60;

const nobody = new Uint32Array(0);
/** The copies in these ranges of an attribute, as pairs of the first and the one after the last. */
function copiesIn(ranges: readonly Range[] | undefined, width: number, count: number) {
  if (!ranges) return;
  if (!ranges.length) return nobody;
  const pairs = new Uint32Array(2 * ranges.length);
  ranges.forEach(({ start, count: length }, i) => {
    pairs[2 * i] = Math.min(count, Math.floor(start / width));
    pairs[2 * i + 1] = Math.min(count, Math.ceil((start + length) / width));
  });
  return pairs;
}

/** Tells three.js and the readers of `Written` that these copies have other values. */
function told(attribute: THREE.BufferAttribute, pairs: Uint32Array) {
  if (!pairs.length) return;
  const { itemSize } = attribute;
  for (let i = 0; i < pairs.length; i += 2) attribute.addUpdateRange(pairs[i] * itemSize, (pairs[i + 1] - pairs[i]) * itemSize);
  attribute.needsUpdate = true;
}

const attributeOf = (array: THREE.TypedArray, size: number) => new THREE.InstancedBufferAttribute(array, size);

/** The copies of one mesh. */
class Crowd implements CrowdRows {
  readonly source: THREE.InstancedMesh;
  /** The mesh with those that are in, each at a place that it keeps. */
  readonly near = new THREE.InstancedMesh<THREE.BufferGeometry, THREE.Material | THREE.Material[]>(undefined, undefined, 0);
  readonly copies: Uint32Array;
  readonly numbers: THREE.InstancedBufferAttribute;
  readonly id: number;
  private readonly host: Host;
  private readonly matrices: THREE.InstancedBufferAttribute;
  private readonly colors: THREE.InstancedBufferAttribute | null;
  private readonly moved = new Written();
  private readonly tinted = new Written();
  private movedCopies?: Uint32Array;
  private tintedCopies?: Uint32Array;
  private readonly ball = new Float32Array(4);
  /** What the host has seen: the ball around the shape, and how many copies there were. */
  private around?: THREE.Sphere;
  private count = 0;
  private readonly inverse = new THREE.Matrix4();
  private readonly eye = new THREE.Vector3();
  /** How many are in. */
  used = 0;
  seen = 0;

  constructor(host: Host, source: THREE.InstancedMesh, most: number) {
    this.host = host;
    this.source = source;
    this.id = host.add();
    const { near } = this, { instanceMatrix: matrices, instanceColor: colors } = source;
    this.matrices = matrices;
    this.colors = colors;
    const places = Math.min(most, matrices.count);
    this.copies = new Uint32Array(places);
    near.instanceMatrix = attributeOf(new Float32Array(16 * places), 16);
    near.instanceColor = colors && attributeOf(new Float32Array(3 * places), 3);
    const numbers = new Uint32Array(matrices.count);
    for (let i = 0; i < numbers.length; i++) numbers[i] = numberOutside(i);
    this.numbers = attributeOf(numbers, 1);
  }

  /** Whether it was made of these arrays. */
  fits({ instanceMatrix, instanceColor }: THREE.InstancedMesh) {
    return this.matrices === instanceMatrix && this.colors === instanceColor;
  }

  /** Where the copies are, and the camera among them. */
  look(sent: (a: THREE.InstancedBufferAttribute) => Sent, around: THREE.Sphere, camera: THREE.Vector3, eyes: Float64Array, at: number) {
    const { source, matrices, colors, ball, eye, inverse } = this, { count, matrixWorld } = source;
    const moved = this.movedCopies = copiesIn(this.moved.look(matrices, sent(matrices)), 16, count);
    this.tintedCopies = colors ? copiesIn(this.tinted.look(colors, sent(colors)), 3, count) : nobody;
    if (moved?.length !== 0 || count !== this.count || around !== this.around) {
      around.center.toArray(ball);
      ball[3] = around.radius;
      this.around = around;
      this.count = count;
      this.host.look(this.id, matrices.array as Float32Array, count, ball, moved);
    }
    eye.copy(camera).applyMatrix4(inverse.copy(matrixWorld).invert()).toArray(eyes, at);
    for (let k = 0; k < 3; k++) eyes[at + 3 + k] = eye.setFromMatrixColumn(matrixWorld, k).length();
  }

  /** Whether someone has written to the copies. */
  get written() { return this.movedCopies?.length !== 0 || this.tintedCopies?.length !== 0; }

  /** Has at most `most` copies come in. Returns how many did. */
  take(most: number, report: Uint32Array) {
    const { near, matrices, colors, numbers, copies } = this;
    this.host.take(this.id, matrices.array as Float32Array, near.instanceMatrix.array as Float32Array, (colors?.array ?? null) as Float32Array | null,
      (near.instanceColor?.array ?? null) as Float32Array | null, copies, numbers.array as Uint32Array, this.movedCopies, this.tintedCopies, most, report);
    const [end, used, come, places, others] = report, first = 5 + 2 * places;
    this.used = used;
    // A mesh with another number of copies is compared as a whole, and gets other rows. So it changes that in steps.
    const size = Math.max(THREE.MathUtils.ceilPowerOfTwo(end), FEWEST);
    if (size > near.count || 4 * size <= near.count) near.count = Math.min(copies.length, size);
    // Nobody sends these two to the GPU, and so nobody empties their lists.
    for (const values of [near.instanceMatrix, near.instanceColor]) if (values) {
      values.clearUpdateRanges();
      told(values, report.subarray(5, first));
    }
    // Three.js empties this one when it draws the mesh.
    if (numbers.updateRanges.length > crowdReport) {
      numbers.clearUpdateRanges();
      numbers.addUpdateRange(0, numbers.count);
    }
    told(numbers, report.subarray(first, first + 2 * others));
    return come;
  }

  /** The draw with those that are in, in place of the one with all. */
  replace(draw: Drawn, placing: Placing): Drawn {
    const { near, source } = this;
    near.name = source.name;
    // As with the objects of a batch, its place and its layers are those of the crowd and no copies of them.
    near.matrixWorld = source.matrixWorld;
    near.layers = source.layers;
    near.geometry = source.geometry;
    near.material = source.material;
    near.userData = source.userData;
    near.castShadow = source.castShadow;
    near.receiveShadow = source.receiveShadow;
    near.onBeforeRender = source.onBeforeRender;
    near.onAfterRender = source.onAfterRender;
    return { ...draw, o: near, owner: near, record: placing.record(near), crowd: this };
  }

  dispose() {
    this.host.remove(this.id);
    this.numbers.dispose();
  }
}

/** Meshes that share a number of instances. */
class Budget {
  private readonly crowds = new Map<THREE.InstancedMesh, Crowd>();
  private readonly most: number;
  /** There are too many. */
  private on = false;
  private others = 0;
  private frame = 0;

  constructor(most: number) {
    this.most = most;
  }

  /** `free` says how many instances can come in this frame. Returns how many copies stay out. */
  arrange(draws: Drawn[], members: readonly number[], counts: readonly number[], view: Arranged, free: number) {
    const { most, crowds } = this, { rays: { crowds: host }, placing, camera, eligible, report } = view;
    let total = 0;
    for (const i of members) total += counts[i];
    // Whoever leaves keeps the slots for a frame. So there is a way back once there is room for all of them twice.
    this.on = this.on ? 2 * total > most : total > most;
    if (!this.on) {
      if (crowds.size) this.clear();
      return 0;
    }
    this.frame++;
    const chosen: { i: number; crowd: Crowd; ball: THREE.Sphere }[] = [];
    let others = 0;
    for (const i of members) {
      const draw = draws[i], ball = eligible(draw), source = draw.o as THREE.InstancedMesh;
      if (!ball) {
        others += counts[i];
        continue;
      }
      let crowd = crowds.get(source);
      if (crowd && !crowd.fits(source)) {
        crowd.dispose();
        crowd = undefined;
      }
      if (!crowd) crowds.set(source, crowd = new Crowd(host, source, most));
      crowd.seen = this.frame;
      chosen.push({ i, crowd, ball });
    }
    for (const [source, crowd] of crowds) if (this.frame - crowd.seen > KEPT) {
      crowd.dispose();
      crowds.delete(source);
    }
    // Some slots stay free for what comes while others go.
    const room = Math.max(0, Math.floor(most * 15 / 16) - others), ids = new Uint32Array(chosen.length), eyes = new Float64Array(6 * chosen.length);
    chosen.forEach(({ crowd, ball }, k) => {
      ids[k] = crowd.id;
      crowd.look(placing.sent, ball, camera, eyes, 6 * k);
    });
    host.choose(ids, eyes, room);
    free = Math.max(0, free - Math.max(0, others - this.others));
    this.others = others;
    let outside = 0;
    chosen.forEach(({ i, crowd }, k) => {
      if (ids[k] || crowd.written) free -= crowd.take(free, report);
      outside += counts[i] - crowd.used;
      draws[i] = crowd.replace(draws[i], placing);
    });
    return outside;
  }

  clear() {
    for (const crowd of this.crowds.values()) crowd.dispose();
    this.crowds.clear();
    this.on = false;
    this.others = 0;
  }
}

/** What the budgets have in common. */
interface Arranged {
  rays: RayScene;
  placing: Placing;
  camera: THREE.Vector3;
  /** The ball around the shape of a mesh whose copies can be left out, one by one. */
  eligible(draw: Drawn): THREE.Sphere | undefined;
  report: Uint32Array;
}

const instancesOf = ({ o, deformed, group }: Drawn) =>
  group ? group.shapes.length : !deformed?.instances && o instanceof THREE.InstancedMesh ? drawInstances(o) : 1;
export class Crowds {
  readonly most: number;
  /** Those that rays meet, and those that only have a history. */
  private readonly traced: Budget;
  private readonly drawn: Budget;
  private readonly view: Arranged;
  private readonly counts: number[] = [];

  constructor(rays: RayScene, placing: Placing, most = MAX_INSTANCES) {
    this.most = Math.min(most, MAX_INSTANCES);
    this.traced = new Budget(this.most);
    this.drawn = new Budget(this.most);
    this.view = { rays, placing, camera: new THREE.Vector3(), report: new Uint32Array(crowdReport), eligible: draw => this.eligible(draw) };
  }

  private eligible(draw: Drawn) {
    const { o, owner, geometry, deformed, batched, batch, group, caster } = draw;
    if (!(o instanceof THREE.InstancedMesh) || owner !== o || deformed || batched || batch || group || caster || o.morphTexture ||
        geometry instanceof THREE.InstancedBufferGeometry || o.count < FEWEST || !comparable(o, Infinity) || !numbered(o, true)) return;
    return sphereOf(geometry);
  }

  /** Puts others in the place of draws with too many copies. `met` says whether rays meet a draw. Returns how many copies are
   * drawn that have no instance of their own. */
  arrange(draws: Drawn[], camera: THREE.Camera, met: (draw: Drawn) => boolean, histories: boolean) {
    const { counts, view } = this, traced: number[] = [], drawn: number[] = [];
    counts.length = draws.length;
    draws.forEach((draw, i) => {
      counts[i] = instancesOf(draw);
      if (met(draw)) traced.push(i);
      else if (histories) drawn.push(i);
    });
    view.camera.setFromMatrixPosition(camera.matrixWorld);
    // The ray scene has no slots for these, so all that have room may come at once.
    this.drawn.arrange(draws, drawn, counts, view, this.most);
    return this.traced.arrange(draws, traced, counts, view, view.rays.room);
  }

  clear() {
    this.traced.clear();
    this.drawn.clear();
  }
}
