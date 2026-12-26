/// <reference types="@webgpu/types" />
import type * as THREE from "three/webgpu";
import type { HybridOptions, HybridStats, planSampling } from "../settings/options.ts";
import type { EffectShader, FeatureSwitches, ViewProgram } from "./program.ts";

// A feature is a part of the picture that can be there or not, such as the light in the air, or fog. One class holds all
// of it: when it runs, its shaders with the names of their passes, its memory and its past. `features.ts` lists them, and
// `pass.ts` puts their passes in order.

/** What a renderer has been set up with. */
export interface FeatureSetup {
  device: GPUDevice;
  options: HybridOptions;
  plan: ReturnType<typeof planSampling>;
  /** Rays bring light back, and for which of the two. */
  bounce: boolean;
  diffuse: boolean;
  reflections: boolean;
  occlusion: boolean;
}

/** What is in the scene of a frame, and what its materials leave of the textures. */
export interface FeatureScene {
  scene: THREE.Scene;
  /** The fog of the scene, if the rays know its kind. */
  fog: boolean;
  /** The camera can see sharp glass or water, and anything see-through that takes light. */
  glass: boolean;
  air: boolean;
  /** A display provider denoises. */
  joint: boolean;
  limits: GPUSupportedLimits;
  textures: { reserveGuides(count: number): boolean };
  /** Textures that the rays read besides those of the materials, and those that they write. */
  guides: number;
  outputs: number;
}

/** What a view can offer. */
export interface FeatureView {
  limits: GPUSupportedLimits;
  /** Storage buffers of the rays, before any of the optional ones. */
  buffers: number;
  /** One more is for the repair of holes. */
  repair: boolean;
  /** There is a denoiser with a history, and it is ours in this frame. */
  temporal: boolean;
  history: boolean;
  /** A display provider denoises. */
  joint: boolean;
  /** Rays that miss see the environment. */
  sky: boolean;
  width: number;
  height: number;
  /** Takes the reason why a feature is off. */
  stats: HybridStats;
}

export interface Feature {
  /** Whether the scene has something for it. Those that build on it have been asked already. */
  wanted(scene: FeatureScene, others: Readonly<FeatureSwitches>): boolean;
  /** Takes the textures that it needs, before those of the materials are laid out. */
  reserve?(scene: FeatureScene): boolean;
  /** Whether the view has room for it. What it builds on has been decided already. */
  allowed(view: FeatureView, others: Readonly<FeatureSwitches>): boolean;
  /** It does not run in this frame. */
  rest(): void;
  /** The past is of no use, as after a cut. */
  invalidate(): void;
  /** The light of the sun or of the sky has jumped. */
  lightJumped(): void;
  /** How much memory it has. */
  report(stats: HybridStats): void;
  dispose(): void;
}

/** The class of a feature. */
export interface FeatureKind {
  /** Nothing where the setup has no use for it. */
  create(setup: FeatureSetup): Feature | undefined;
  shaders(view: ViewProgram): EffectShader[];
  /** Storage buffers that it adds to the rays of the receivers. */
  readonly tables?: number;
  /** Once the scene had something for it, its shaders stay, so that it can come and go without compiling again.
   * Meanwhile it rests, or it runs and finds nothing. */
  readonly stays?: "resting" | "running";
}
