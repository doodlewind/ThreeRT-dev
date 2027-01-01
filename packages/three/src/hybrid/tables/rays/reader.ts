/// <reference types="@webgpu/types" />
// What a frame has for the ray scene, and how everything that keeps something for its instances hears of them.
import type * as THREE from "three/webgpu";
import type { NativeWorld } from "../../../three-compat.ts";
import type { BatchedObjects } from "../../scene/batched.ts";
import type { GeometryContent } from "../../scene/geometry-content.ts";
import type { InstanceVertices, ObjectRuns } from "../../scene/instance-vertices.ts";
import type { MeshRecord, NativeSyncResult } from "../../scene/instances.ts";
import type { DrawSection } from "../../scene/sections.ts";
import type { HitRecord } from "../bounce.ts";
import type { CrowdRows, MotionBatch } from "../motion.ts";

/** Triangles of a mesh that have one material. */
export type TracedPart = DrawSection & {
  side: THREE.Side;
  /** The material of ray hits. `material` is the one drawn. */
  traced: THREE.Material;
  hit?: HitRecord;
  /** A program that places its vertices. */
  vertex?: unknown;
  /** Where its copies were. Known once the motion table has opened the mesh. */
  history?: MotionBatch;
};

/** Vertices that a program on the GPU has computed. */
export interface ComputedVertices {
  readonly buffer: GPUBuffer;
  readonly revision: number;
  /** Another number whenever nobody knows where they were in the last frame. */
  readonly historyRevision: number;
  readonly total: number;
  /** All copies of the mesh, each at its place already. */
  readonly instances?: InstanceVertices;
}

/** One mesh to trace, or the part of it that moves with one material. */
export interface TracedMesh {
  o: THREE.Mesh;
  record: MeshRecord;
  geometry: THREE.BufferGeometry;
  content: GeometryContent;
  owner: { id: number };
  parts: TracedPart[];
  sections?: Uint32Array;
  triangles: number;
  shadowOnly?: boolean;
  /** Only the shadow of a mesh, whose vertices are elsewhere for that. The mesh has a draw of its own. */
  caster?: boolean;
  /** Every draw of this mesh covers exactly its triangles. */
  solid?: boolean;
  /** The sides that rays which cull meet of it. */
  faces?: number;
  deformed?: ComputedVertices;
  /** Every copy has a shape of its own. */
  batched?: BatchedObjects;
  /** Its copies are some of this crowd, which the camera draws. */
  crowd?: CrowdRows;
}

/** The mesh that is being placed. There is one of these, and the next mesh takes it over. */
export interface Placed {
  draw: TracedMesh;
  /** What rays meet of it: the bits of its mask, and its sides above them. */
  met: number;
  /** Its copies are in the ray scene, each at a slot or all at one. Of others rays meet nothing, or a chunk. */
  traced: boolean;
  count: number;
  /** All copies are of this mesh and no other, so that its record can stand for them. */
  own: boolean;
  /** Rays meet clusters of its virtual geometry, and not the mesh that stands in for it (clusters.ts). */
  clustered?: boolean;
  /** Its triangles are part of a chunk, and this is their number there. */
  chunk?: number;
  camera: THREE.Camera;
  /** Rays meet the vertices that are drawn. Those of a distant figure can be a few frames old. */
  current: boolean;
  /** The last frame is known to all tables. */
  follows: boolean;
  frame: number;

  // Of the motion table, for those after it: a mesh with several materials has a history for each.
  history?: MotionBatch;
  tracks?: Map<THREE.Material, MotionBatch>;
  /** All copies in one structure have gone on with the histories that they had. */
  kept: boolean;
  /** To be set in `open` by who needs a `change` for every copy that moves, even if the GPU places them. */
  poses: boolean;

  // Of the copies that are as they were.
  slots: Int32Array;
  /** The highest of their slots. */
  highest: number;

  // Of the copy that is not.
  slot: number;
  /** It has a place in the last frame and another one now. */
  moved: boolean;
  /** It is at another place, or was not there. */
  turned: boolean;
  /** It has another tint. */
  tinted: boolean;
  /** As all others of its mesh it has something else than in the last frame. */
  renewed: boolean;
  /** Its place and the way back to the last one as three rows of four each, from `at` on, as the host has worked them out. */
  rows?: Float32Array;
  at: number;
  host?: NativeWorld;
  /** Or else its place alone, and that of its mesh in the last frame, if it has none of its own. */
  world: THREE.Matrix4;
  last?: THREE.Matrix4;

  /** The parts of a structure that has all of the copies. */
  packet?: { sections?: Uint32Array; trianglesPerCopy: number };
  runs?: ObjectRuns;
}

/**
 * Something that keeps data for the instances of the ray scene: where they were, what a hit on them looks like, which of
 * them the camera sees. All of them hear of the same meshes by the same calls, one after the other. None compares
 * anything with the last frame itself, and a new one is another entry in the list of `SceneDraws`.
 */
export interface InstanceReader {
  begin?(): void;
  /** Before the copies of a mesh are compared with the last frame. Whether it wants to hear of them. */
  open(mesh: Placed): boolean;
  /** The copies from `start` to before `end` are as they were. */
  keep(mesh: Placed, start: number, end: number): void;
  /** This copy is new, or has another place or look. */
  change(mesh: Placed, i: number): void;
  /** One instance has all copies, at `slot`, or none because nothing is left of them. */
  whole(mesh: Placed): void;
  /** Goes through all copies of a mesh that no ray meets at once. False: it wants to hear of them one by one. */
  crowd?(mesh: Placed): boolean;
  /** The GPU places the copies of this mesh, and some have moved or come to rest. Tells how many move, if it knows. */
  follow?(mesh: Placed, by: NonNullable<NativeSyncResult["placed"]>, host: NativeWorld): number;
  /** The GPU has placed nothing at this slot any more. */
  leave?(slot: number): void;
  /** An instance that is no mesh of the list: a chunk by its number, or something without one. */
  other?(slot: number, chunk?: number): void;
  end?(): void;
}
