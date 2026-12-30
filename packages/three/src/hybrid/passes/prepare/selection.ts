// Which sections of a mesh rays meet, and as what: solid, cut out, see-through, a decal. Each section has one material. One
// that rays cannot have is left out, and the others stay.
import * as THREE from "three/webgpu";
import type { HybridOptions } from "../../settings/options.ts";
import { drawInstances, storedVertices } from "../../scene/attributes.ts";
import type { BatchedObjects } from "../../scene/batched.ts";
import { decalSettings } from "../../scene/decals.ts";
import { mirroredOnly, unmarkedLimit } from "../../scene/effects.ts";
import { meshPose } from "../../scene/pose.ts";
import {
  blendLayer,
  drawSections,
  geometryIssue,
  hitMaterial,
  materialIssue,
  type PositionGroup,
  rayCutout,
  type Surface,
  transmits,
} from "../../scene/sections.ts";
import { missingCoverage } from "../../tables/bounce.ts";
import { compositeOnly, problem } from "../../tables/diagnostics.ts";
import type { ReflectionPass } from "../reflections/reflections.ts";
import { type DeformationPass, deformationIssue } from "./deform.ts";
import type { EffectObject, Part, View } from "./drawn.ts";
import type { ParticleBatch } from "./particles.ts";

export interface SelectionInput {
  renderer: THREE.WebGPURenderer;
  device: GPUDevice;
  deformations: DeformationPass;
  shadows: boolean;
  bounce: boolean;
  /** The rays that meet effects without a `threeRTEffect`. */
  effects: NonNullable<HybridOptions["effects"]>;
  /** False: transparent surfaces leave the light alone. */
  tintedShadows?: boolean;
  reflections?: ReflectionPass;
}

/** There is one of these, and the next mesh takes it over. */
export class SectionSelection {
  private readonly input: Readonly<SelectionInput>;
  private view!: View;
  private o!: THREE.Mesh;
  private effect?: EffectObject;
  private batch?: ParticleBatch;
  private batched?: BatchedObjects;
  private shadowOnly = false;
  private issue: ReturnType<typeof geometryIssue>;
  copies = 0;
  instanceMorph = false;
  pose = false;
  /** Vertices that only the GPU has take the same way as those of a pose. */
  animated = false;
  colorMorph = false;
  parts: Part[] = [];
  /** What there is among the parts. */
  glass = false;
  layers = false;
  tinted = false;
  opaque = false;
  masked = false;
  decals = false;
  /** All of them are effects that only the rays for reflections meet. */
  mirrored = false;
  triangles = 0;

  constructor(input: Readonly<SelectionInput>) {
    this.input = input;
  }

  /** Classifies the sections before anything is made of them. A failed material must not turn the other sections of the same
   * mesh into opaque occluders. False: there is nothing left. */
  select(view: View, o: THREE.Mesh, effect?: EffectObject, batch?: ParticleBatch, split?: PositionGroup, shadowOnly = false,
      batched?: BatchedObjects) {
    const copies = drawInstances(o);
    // Three emits no draw for an empty instance range. Skip it before
    // compiling a material or retaining the previous frame's geometry.
    if (!copies) return false;
    const issue = geometryIssue(o);
    const instanceMorph = o instanceof THREE.InstancedMesh && !!o.morphTexture;
    const pose = !issue && !batch && meshPose(o, this.input.device.limits);
    const animated = instanceMorph || pose || (!issue && !batch && !effect && storedVertices(o.geometry));
    this.view = view;
    this.o = o;
    this.effect = effect;
    this.batch = batch;
    this.batched = batched;
    this.shadowOnly = shadowOnly;
    this.copies = copies;
    this.issue = issue;
    this.instanceMorph = instanceMorph;
    this.pose = pose;
    this.animated = animated;
    this.colorMorph = animated && !!o.geometry.morphAttributes.color?.length;
    this.parts = [];
    this.glass = this.layers = this.tinted = this.opaque = this.masked = this.decals = false;
    this.mirrored = true;
    this.triangles = 0;
    if (split) for (const d of split.draws) this.visit(d.material, d.group, d.start, d.count);
    else drawSections(o, this.visit);
    if (this.parts.length) return true;
    view.stats.skippedMeshes++;
    return false;
  }

  /** Lets go of the scene. */
  release() {
    this.view = null as unknown as View;
    this.o = null as unknown as THREE.Mesh;
    this.effect = undefined;
    this.batch = undefined;
    this.batched = undefined;
    this.parts = [];
  }

