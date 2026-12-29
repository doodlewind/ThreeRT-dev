import type { BounceMaterials } from "../tables/bounce.ts";
import { featureTables, reportFeatures } from "./features.ts";
import type { HybridStats, planSampling } from "../settings/options.ts";
import { supportsEmitterFeedback } from "./reflections/emitter-feedback.ts";
import { queueTables } from "./hits/hit-queue.ts";
import type { FeatureSwitches, VisibilityVariant } from "../shared/program.ts";
import type { RayPlan } from "../shared/signals.ts";

/** What a renderer has been set up with. */
export interface VariantSetup {
  limits: GPUSupportedLimits;
  plan: ReturnType<typeof planSampling>;
  bounce: boolean;
  diffuse: boolean;
  occlusion: boolean;
  stillOcclusion: boolean;
  reflectionDenoising: boolean;
  emitterFeedback: boolean;
  cutouts: boolean;
  solidReflections: boolean;
}

/** What a view brings with it. */
export interface VariantView {
  hits: Pick<BounceMaterials, "paths" | "coverage" | "materialBinning" | "shadowTint">;
  /** The features that it gets. */
  features: FeatureSwitches;
  /** Storage buffers of the rays, before any of the optional ones. */
  buffers: number;
  rays: RayPlan;
  /** Rays that miss see the environment. */
  sky: boolean;
  lights: number;
  lightSlots: number;
  guide: boolean;
  origins: boolean;
  deformed: boolean;
}

/** Each switch with all that it needs. One that would make no difference stays off, so that equal programs share a key. */
export function visibilityVariant(setup: VariantSetup, view: VariantView): VisibilityVariant {
  const { limits, plan } = setup, { hits, rays, lights, lightSlots, features } = view;
  const indirect = !!hits.paths, history = rays.denoiser === "temporal";
  const { materialBinning, shadowTint } = hits;
  const buffers = view.buffers + featureTables(features);
  return {
    ...features,
    denoiser: rays.denoiser,
    sampling: rays.sampling,
    diffuseRays: setup.diffuse && indirect && !features.screenProbes,
    filterIrradiance: setup.diffuse && indirect && !features.screenProbes && history,
    reflectionDenoising: setup.reflectionDenoising && indirect && history,
    emitterFeedback: setup.emitterFeedback && indirect && history &&
      supportsEmitterFeedback(limits, buffers + (materialBinning ? queueTables : 0)),
    materialBinning,
    guide: view.guide && indirect,
    colored: shadowTint === "color" && lights > 0,
    shadowTint,
    lightSlots,
    origins: view.origins,
    deformed: view.deformed,
    occlusion: setup.occlusion && !features.interleavedAO,
    stillOcclusion: setup.occlusion && setup.stillOcclusion,
    interleavedGI: features.interleavedAO && plan.interleavedGI && view.sky,
    cutoutPass: setup.cutouts && !!hits.coverage && (!indirect || setup.solidReflections) && shadowTint === "none",
    solidReflections: setup.solidReflections && indirect && !!hits.coverage,
  };
}

export function variantKey(variant: VisibilityVariant) {
  return Object.values(variant).map(value => typeof value === "boolean" ? Number(value) : value).join("");
}

/** Tells the application what became of the options that it has set. */
export function reportVariant(stats: HybridStats, variant: VisibilityVariant) {
  reportFeatures(stats, variant);
  stats.raySampling = variant.sampling;
  stats.materialBinning = variant.materialBinning;
  stats.coloredShadows = variant.colored;
  stats.interleavedGI = variant.interleavedGI;
  stats.cutoutPass = variant.cutoutPass;
}
