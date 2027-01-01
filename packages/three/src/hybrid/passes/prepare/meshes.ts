// Makes of every mesh of a scene what the camera and the rays have of it. The scene itself is gone through in gather.ts.
import * as THREE from "three/webgpu";
import type { HybridOptions } from "../../settings/options.ts";
import { reflectionInput, supportsAlbedo } from "../../shared/receiver.ts";
import { drawInstances } from "../../scene/attributes.ts";
import { BatchedObjects, isBatched } from "../../scene/batched.ts";
import { contentOf } from "../../scene/geometry-content.ts";
import { type OpaquePlan, OpaquePlans } from "../../scene/opaque-plan.ts";
import { setOutlinesApart } from "../../scene/outlines.ts";
import { facesOf, type PositionGroup, PositionGroups, sectionPacket, type Surface, transmits } from "../../scene/sections.ts";
import type { DrawRange } from "../../scene/triangles.ts";
import { problem } from "../../tables/diagnostics.ts";
import { traits } from "../../tables/materials/programs.ts";
import type { RayClusters } from "../../tables/rays/clusters.ts";
import type { Placing } from "../../tables/rays/placing.ts";
import type { CameraDraws } from "../../view/camera-draws.ts";
import type { TemporalFilter } from "../history/temporal.ts";
import { mirrorMask } from "../hits/alpha.ts";
import { cutoutMask } from "../hits/cutouts.ts";
import { deformationIssue, placedVertex } from "./deform.ts";
import type { Drawn, EffectObject, Part, Preview, View } from "./drawn.ts";
import type { ParticleBatch, ParticlePass } from "./particles.ts";
import { SectionSelection, type SelectionInput } from "./selection.ts";

export interface MeshInput extends SelectionInput {
  effects: NonNullable<HybridOptions["effects"]>;
  motion?: TemporalFilter["motion"];
  /** The paths meet nothing but solid surfaces. */
  solidPaths?: boolean;
  /** Rays may pass the backs of geometry that stands in for another one, and meet both sides of everything else. */
  closedProxies?: boolean;
  occlusion: boolean;
  /** Occlusion rays meet only what is not of a scene whose light is known. */
  stillOcclusion?: boolean;
  traceReflections?: boolean;
  materialGuides?: boolean;
}

/** Met by rays without being drawn (`threeRTTraced` is "only"), or about to be ("soon"). */
export function onlyTraced(o: THREE.Object3D) {
  const { threeRTTraced: t } = o.userData;
  return t === "only" || t === "soon";
}

export class SceneMeshes {
  /** In the order of the scene. */
  readonly visible: Drawn[] = [];
  /** Where in `visible` back faces are, which can be the outline of another mesh. */
  private readonly backs: number[] = [];
  private readonly input: Readonly<MeshInput>;
  private readonly placing: Placing;
  private readonly clusters?: RayClusters;
  private readonly selection: SectionSelection;
  private readonly plans = new OpaquePlans<Drawn>();
  private readonly positionGroups = new PositionGroups();
  private readonly sections = new WeakMap<object, Uint32Array>();
  private readonly batched = new WeakMap<THREE.BatchedMesh, BatchedObjects>();
  /** A mesh of `threeRTMorph` has been drawn. Its attachment stays: the pipelines depend on it. */
  private morphs = false;
  private camera!: CameraDraws;

  constructor(input: Readonly<MeshInput>, placing: Placing, clusters?: RayClusters) {
    this.input = input;
    this.clusters = clusters;
    this.placing = placing;
    this.selection = new SectionSelection(input);
  }

  /** `camera` hears what it draws. */
  begin(view: View, camera: CameraDraws) {
    this.camera = camera;
    if (view.preview) return;
    if (this.morphs) view.vertexMotion = true;
    this.visible.length = this.backs.length = 0;
  }

  add(view: View, o: THREE.Mesh, shadowOnly = false) {
    const { stats } = view;
    if (isBatched(o)) {
      let objects = this.batched.get(o);
      if (!objects) this.batched.set(o, objects = new BatchedObjects(o));
      this.addGroup(view, objects.begin(), undefined, undefined, undefined, shadowOnly, objects);
      return;
    }
    if (!view.preview && !view.inspector && !Array.isArray(o.material)) {
      const plan = this.plans.find(o, shadowOnly, this.input, view.sky);
      if (plan) {
        this.again(view, o, plan);
        return;
      }
    }
    const groups = this.positionGroups.split(o);
    if (!groups) this.addGroup(view, o, undefined, undefined, undefined, shadowOnly);
    else {
      const skipped = stats.skippedMeshes;
      for (const group of groups.values()) this.addGroup(view, o, undefined, undefined, group, shadowOnly);
      stats.skippedMeshes = skipped + Number(stats.skippedMeshes - skipped === groups.size);
    }
  }

