import type { BounceMaterials } from "./tracing/bounce.ts";
import { featureTables, reportFeatures } from "./features.ts";
import { effectiveSampling, type HybridStats, type planSampling } from "./settings/options.ts";
import { supportsEmitterFeedback } from "./lights/emitter-feedback.ts";
import type { FeatureSwitches, SignalSources, VisibilityVariant } from "./view/program.ts";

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
  /** A display provider denoises. */
  joint: boolean;
  /** The light of the last frame is kept here. */
  history: boolean;
  /** Rays that miss see the environment. */
  sky: boolean;
  lights: number;
  guide: boolean;
  origins: boolean;
  deformed: boolean;
}

/** Each switch with all that it needs. One that would make no difference stays off, so that equal programs share a key. */
export function visibilityVariant(setup: VariantSetup, view: VariantView): VisibilityVariant {
  const { limits, plan } = setup, { hits, history, lights, features } = view;
  const indirect = !!hits.paths;
  const { materialBinning, tintedShadows: tinted } = hits;
  const extraShadows = lights > 3, colored = tinted && lights > 0;
  const buffers = view.buffers + featureTables(features);
  const coverageRepair = setup.coverageRepair && indirect && buffers < limits.maxStorageBuffersPerShaderStage;
  return {
    ...features,
    sampling: effectiveSampling(plan.requested, history),
    filterIrradiance: setup.diffuse && indirect && !features.screenProbes && history,
    reflectionDenoising: setup.reflectionDenoising && indirect && history,
    // Observing a source needs the first hit and its sampler in the same invocation.
    emitterFeedback: setup.emitterFeedback && indirect && history && !materialBinning &&
      supportsEmitterFeedback(limits, buffers + Number(coverageRepair)),
    coverageRepair,
    // Whatever has full detail goes to a joint provider as it was traced.
    filterFull: plan.filter !== "off" && !(view.joint && plan.grid.mixed),
    materialBinning,
    guide: view.guide && indirect,
    colored,
    tinted,
    extraShadows,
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

export function signalSources(variant: VisibilityVariant, indirect: boolean): SignalSources {
  const { screenProbes, reflectionDenoising, occlusion, interleavedAO, interleavedGI } = variant, rays = screenProbes ? "probes" : "rays";
  return {
    // With the light, these rays see how open the sky is, and not only what is near.
    occlusion: interleavedGI ? "sky" : interleavedAO ? "sparse rays" : occlusion ? "rays" : undefined,
    diffuse: interleavedGI ? "sparse rays" : indirect ? rays : undefined,
    reflections: indirect ? rays + (reflectionDenoising ? ", filtered" : "") : undefined,
  };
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
