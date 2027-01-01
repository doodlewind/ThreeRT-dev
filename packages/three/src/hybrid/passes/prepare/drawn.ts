/// <reference types="@webgpu/types" />
// What a frame, or a preview of one, is gathered into.
import type * as THREE from "three/webgpu";
import type { Shader } from "../../graph/shader.ts";
import type { RayEffects } from "../../scene/effects.ts";
import type { HybridStats } from "../../settings/options.ts";
import type { Sky } from "../../shared/receiver.ts";
import type { ViewParams } from "../../shared/view.ts";
import type { RayGroup } from "../../../streaming/group.ts";
import type { BounceMaterials } from "../../tables/bounce.ts";
import type { HybridDraw, HybridInspector } from "../../tables/diagnostics.ts";
import type { Lack } from "../../tables/materials/programs.ts";
import type { DirectLight } from "../../tables/lights/lights.ts";
import type { TracedMesh, TracedPart } from "../../tables/rays/reader.ts";
import type { MeshletVelocity, MeshletView } from "../../view/draws/meshlet.ts";
import type { DeformationPass } from "./deform.ts";
import type { ParticleBatch, ParticlePass } from "./particles.ts";

export type EffectObject = THREE.Sprite | THREE.Points | THREE.Mesh | THREE.Line;

export type Part = TracedPart & {
  diagnostic?: HybridDraw;
  program?: ReturnType<BounceMaterials["compileMaterial"]>;
  vertex?: NonNullable<ReturnType<DeformationPass["displacement"]>>;
};

/** One mesh to trace, or the part of it that moves with one material. */
export interface Drawn extends TracedMesh {
  mask: number;
  /** What it asks of the shader, besides its sections (`traits`). */
  asks: number;
  parts: Part[];
  deformed?: ReturnType<DeformationPass["add"]>;
  batch?: ParticleBatch;
  /** It stands for all shapes of this group. */
  group?: RayGroup;
}

interface ScenePrograms {
  hits: BounceMaterials;
  effects: RayEffects;
  particles: ParticlePass;
}

export interface Preview extends ScenePrograms {
  /** So many slots the ray scene will have. */
  slots: number;
  vertices: Map<string, () => Shader>;
}

export interface View extends ScenePrograms {
  stats: HybridStats;
  preview?: Preview;
  projections?: THREE.Mesh[];
  lights: DirectLight[];
  params: ViewParams;
  inspector?: HybridInspector;
  // Shadow layers are selected by a uniform, so lamps may change order.
  routed?: boolean;
  origins: boolean;
  customOrigin?: boolean;
  projection?: MeshletView;
  velocity?: MeshletVelocity;
  seedVelocity?: boolean;
  rasterPoses?: THREE.Mesh[];
  /** The environment the rays bring. */
  sky: Sky;
  /** The camera can see sharp glass or water, and anything see-through that takes light. */
  glass: boolean;
  air: boolean;
  vertexMotion: boolean;
  /** What the shader of the rays does not have yet. */
  lack?: Lack;
}
