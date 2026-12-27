import type { BounceMaterials } from "./tracing/bounce.ts";
import { featureTables, reportFeatures } from "./features.ts";
import type { HybridStats, planSampling } from "./settings/options.ts";
import { supportsEmitterFeedback } from "./lights/emitter-feedback.ts";
import type { FeatureSwitches, VisibilityVariant } from "./view/program.ts";
import type { RayPlan } from "./view/signals.ts";

/** What a renderer has been set up with. */
export interface VariantSetup {
  limits: GPUSupportedLimits;
  plan: ReturnType<typeof planSampling>;
  bounce: boolean;
  diffuse: boolean;
  occlusion: boolean;
  reflectionDenoising: boolean;
  emitterFeedback: boolean;
  coverageRepair: boolean;
  cutouts: boolean;
}

/** What a view brings with it. */
export interface VariantView {
  hits: Pick<BounceMaterials, "paths" | "coverage" | "materialBinning" | "tintedShadows">;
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
  const { materialBinning, tintedShadows: tinted } = hits;
  const colored = tinted && lights > 0;
  const buffers = view.buffers + featureTables(features);
  const coverageRepair = setup.coverageRepair && rays.grid.hasHalf && indirect && buffers < limits.maxStorageBuffersPerShaderStage;
  return {
    ...features,
    denoiser: rays.denoiser,
    sampling: rays.sampling,
    filterIrradiance: setup.diffuse && indirect && !features.screenProbes && history,
    reflectionDenoising: setup.reflectionDenoising && indirect && history,
    // Observing a source needs the first hit and its sampler in the same invocation.
    emitterFeedback: setup.emitterFeedback && indirect && history && !materialBinning &&
      supportsEmitterFeedback(limits, buffers + Number(coverageRepair)),
    coverageRepair,
    materialBinning,
    guide: view.guide && indirect,
    colored,
    tinted,
    lightSlots,
    origins: view.origins,
    deformed: view.deformed,
    occlusion: setup.occlusion && !features.interleavedAO,
    interleavedGI: features.interleavedAO && plan.interleavedGI && view.sky,
    cutoutPass: setup.cutouts && !!hits.coverage && !indirect && !tinted,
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
  stats.coloredShadows = variant.tinted && stats.lights > 0;
  stats.interleavedGI = variant.interleavedGI;
  stats.cutoutPass = variant.cutoutPass;
}
