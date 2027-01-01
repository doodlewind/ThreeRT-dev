/// <reference types="@webgpu/types" />
import type { RayProbe } from "./counters.ts";
import type { ShadowTint } from "../passes/hits/alpha.ts";
import type { RayGrid, RaySampling } from "../settings/options.ts";
import type { Kernel } from "../graph/shader.ts";
import type { Denoiser, SignalPlan } from "./signals.ts";

/** The switch of every feature (feature.ts). Its class decides it. */
export interface FeatureSwitches {
  /** Ambient occlusion with rays in a few cells, which the resolve spreads. */
  interleavedAO: boolean;
  /** Sharp glass and water have reflections of their own. */
  thinReflections: boolean;
  /** Traced surfaces share their light. */
  radianceCache: boolean;
  /** The diffuse light comes from probes. */
  screenProbes: boolean;
  /** See-through surfaces take their indirect light from cells in the air. */
  lightVolume: boolean;
  /** The fog of the scene has the light in the air for its color. */
  volumetricFog: boolean;
}
export type FeatureName = keyof FeatureSwitches;

/** The switches of the visibility shaders. Together they are the key of a view's program, the options that its text
 * is written with, and what decides its passes. What never changes within a renderer is not a switch. */
export interface VisibilityVariant extends FeatureSwitches {
  /** Takes out the noise of the rays. */
  denoiser: Denoiser;
  sampling: RaySampling;
  /** Rays of the receivers bring diffuse light. */
  diffuseRays: boolean;
  /** Without probes, the history blurs the new diffuse light over its neighbours. */
  filterIrradiance: boolean;
  /** Reflections have a history of their own. */
  reflectionDenoising: boolean;
  emitterFeedback: boolean;
  /** The hits wait in a queue and are shaded by material. */
  materialBinning: boolean;
  /** Reflections follow the normal map and the roughness of each pixel. */
  guide: boolean;
  /** Shadows have a layer with the color for each light. */
  colored: boolean;
  /** What transparent surfaces do to the shadow rays. */
  shadowTint: ShadowTint;
  /** The slots that every pixel has for the lights that reach it, or zero where up to three lights have a channel each. */
  lightSlots: number;
  /** Shadow rays start from a surface of their own. */
  origins: boolean;
  /** Vertices bring their own motion. */
  deformed: boolean;
  /** Ambient occlusion with rays in every shadow cell. */
  occlusion: boolean;
  /** Those rays look for what moves through a scene whose light is known. The third channel has its share of the lamps. */
  stillOcclusion: boolean;
  /** The interleaved ray also brings light back. */
  interleavedGI: boolean;
  /** Cut-outs are tested in a second dispatch. */
  cutoutPass: boolean;
  /** Reflections show solid surfaces only. */
  solidReflections: boolean;
}

/** Whose light a path brings, which decides what it asks of the radiance cache. */
export type PathUse = "receivers" | "cells" | "probes";

/** What the shaders of a view are written from. Each of them is a program of its own, for one effect. */
export interface ViewProgram extends VisibilityVariant {
  /** The functions that the path tracer has too, and those of its radiance cache. */
  library: string;
  radianceLibrary: string;
  grid: RayGrid;
  /** Pixels from one screen probe to the next. */
  probeSpacing: number;
  signals: SignalPlan;
  bounces: number;
  /** The motion of every pixel is known. */
  motion: boolean;
  /** Metres that traced geometry can enclose the drawn surface by. */
  proxyTolerance?: number;
  /** That geometry is closed and shows its front to the outside, so shadow rays pass its backs. */
  closedProxies?: boolean;
  /** How many cells around its own a pixel takes the light of the rays from. */
  raySpread?: number;
  /** From this roughness on a surface has no rays for its reflections. */
  reflectionRoughness?: number;
  /** The test of cut-outs and layers in the way of a ray, or nothing where all is solid. */
  coverage: string;
  /** What lamps project, for the light in the air. It follows after the coverage. Nothing where no lamp does. */
  pictures: string;
  /** The same test and the shading of what a ray hits, where there is indirect light. */
  paths?: (use: PathUse, queued?: boolean, solid?: boolean) => string;
  counters?: Pick<RayProbe, "sampling">;
}

/** The shader of one effect. Its passes have labels, by the names of their functions. */
export interface EffectShader {
  label: string;
  code: string;
  passes: Readonly<Record<string, string>>;
}

/** The passes of the view itself. Those of a feature stand in its class. */
export const passLabels = {
  pickLights: "light slots",
  traceShadows: "shadows",
  traceOcclusion: "occlusion",
  resolve: "resolve",
  reproject: "reproject",
  accumulateShadows: "shadow history",
  accumulateDiffuse: "diffuse history",
  accumulateReflections: "reflection history",
  filterReflections: "reflection denoise",
  accumulateGloss: "gloss history",
  mixReflections: "reflection mix",
  traceHits: "trace hits",
  tracePanes: "trace glass hits",
  hitOffsets: "hit offsets",
  groupHits: "group hits",
  shadeHits: "shade hits",
  indirectLight: "indirect light",
  lightPanes: "glass light",
  testCutouts: "cutouts",
} as const;
export type Entry = keyof typeof passLabels;

/** The passes that put waiting hits in order, for everyone who has a queue. */
export type SortKernels = Record<"hitOffsets" | "groupHits", Kernel>;
type HitBatch = SortKernels & Record<"traceHits" | "shadeHits" | "indirectLight", Kernel>;
export type Batch = Partial<Record<Exclude<Entry, keyof HitBatch>, Kernel>> & { indirectLight?: Kernel; traceShadows: Kernel } &
  (HitBatch | { traceHits?: undefined });
