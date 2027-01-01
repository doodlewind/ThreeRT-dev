// The bones of every skeleton that batches draw, in one buffer. Meshes that hang on the same bones in the same way share them:
// a figure of two materials is two meshes, and a clone of it has a skeleton for each.
import * as T from "three/webgpu";
import { storage } from "three/tsl";


class Pose {
  readonly bones: T.Bone[];
  /** From the vertices as they are in the geometry to those of each bone. */
  readonly bind: Float64Array;
  /** Its first row in the buffer. */
  first = 0;
  /** Frames: when it was last written, and when a mesh that has it was last in the scene. */
  seen = -1;
  kept = -1;
  constructor(mesh: T.SkinnedMesh) {
    const { bones, boneInverses } = mesh.skeleton, m = new T.Matrix4();
    this.bones = bones;
    this.bind = new Float64Array(bones.length * 16);
    bones.forEach((_, i) => m.multiplyMatrices(boneInverses[i], mesh.bindMatrix).toArray(this.bind, i * 16));
  }
  is(other: Pose) {
    return this.bones.length === other.bones.length && this.bones.every((b, i) => b === other.bones[i]) && this.bind.every((v, i) => v === other.bind[i]);
  }
}
export type { Pose };

export class Poses {
  /** By the first bone. */
  private readonly all = new Map<T.Bone, Pose[]>();
  private attribute!: T.StorageBufferAttribute;
  private used = 0;
  /** Rows that nobody has any more, by how many bones they are for: the next figure of that kind takes them. */
  private readonly free = new Map<number, number[]>();
  private live: Pose[] = [];
  /** Changes when shaders have to read another buffer. */
  buffer = 0;
  node!: ReturnType<typeof rows>;

  of(mesh: T.SkinnedMesh): Pose {
    const pose = new Pose(mesh), key = pose.bones[0], list = this.all.get(key) ?? [];
    const known = list.find((p) => p.is(pose));
    if (known) return known;
    const n = pose.bones.length, again = this.free.get(n)?.pop();
    pose.first = again ?? this.used;
    if (again === undefined) this.used += n * 3;
    list.push(pose);
    this.all.set(key, list);
    return pose;
  }

  begin() { this.live.length = 0; }

  use(pose: Pose, frame: number) {
    if (pose.seen === frame) return;
    pose.seen = frame;
    this.live.push(pose);
  }

  /** Enough room for all. Call it before shaders are made. */
  reserve() {
    if (!this.used || this.attribute?.count >= this.used) return;
    this.attribute = new T.StorageBufferAttribute(new Float32Array(4 * Math.ceil(this.used * 1.5)), 4);
    this.node = rows(this.attribute);
    this.buffer++;
  }

  /** Where the bones are now. */
  write() {
    if (!this.live.length) return;
    const out = this.attribute.array as Float32Array;
    let low = Infinity, high = 0;
    for (const { bones, bind, first } of this.live) {
      let o = first * 4;
      if (o < low) low = o;
      for (let b = 0, i = 0; b < bones.length; b++, i += 16) {
        const m = bones[b].matrixWorld.elements;
        const i0 = bind[i], i1 = bind[i + 1], i2 = bind[i + 2], i4 = bind[i + 4], i5 = bind[i + 5], i6 = bind[i + 6];
        const i8 = bind[i + 8], i9 = bind[i + 9], i10 = bind[i + 10], i12 = bind[i + 12], i13 = bind[i + 13], i14 = bind[i + 14];
        for (let r = 0; r < 3; r++, o += 4) {
          const a = m[r], c = m[r + 4], d = m[r + 8];
          out[o] = a * i0 + c * i1 + d * i2;
          out[o + 1] = a * i4 + c * i5 + d * i6;
          out[o + 2] = a * i8 + c * i9 + d * i10;
          out[o + 3] = a * i12 + c * i13 + d * i14 + m[r + 12];
        }
      }
      if (o > high) high = o;
    }
    this.attribute.addUpdateRange(low, high - low);
    this.attribute.needsUpdate = true;
  }

  /** Lets go of skeletons whose meshes have not been in the scene since. */
  sweep(before: number) {
    for (const [key, list] of this.all) {
      const left = list.filter((p) => {
        if (p.kept >= before) return true;
        const n = p.bones.length, rows = this.free.get(n);
        if (rows) rows.push(p.first); else this.free.set(n, [p.first]);
        return false;
      });
      if (left.length) this.all.set(key, left); else this.all.delete(key);
    }
    if (!this.all.size) { this.used = 0; this.free.clear(); }
  }
}

const rows = (attribute: T.StorageBufferAttribute) => storage(attribute, "vec4").toReadOnly();