  addEffect(view: View, o: EffectObject, batch: ReturnType<ParticlePass["add"]>) {
    if (!("reason" in batch)) return this.addGroup(view, batch.mesh, o, batch);
    const { index, attributes: { position } } = o.geometry;
    const row = view.inspector?.record(o, o.material as THREE.Material, -1, 0, index?.count ?? position?.count ?? 0, batch.reason);
    if (row) {
      row.issues[0].slot = batch.slot;
      row.issues[0].needs = batch.needs;
    }
    view.stats.skippedMeshes++;
  }

  /** The points of an effect as one mesh. */
  addPoints(view: View, mesh: THREE.InstancedMesh, o: EffectObject) { this.addGroup(view, mesh, o); }

  /** Once the scene has been gone through. */
  end({ preview, inspector, projections, hits }: View) {
    if (this.backs.length && !preview)
      setOutlinesApart(this.visible, this.backs, ({ parts }) => {
        for (const { diagnostic } of parts) if (diagnostic) inspector?.keep(diagnostic, "outline");
      });
    // A light can follow its caster in traversal order. Only count
    // projected shadows that survive the same layer test as submission.
    if (preview && projections) {
      for (const mesh of projections) if (hits.shadowLayers.caster(mesh)) preview.slots++;
    }
    this.selection.release();
  }

  dispose() {
    this.plans.clear();
    this.visible.length = 0;
    this.selection.release();
  }

  /** A mesh that is what it was in the last frame. */
  private again(view: View, o: THREE.Mesh, { shadowOnly, shown, material, geometry, reflectionSurface, draw }: Readonly<OpaquePlan<Drawn>>) {
    if (!drawInstances(o)) return;
    const { camera, visible, input: { motion, bounce, materialGuides } } = this;
    if (!shadowOnly) camera.receivers.set(o, shown);
    const part = draw.parts[0];
    if (!draw.mask && !motion) return;
    part.hit = draw.mask && bounce ? view.hits.reserve(material, geometry, o, part, undefined, undefined, false, geometry,
      geometry.drawRange) : undefined;
    part.history = undefined;
    draw.asks = this.clusters?.takes(draw) ? traits.clusters : 0;
    if (draw.asks) {
      view.hits.ask(draw.asks);
      view.hits.clusters = this.clusters;
    }
    if (!shadowOnly) {
      if (materialGuides && !camera.albedoSurfaces.has(shown) && supportsAlbedo(shown, o)) camera.albedoSurfaces.add(shown);
      if (reflectionSurface) {
        view.stats.reflectionGuide = true;
        camera.reflectionSurfaces.add(shown);
      }
      if (part.side === THREE.BackSide) this.backs.push(visible.length);
    }
    visible.push(draw);
  }

  /** The light of a prepared scene has its own shade in it. */
  private still(o: THREE.Mesh) {
    return !!this.input.stillOcclusion &&
      (o.userData.threeRTStill === true || this.selection.parts[0].material.userData.stillLit === true);
  }

  /** The categories of rays that meet the sections which have been selected. */
  private maskOf(o: THREE.Mesh, still: boolean) {
    const { shadows, bounce, occlusion, solidPaths } = this.input, { opaque, tinted, glass, layers, decals, mirrored, masked } = this.selection;
    // Bit 2 identifies solid occluders for both AO and a soft particle's
    // depth query. It must work with AO disabled and omit other emitters.
    let mask =
      (((opaque && o.castShadow) || tinted) && (shadows || bounce) ? 1 : 0) |
      (opaque && !still && (occlusion || bounce) ? 2 : 0) |
      ((opaque || glass || layers) && bounce ? 4 : 0) |
      (decals ? 8 : 0);
    // Pre-filter whole instances after either path budget runs out.
    // Both exhausted selects the existing solid mask. Only mixed draws
    // still need to reject individual candidate sections.
    if (bounce && !solidPaths && (opaque || layers)) mask |= 16;
    if (bounce && (opaque || glass)) mask |= 32;
    if (mirrored) mask = (mask & 1) | (bounce ? mirrorMask : 0);
    if (masked && mask & 1 && (!bounce || solidPaths)) mask |= cutoutMask;
    return mask;
  }

