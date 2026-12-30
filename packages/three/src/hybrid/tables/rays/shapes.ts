/// <reference types="@webgpu/types" />
// The shapes of a `RayGroup`: any number of geometries with one material, each with a place of its own, that rays meet and
// nobody draws. One mesh of the scene stands for all of them until they get their slots here.
import type * as THREE from "three/webgpu";
import { attributeBuffer, type RayScene } from "../../../three-compat.ts";
import { isStreamed } from "../../../streaming/geometry.ts";
import type { RayGroup, RayShape } from "../../../streaming/group.ts";
import type { HybridStats } from "../../settings/options.ts";
import type { BounceMaterials, HitRecord } from "../bounce.ts";
import type { Placing } from "./placing.ts";
import type { TracedMesh, TracedPart } from "./reader.ts";

/** Groups with a material that they cannot have. */
const refused = new WeakSet<RayGroup>();

/** What the ray scene has of a shape of a group. */
interface KeptShape {
  shape: RayShape;
  /** The frame that had it last. */
  frame: number;
  slot: number;
  met: number;
  /** The last build of the ray scene that had it. */
  built: number;
  /** The frame that it came in, until its geometry has been told that it is built. */
  since: number;
  hit?: HitRecord;
  /** Where its row says that the normals and the corners are. */
  normal: number;
  corner: number;
  triangles: number;
}
/** The row that the shapes of a group have in common, as it was written last. */
interface KeptRow { values: Float32Array; side: number; receiver?: boolean; frame: number }
/** So many frames later the GPU has the commands that built a shape. */
const BUILT = 3;

export class RayShapes {
  private readonly renderer: THREE.WebGPURenderer;
  private readonly rays: RayScene;
  private readonly placing: Placing;
  private readonly shapes = new WeakMap<RayGroup, KeptShape[]>();
  private readonly shapeRows = new WeakMap<RayGroup, KeptRow>();
  /** The slots of the shapes of a group that are as they were. */
  private steady = new Int32Array(256);

  constructor(renderer: THREE.WebGPURenderer, rays: RayScene, placing: Placing) {
    this.renderer = renderer;
    this.rays = rays;
    this.placing = placing;
  }

  /** Makes the records of all shapes of a group, of which `draw` is the sample. False: it has a material that it cannot have. */
  add(hits: BounceMaterials, { parts, sections, deformed, geometry }: TracedMesh, group: RayGroup) {
    const [{ hit }] = parts;
    if (parts.length > 1 || sections || deformed || geometry !== group.sample.geometry || hit?.extra || hit?.copies || hit?.attr?.wire) {
      if (!refused.has(group)) console.warn("ThreeRT: the material of a RayGroup has to be opaque, and to leave its vertices where they are.");
      refused.add(group);
      return false;
    }
    let kept = this.shapes.get(group);
    if (!kept) this.shapes.set(group, kept = []);
    for (const shape of group.shapes) {
      let k = kept[shape.id];
      if (k?.shape !== shape) kept[shape.id] = k = { shape, frame: -1, slot: -1, met: 0, built: -1, since: Infinity, normal: -1, corner: -1, triangles: 0 };
      k.hit = hit && hits.like(hit, shape.geometry, k.hit);
    }
    return true;
  }

  /** Puts them into the ray scene. Those that are as they were keep their places. */
  place(hits: BounceMaterials, stats: HybridStats, group: RayGroup, part: TracedPart, mask: number, frame: number) {
    const { rays, renderer, placing } = this, { lastBuild } = placing;
    const { shapes, id } = group, kept = this.shapes.get(group)!, follows = placing.follows(frame);
    const same = this.sameRow(group, part, follows, frame);
    if (this.steady.length < shapes.length) this.steady = new Int32Array(shapes.length * 2);
    const { steady } = this;
    let still = 0, highest = -1, triangles = 0, count = 0;
    for (const shape of shapes) {
      const k = kept[shape.id], met = shape.met ? mask : 0, { hit } = k;
      if (k.frame === lastBuild) k.built = lastBuild;
      // The ray scene stays as it is through frames that were given up.
      if (lastBuild < 0 || k.built !== lastBuild) {
        // A streamed one lets go of its buffers once it is built. They come again, and the shape with them.
        const { geometry } = shape;
        if (isStreamed(geometry) && !geometry.solid()) continue;
        k.since = frame;
      } else if (frame - k.since >= BUILT) {
        k.since = Infinity;
        const { geometry } = shape;
        if (isStreamed(geometry)) geometry.built();
      }
      const stays = follows && k.frame === frame - 1;
      if (stays && k.met === met) steady[still++] = k.slot;
      else {
        const { geometry } = shape, position = geometry.getAttribute("position") as THREE.BufferAttribute, { index } = geometry;
        placing.geometry.track(geometry, position, index);
        k.slot = rays.add(id * 0x100000 + shape.id, attributeBuffer(renderer, position, 1), position.count, position.version,
          index && attributeBuffer(renderer, index, 2), index?.count ?? 0, index?.array.BYTES_PER_ELEMENT ?? 0, index?.version ?? 0,
          met, shape.matrix.elements);
        k.met = met;
        k.triangles = (index?.count ?? position.count) / 3;
      }
      k.frame = frame;
      if (k.slot > highest) highest = k.slot;
      if (hit) {
        // Only a row that is not as it was goes to the GPU.
        const normal = hit.normal?.offset ?? -1, corner = hit.attr?.offset ?? -1;
        if (!same || !stays || k.normal !== normal || k.corner !== corner) {
          hits.add(hits.surface(hit, 0, undefined, part.side), k.slot);
          k.normal = normal;
          k.corner = corner;
        }
      }
      count++;
      triangles += k.triangles;
    }
    if (highest < 0) return;
    if (still) rays.retainRange(steady, 0, still);
    if (part.hit) hits.retain(highest);
    placing.other(highest);
    stats.reusedInstances += still;
    stats.instances += count;
    stats.triangles += triangles;
  }

  /** Whether the rows of a group's shapes differ from those of the last frame in their addresses at most. */
  private sameRow(group: RayGroup, { hit, side }: TracedPart, follows: boolean, frame: number) {
    if (!hit) return true;
    const { values, shadowReceiver } = hit;
    const row = this.shapeRows.get(group);
    if (!row || row.values.length !== values.length) {
      this.shapeRows.set(group, { values: values.slice(), side, receiver: shadowReceiver, frame });
      return false;
    }
    let same = follows && row.frame === frame - 1 && row.side === side && row.receiver === shadowReceiver;
    for (let i = 0; same && i < values.length; i++) same = row.values[i] === values[i];
    row.frame = frame;
    if (same) return true;
    row.values.set(values);
    row.side = side;
    row.receiver = shadowReceiver;
    return false;
  }
}