  private readonly visit: Parameters<typeof drawSections>[1] = (material, group, start, count) => {
    const { renderer, effects, bounce, shadows, tintedShadows, deformations, reflections } = this.input;
    const { view, o, effect, batch, batched, shadowOnly, copies, issue, animated, colorMorph, parts } = this;
    const { hits, params, inspector, stats } = view;
    if (batch) count = batch.vertices;
    const decal = batch ? undefined : decalSettings(o, material);
    const shown = material as Surface;
    const traced = batch || effect ? material : hitMaterial(material);
    const m = traced as Surface;
    const layer = decal ? undefined : blendLayer(o, m, !!effect, unmarkedLimit[effects]);
    // A TSL Fn can discard inside an otherwise opaque color. Compile
    // once per layout before choosing opaque versus candidate sections.
    const placed = m.positionNode || m.vertexNode;
    const surface =
      !batch && !issue && (placed || m.colorNode || m.opacityNode || m.fragmentNode || m.alphaTestNode)
        ? hits.compileMaterial(m, o.geometry, copies, o)
        : undefined;
    const program = placed ? surface : undefined;
    const discards = !!surface?.fn?.discards;
    const vertex = program
      ? program.result?.vertex
      : !issue && (m.displacementMap || animated)
        ? deformations.displacement(m, animated)
        : undefined;
    const reason = compositeOnly(o, material)
      ? "overlay"
      : (issue ??
        (batched && group >= 0 ? "batched-mesh" : undefined) ??
        (program || m.displacementMap || animated ? deformationIssue(o, traced, vertex) : undefined) ??
        materialIssue(traced, bounce, decal, !!vertex || !!batch, layer) ??
        (layer && !bounce && !(layer !== "additive" && o.castShadow && shadows) ? "transparent" : undefined) ??
        (!Number.isInteger(start) ? "draw-range" : undefined) ??
        hits.alphaIssue(traced, o.geometry, layer, copies, batch, discards, colorMorph, surface, o));
    const diagnostic = inspector?.record(effect ?? batched?.source ?? o, material, group, start, count, reason);
    if (diagnostic && batched) diagnostic.instances = copies;
    if (!shadowOnly && !reason && o.receiveShadow && shadows && !layer && !decal && !transmits(m)) {
      if (typeof shown.receivedShadowNode === "function") diagnostic?.compiled.push("receivedShadowNode");
      if (shown.receivedShadowPositionNode) {
        if (view.origins || !reflections?.reuse || hits.textures.reserveOrigin()) {
          view.origins = view.customOrigin = true;
          diagnostic?.compiled.push("receivedShadowPositionNode");
        } else if (diagnostic) {
          diagnostic.coverage = "partial";
          diagnostic.issues.push(problem("texture", "receivedShadowPositionNode", ["shadow origin texture budget"]));
        }
      }
    }
    if (diagnostic && !reason && o.castShadow && m.castShadowNode && !renderer.shadowMap.transmitted) {
      diagnostic.coverage = "partial";
      diagnostic.issues.push(problem("shadow-transmission", "castShadowNode"));
    }
    if (diagnostic && effect) {
      diagnostic.instances = batch?.count ?? (o as THREE.InstancedMesh).count;
      if (batch && !reason)
        diagnostic.compiled.push(
          ...batch.plan.program.used.filter(slot =>
            ["positionNode", "scaleNode", "rotationNode", "sizeNode", "vertexNode"].includes(slot)
          )
        );
    }
    if (diagnostic && reason === "custom-alpha" && !batch) {
      const entry = surface ?? hits.compileMaterial(m, o.geometry, copies, o);
      const failed = missingCoverage(entry.result);
      diagnostic.issues[0].slot = failed?.slot;
      diagnostic.issues[0].needs = failed?.needs ?? [entry.failure ?? "camera-only coverage"];
    }
    if (diagnostic && program && (reason === "positionNode" || reason === "vertexNode")) {
      diagnostic.issues[0].slot = reason;
      diagnostic.issues[0].needs = program.result?.dropped.find(d => d.slot === reason)?.needs ?? [
        program.failure ?? (vertex ? "a mesh of its own (back faces are the outline of another one or a sky)" : "unknown vertex input"),
      ];
    }
    if (reason) return;
    if (!layer || !((effect || !blendLayer(o, m)) && mirroredOnly(effects, effect ?? o, m))) this.mirrored = false;
    // Transmissive surfaces participate in secondary paths only.
    if (decal) {
      if (diagnostic) diagnostic.role = "decal";
      params.decalDepth = Math.max(params.decalDepth, decal.depth);
      hits.decals = this.decals = true;
      stats.decalGroups++;
    } else if (layer) {
      this.layers = true;
      this.tinted ||= layer !== "additive" && o.castShadow && tintedShadows !== false;
      stats.transparentGroups++;
      if (diagnostic) {
        diagnostic.role = effect ? "effect" : "blend";
        diagnostic.coverage = "partial";
        diagnostic.issues.push(problem(effect ? "effect" : "blend"));
        if (effect && m.alphaToCoverage) diagnostic.issues.push(problem("effect-coverage", "alphaToCoverage"));
      }
    } else if (transmits(m)) this.glass = true;
    else this.opaque = true;
    if (m.castShadowNode && o.castShadow && renderer.shadowMap.transmitted && tintedShadows !== false) this.tinted = true;
    if (diagnostic) {
      for (const slot of ["alphaHash", "alphaToCoverage", "wireframe"] as const) {
        if (!m[slot] || (effect && slot === "alphaToCoverage")) continue;
        diagnostic.coverage = "partial";
        diagnostic.issues.push(problem("ray-coverage", slot));
      }
      if (layer === "custom") diagnostic.issues.push(problem("blend-rgb", "blending"));
    }
    if (discards) hits.discards.add(traced);
    if (discards || rayCutout(traced)) {
      this.masked = true;
      stats.maskedGroups++;
    }
    if (group >= 0) stats.materialGroups++;
    this.triangles += count / 3;
    // The screen-facing quad is generated geometry. An observer on the
    // opposite side of the camera still sees the front of a billboard.
    // Preserve the side of real meshes and explicit back-face draws.
    const side = effect && traced.side === THREE.FrontSide ? THREE.DoubleSide : traced.side;
    if (diagnostic && shadowOnly) diagnostic.role = "shadow";
    parts.push({
      material,
      traced,
      group,
      start,
      count,
      diagnostic,
      program: surface,
      decal,
      layer,
      side,
      discards,
      vertex: vertex ?? undefined,
    });
  };
}