  private addGroup(view: View, o: THREE.Mesh, effect?: EffectObject, batch?: ParticleBatch, split?: PositionGroup, shadowOnly = false,
      batched?: BatchedObjects) {
    const { input, visible, camera, selection } = this, { motion, bounce } = input;
    const { hits, inspector, stats, preview } = view;
    const owner = split?.owner ?? o, record = this.placing.record(o);
    /** What the camera draws. */
    const drawn = batched?.source ?? o;
    if (!selection.select(view, o, effect, batch, split, shadowOnly, batched)) return;
    const { parts, pose, animated, colorMorph, glass, layers, tinted, opaque, masked, decals, triangles } = selection;
    if (opaque && !shadowOnly) camera.receive(drawn, parts, !split);
    const still = this.still(o);
    let mask = this.maskOf(o, still);
    // On a layer the camera does not draw: a shadow, or all that rays meet of something drawn from other meshes.
    if (shadowOnly) {
      if (!onlyTraced(o)) mask &= 1;
      if (!mask) return;
    }
    // Drawn, but met by no ray: small parts whose shape another mesh's geometry already has.
    if (o.userData.threeRTTraced === false) mask = 0;
    // The camera places the vertices of a batch itself.
    if (batched && !mask) parts[0].vertex = undefined;
    /** Its objects have vertices of their own. */
    const apart = !!batched && !!parts[0].vertex && placedVertex(o, parts[0].vertex);
    // A receiver-only mesh still needs its deformed positions in the prepass.
    if (!mask && !motion && !parts[0].vertex) return;
    const track = !shadowOnly && !!motion && opaque && !!parts[0].vertex && (!batched || apart);
    const ranges = batched && !preview ? batched.ranges() : parts;
    if (!ranges.length) return;
    const plain = preview || batch || animated ? o.geometry : this.placing.geometry.get(o);
    const source = preview || batch ? plain : this.placing.geometry.align(owner, plain, ranges);
    // An aligned geometry has nothing but what is drawn. The objects of a batch find their records by the whole shapes.
    const range = source === plain && !batched ? o.geometry.drawRange : undefined;
    const mixedGlass = glass && (opaque || layers || tinted);
    const previous = this.sections.get(owner);
    // Each object of a batch has the section of its shape.
    const sections = preview || batched ? undefined : sectionPacket(source, parts, mixedGlass, previous);
    if (sections && sections !== previous) this.sections.set(owner, sections);
    // It also matters to a program that reads it (`batchColor`).
    const fades = !!batched?.tinted && (layers || glass || masked ||
      !!hits.compileMaterial(parts[0].traced as Surface, o.geometry, drawInstances(o), o).fn?.inputs.tint);
    if (batched && !preview) {
      batched.place(parts[0], mixedGlass, fades);
      if (apart || (parts[0].traced as Surface).castShadowPositionNode) batched.arrange();
      if (apart && !batched.mesh.layout.vertices) return;
    }
    const draw: Drawn = { o, record, owner, geometry: source, content: contentOf(source), mask, asks: 0, faces: 0, parts, sections,
      triangles, deformed: undefined, batch, batched, shadowOnly, solid: false };
    if (!preview && parts[0].vertex && !this.deform(view, draw, track)) return;
    const { geometry, deformed } = draw;
    // The vertices of `threeRTMorph` move in the drawing pipeline, and the G-buffer tells how far.
    if (!preview && !shadowOnly && motion && !this.morphs) this.morphs = parts.some(p => !!p.material.userData?.threeRTMorph);
    // The camera still draws the see-through surface itself. This only finds the light for its reflection.
    if ((layers || glass) && input.traceReflections && !shadowOnly && !effect && !batch && camera.addPanes(drawn, parts, view.sky)) view.glass = true;
    if (this.morphs || (preview ? track : deformed?.track)) view.vertexMotion = true;
    const participates = mask !== 0, seen = participates && (bounce || masked || layers);
    if (participates) {
      const grouped = parts.length > 1 || !!batch || (preview ? !!parts[0].vertex && placedVertex(o, parts[0].vertex) : !!deformed?.instances);
      draw.asks = (layers ? traits.layers : 0) | (decals ? traits.decals : 0) | (tinted ? traits.tintedShadows : 0) | (fades ? traits.fades : 0) |
        (layers || masked || (glass && opaque) || (decals && (glass || opaque)) ? traits.candidates : 0) |
        (opaque && (layers || masked || glass || decals) ? traits.solidCandidates : 0) |
        (seen && grouped ? traits.groups : 0) | (seen && apart ? traits.runs : 0);
      hits.ask(draw.asks);
    }
    // A shadow projection replaces positionNode in local space. It must
    // neither move the camera mesh nor be intersected by AO and mirrors.
    const projects = parts.some(({ traced }) => (traced as Surface).castShadowPositionNode);
    const shadowVertex = mask & 1 && projects ? this.project(view, draw, source, range) : undefined;
    ({ mask } = draw);
    if (seen) {
      const instances = deformed?.instances, copies = batched ? undefined : instances?.count;
      for (const part of parts) {
        part.hit = hits.reserve(part.traced, geometry, o, part, batch, copies, colorMorph, source, instances ? undefined : range);
        if (batch && batch.plan.program.surface && !part.hit.info.fn) {
          stats.skippedMeshes++;
          if (part.diagnostic) inspector?.reject(part.diagnostic, "effect-input");
          batch.block = undefined;
          return;
        }
        deformed?.register(part.hit);
      }
    }
    if (participates && this.clusters?.takes(draw)) {
      hits.ask(traits.clusters);
      draw.asks |= traits.clusters;
      hits.clusters = this.clusters;
    }
    const reflectionSurface = opaque && !shadowOnly && this.guides(view, o, parts, !effect && !batch);
    if (preview) {
      this.estimate(preview, draw, shadowVertex, track);
      return;
    }
    if (effect) stats.effectInstances += batch?.count ?? (o as THREE.InstancedMesh).count;
    if (batch) stats.particleBatches++;
    draw.solid = opaque && !(layers || glass || decals || masked || tinted || effect || batch || shadowOnly);
    // Shadow rays that cull pass the backs of the proxies only: what moves among them may be open below, as a car is.
    const culled = input.closedProxies ? o.userData.threeRTTraced === "only" : mask & 2 || still;
    if (mask && culled) draw.faces = facesOf(parts, parts.length > 1 || !!deformed?.instances);
    if (!shadowOnly && parts[0].side === THREE.BackSide) this.backs.push(visible.length);
    visible.push(draw);
    if (!inspector && !effect && !batch && !batched && !split && !Array.isArray(o.material) && !(o instanceof THREE.SkinnedMesh) &&
        !o.morphTargetInfluences?.length && !(o instanceof THREE.InstancedMesh && o.morphTexture) &&
        o.onBeforeRender === THREE.Object3D.prototype.onBeforeRender && parts.length === 1 && opaque && !layers && !glass && !decals &&
        !masked && !tinted && !parts[0].vertex && !projects && !sections && source === o.geometry && geometry === o.geometry) {
      const [{ material, traced, group, start, count, side }] = parts;
      this.plans.keep(o, material, traced, input, view.sky, shadowOnly, reflectionSurface, {
        o, record, owner: o, geometry, content: draw.content, mask, asks: 0, faces: draw.faces,
        parts: [{ material, traced, group, start, count, side, discards: false }], triangles, shadowOnly, solid: !shadowOnly,
      });
    }
  }

