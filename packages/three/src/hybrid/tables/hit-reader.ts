import type * as THREE from "three/webgpu";
import type { BounceMaterials } from "./bounce.ts";
import { ObjectVertices } from "../scene/instance-vertices.ts";
import { hitAt, hitFlags } from "./materials/layout.ts";
import type { InstanceReader, Placed, TracedPart } from "./rays/reader.ts";

/** Writes what a hit on each instance looks like: a row, or one for each material of its mesh. */
export class HitReader implements InstanceReader {
  private readonly hits: BounceMaterials;
  /** A row names the history of its copy, by which an earlier hit on it is found again. */
  private readonly ids: boolean;
  /** The row that the copies of the mesh have in common, before their tints, and whether it is that of the last frame. */
  private surface?: Float32Array;
  private same = false;
  private tint?: THREE.InstancedBufferAttribute;
  /** Which copy of a crowd each one is. What a program reads for it stands there. */
  private numbers?: Uint32Array;

  constructor(hits: BounceMaterials, ids: boolean) {
    this.hits = hits;
    this.ids = ids;
  }

  open({ draw: { o, record, parts, crowd }, traced, own, history, clustered }: Placed) {
    const first = parts[0];
    if (!traced || !first.hit) return false;
    this.tint = (crowd?.source ?? o as THREE.InstancedMesh).instanceColor ?? undefined;
    this.numbers = crowd?.copies;
    const surface = this.surface = parts.length === 1
      ? this.hits.surface(first.hit, first.start / 3, first.decal, first.side, first.layer) : undefined;
    if (clustered) surface![hitAt.flags] |= hitFlags.clusters;
    this.same = !!surface && own && record.sameSurface(surface) && !(this.ids && history?.recolored);
    return true;
  }

  keep(mesh: Placed, start: number, end: number) {
    if (this.same) this.hits.retain(mesh.highest);
    else for (let i = start; i < end; i++) this.write(mesh, i, mesh.slots[i]);
  }

  change(mesh: Placed, i: number) {
    if (this.same && !mesh.turned && !mesh.tinted && !mesh.renewed) this.hits.retain(mesh.slot);
    else this.write(mesh, i, mesh.slot);
  }

  private write({ draw: { parts, batched } }: Placed, i: number, slot: number) {
    const { hits, tint, numbers } = this, first = parts[0], copy = numbers ? numbers[i] : i;
    if (parts.length > 1) {
      hits.startGroup(slot);
      for (const part of parts) hits.add(hits.surface(part.hit!, part.start / 3, part.decal, part.side, part.layer), slot, tint, copy, this.id(part, i), true);
      return;
    }
    // The records of a batch begin at the triangles of the shape that its object has.
    const surface = batched ? hits.surface(first.hit!, batched.shapes[i]!.start / 3, first.decal, first.side, first.layer) : this.surface!;
    hits.add(surface, slot, tint, copy, this.id(first, i));
  }

  private id({ history }: TracedPart, i: number) {
    return this.ids ? history?.instances[i]?.id : undefined;
  }

  whole(mesh: Placed) {
    const { instances } = mesh.draw.deformed!;
    if (mesh.slot < 0) return;
    if (instances instanceof ObjectVertices) this.objects(mesh, instances);
    else this.copies(mesh);
  }

  private copies({ draw: { geometry, parts }, count, slot, packet }: Placed) {
    const { hits, tint } = this, { trianglesPerCopy } = packet!, length = geometry.index?.count ?? geometry.getAttribute("position").count;
    // One row can stand for all of them if they differ in nothing but their triangles.
    const shared = !!trianglesPerCopy && !this.ids && (!tint || !!parts[0].hit!.attr?.morphed);
    hits.startGroup(slot, trianglesPerCopy, shared);
    for (let i = 0; i < (shared ? 1 : count); i++) for (const part of parts) {
      const row = hits.surface(part.hit!, part.start / 3, part.decal, part.side, part.layer, (i * length) / 3);
      hits.add(row, slot, part.hit!.attr?.morphed ? undefined : tint, i, this.id(part, i), true);
    }
  }

  private objects({ draw: { parts: [part], batched }, runs, slot, frame, follows, kept, history }: Placed, { records }: ObjectVertices) {
    const { hits, ids, tint } = this, { hit, decal, side, layer } = part, { shapes, edits, mesh: { layout } } = batched!;
    const state = [hits.groupRow, edits, layout.version, tint, tint?.version, ...hits.surface(hit!, 0, decal, side, layer)];
    hits.startGroup(slot);
    if (records.same(frame, state) && follows && !(ids && (!kept || history?.recolored)))
      return hits.retainGroup(runs!.runs.length / 2 + runs!.objects.length);
    hits.addRuns(runs!.runs);
    for (const i of runs!.objects) {
      const first = shapes[i]!.start / 3;
      hits.add(hits.surface(hit!, first, decal, side, layer, layout.starts[i] / 3 - first), slot, tint, i, this.id(part, i), true);
    }
  }
}
