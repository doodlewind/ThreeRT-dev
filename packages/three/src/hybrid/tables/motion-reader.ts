import type * as THREE from "three/webgpu";
import type { NativeWorld } from "../../three-compat.ts";
import { ObjectVertices } from "../scene/instance-vertices.ts";
import type { NativeSyncResult } from "../scene/instances.ts";
import { transmits } from "../scene/sections.ts";
import type { MotionBatch, MotionTable } from "./motion.ts";
import type { InstanceReader, Placed } from "./rays/reader.ts";

/** Tells the motion table where the copies of each mesh are, and gives the mesh its histories. */
export class MotionReader implements InstanceReader {
  private readonly motion: MotionTable;

  constructor(motion: MotionTable) {
    this.motion = motion;
  }

  open(mesh: Placed) {
    const { motion } = this, { draw: { o, record, content, parts, shadowOnly, batched, deformed, crowd }, count } = mesh;
    if (shadowOnly) return false;
    // A material used by several groups shares a single motion identity.
    const tracks = mesh.tracks = Array.isArray(o.material) ? new Map<THREE.Material, MotionBatch>() : undefined;
    for (const part of parts) {
      if (part.decal || part.layer || transmits(part.traced)) continue;
      part.history = tracks?.get(part.material) ??
        motion.register(o, count, tracks ? part.material : undefined, !!deformed?.instances && !batched);
      tracks?.set(part.material, part.history);
      if (batched) motion.drawnBy(batched.source, part.history);
      if (crowd) motion.crowd(part.history, crowd, record.last, content, tracks ? part.material : undefined);
    }
    mesh.history = parts[0].history;
    return !!mesh.history || !!tracks?.size;
  }

  keep({ history, tracks }: Placed, start: number, end: number) {
    const { motion } = this;
    if (tracks) for (const track of tracks.values()) motion.retainRange(track, start, end);
    else if (end - start === 1) motion.retain(history!, start);
    else motion.retainRange(history!, start, end);
  }

  change(mesh: Placed, i: number) {
    const { motion } = this, { tracks, history } = mesh;
    if (!mesh.turned && !mesh.tinted && !mesh.renewed) this.keep(mesh, i, i + 1);
    else if (tracks) for (const [material, track] of tracks) this.add(mesh, track, i, material);
    else this.add(mesh, history!, i);
    motion.place(poseOf(mesh), i, mesh.slot);
  }

  private add({ draw: { o, content, batched, deformed }, rows, at, host, moved, tinted, world, last }: Placed, batch: MotionBatch, i: number,
      material?: THREE.Material) {
    const { motion } = this, own = material ? undefined : batched?.motion(i, deformed?.historyRevision);
    if (rows) motion.addPrecomputed(o, batch, i, host!, rows, at, rows, at + 12, moved, tinted, content, material, own);
    else motion.add(o, batch, i, world, last, content, material, deformed?.historyRevision, own);
  }

  whole(mesh: Placed) {
    const { motion } = this, { draw: { o, content, deformed }, tracks, history, world, last } = mesh, { instances, historyRevision } = deformed!;
    if (instances instanceof ObjectVertices) this.objects(mesh, instances);
    else for (const [material, track] of tracks ?? [[undefined, history!] as const])
      for (let i = 0; i < track.instances.length; i++) motion.add(o, track, i, world, last, content, material, historyRevision);
    motion.place(poseOf(mesh), 0, mesh.slot);
  }

  /** The objects of a batch go on with their histories together, or each starts from its own state. */
  private objects(mesh: Placed, { motion: settled }: ObjectVertices) {
    const { motion } = this, { draw: { o, record, content, batched, deformed }, world, last } = mesh, history = mesh.history!;
    const { shapes, edits, mesh: { instanceColor: tint } } = batched!, moved = deformed!.historyRevision, material = o.material as THREE.Material;
    mesh.kept = settled.same(mesh.frame, [history, content.geometry, material, material.version, edits, tint, tint?.version, moved, record.pose]) &&
      mesh.follows;
    for (let i = 0; i < shapes.length; i++) {
      if (!shapes[i]) continue;
      const from = i;
      if (!mesh.kept) motion.add(o, history, i, world, last, content, undefined, moved, batched!.motion(i, moved));
      else {
        while (shapes[i + 1]) i++;
        motion.retainRange(history, from, i + 1);
      }
    }
  }

  crowd({ draw: { o, content, batched }, tracks, history, slots, count }: Placed) {
    return !tracks && !batched && this.motion.addCopies(o as THREE.InstancedMesh, history!, slots, count, content);
  }

  follow({ draw: { record, content, batched }, tracks, history, count }: Placed, { id, moved }: NonNullable<NativeSyncResult["placed"]>, host: NativeWorld) {
    const { motion } = this, moving = moved ? motion.bounds.placed(content.geometry, host, id, batched?.balls()) : 0;
    for (const track of tracks?.values() ?? (history ? [history] : [])) motion.follow(track, count, host, id, moving, record.rayHighest!);
    return moving;
  }

  leave(slot: number) { this.motion.leave(slot); }

  end() { this.motion.end(); }
}

/** The parts of a mesh move as one. */
const poseOf = ({ history, tracks }: Placed) => history ?? tracks!.values().next().value!;