  /** Puts the vertices of a mesh in their places on the GPU. False: it has data that a program cannot have. */
  private deform({ stats, inspector }: View, draw: Drawn, track: boolean) {
    const { o, parts, sections, owner, geometry } = draw, { instanceMorph, pose, colorMorph } = this.selection;
    const first = parts[0].traced as Surface;
    const deformed = draw.deformed = this.input.deformations.add(o, geometry, first, parts[0].vertex!, false, sections, owner, pose, track, parts);
    if (!deformed) {
      stats.skippedMeshes++;
      this.camera.refuse(o, parts[0].material);
      for (const part of parts) if (part.diagnostic) inspector?.reject(part.diagnostic, "position-data");
      return false;
    }
    draw.geometry = deformed.geometry;
    draw.content = contentOf(deformed.geometry);
    for (const { diagnostic, traced } of parts) {
      if (!diagnostic) continue;
      const { compiled } = diagnostic;
      if (first.displacementMap) compiled.push("displacementMap");
      if (first.positionNode) compiled.push("positionNode");
      if (first.vertexNode) compiled.push("vertexNode");
      if (instanceMorph) compiled.push("morphTexture");
      if (pose && o instanceof THREE.SkinnedMesh) compiled.push("skinning");
      if (pose && o.morphTargetInfluences?.length) compiled.push("morphTargetInfluences");
      if (colorMorph && traced.vertexColors) compiled.push("morphColor");
    }
    return true;
  }

  /** A caster of its own for shadows that fall from other places than the mesh is at. The rays of shadows then no longer meet
   * the mesh itself. */
  private project(view: View, draw: Drawn, source: THREE.BufferGeometry, range?: DrawRange) {
    const { hits, preview } = view, { o, record, owner, parts, sections, triangles, batched } = draw;
    const { copies, pose, colorMorph } = this.selection, { deformations } = this.input;
    const first = parts[0].traced as Surface, slot = "castShadowPositionNode";
    const same = first[slot] && first[slot] === first.positionNode && !first.vertexNode;
    const compiled = hits.compileMaterial(first, o.geometry, copies, o).result;
    const projection = compiled?.shadowVertex;
    const issue = deformationIssue(o, first, projection);
    const placed = !!projection && placedVertex(o, projection);
    const vertex = !same && !issue && projection ? projection : undefined;
    if (vertex && preview) {
      (view.projections ??= []).push(o);
      draw.mask &= ~1;
    }
    const caster = !preview && vertex ? deformations.add(o, source, first, vertex, true, sections, owner, pose, false, parts) : undefined;
    for (const { diagnostic: row, traced } of parts) {
      if (!row || !(traced as Surface)[slot]) continue;
      if ((same || caster) && traced === first) row.compiled.push(slot);
      else {
        row.coverage = "partial";
        const needs = compiled?.dropped.find(d => d.slot === slot)?.needs;
        row.issues.push(problem("node", slot, needs ?? [issue ?? "shadow position data"]));
      }
    }
    const asks = draw.asks & ~traits.groups | (placed || parts.length > 1 ? traits.groups : 0) | (placed && batched ? traits.runs : 0);
    if (vertex) hits.ask(asks);
    if (caster) {
      const { geometry, instances } = caster, projected: Part[] = [];
      for (const part of parts) {
        const hit = hits.reserve(part.traced, geometry, o, part, undefined, batched ? undefined : instances?.count, colorMorph, source,
          instances ? undefined : range);
        caster.register(hit);
        projected.push({ ...part, diagnostic: undefined, hit });
      }
      this.visible.push({ o, record, owner, geometry, content: contentOf(geometry), mask: 1, asks, parts: projected, sections, triangles,
        deformed: caster, batched, shadowOnly: true, caster: true });
      draw.mask &= ~1;
    }
    return vertex;
  }

  /** Has the camera write down what the rays have to know of these surfaces. Whether that is more than numbers of the material. */
  private guides({ sky, stats }: View, o: THREE.Mesh, parts: readonly Part[], plain: boolean) {
    const { traceReflections, materialGuides } = this.input, { albedoSurfaces, reflectionSurfaces } = this.camera;
    const albedo = materialGuides && plain;
    let found = false;
    if (!traceReflections && !albedo) return false;
    for (const part of parts) {
      if (part.layer || part.decal || transmits(part.traced)) continue;
      // A compiled Fn can reveal camera callbacks hidden by a closure.
      // Decide once per draw and use the same selection for the prepass.
      const updates = part.traced === part.material && part.hit?.info.entry.result?.cameraUpdates;
      if (albedo && !updates && !albedoSurfaces.has(part.material) && supportsAlbedo(part.material, o))
        albedoSurfaces.add(part.material);
      if (!traceReflections) continue;
      let input = reflectionInput(part.material, sky, o);
      if (input === "surface" && updates) input = "fallback";
      if (part.diagnostic) part.diagnostic.reflectionInput = input;
      if (input === "surface") {
        stats.reflectionGuide = found = true;
        reflectionSurfaces.add(part.material);
      }
    }
    return found;
  }

  /** What a draw will need of slots and shaders. `shadow`: the program that places its caster. */
  private estimate(preview: Preview, { o, mask, parts, owner }: Drawn, shadow: Part["vertex"], track: boolean) {
    const { copies, pose } = this.selection, { vertex } = parts[0], first = parts[0].traced as Surface;
    // Placed geometry shares a slot across all copies. Rigid instances
    // each need a transform in the secondary hit queue.
    const placed = !!vertex && placedVertex(o, vertex);
    if (mask) preview.slots += !placed && o instanceof THREE.InstancedMesh ? copies : 1;
    for (const program of [vertex, shadow]) {
      if (program)
        this.input.deformations.preview(preview.vertices, o, first, program, parts.map(part => part.hit), program !== vertex, owner, pose,
          track && program === vertex);
    }
  }
}
