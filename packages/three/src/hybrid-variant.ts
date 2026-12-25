import type { BounceMaterials } from "./hybrid-bounce.ts";
import type { RayProbe } from "./hybrid-counters.ts";
import { effectiveSampling, type HybridStats, type planSampling, type RayGrid } from "./hybrid-options.ts";
import { supportsEmitterFeedback } from "./hybrid-emitter-feedback.ts";
import { probeBuffers } from "./hybrid-probes.ts";
import type { RaySampling } from "./hybrid-sampling.ts";

/** The switches of the visibility shaders. Together they are the key of a view's program, the options that its text
 * is written with, and what decides its passes. What never changes within a renderer is not a switch. */
export interface VisibilityVariant {
  sampling: RaySampling;
  /** Traced surfaces share their light. */
  radianceCache: boolean;
  /** The diffuse light comes from probes. */
  probes: boolean;
  /** Without probes, the history blurs the new diffuse light over its neighbours. */
  filterIrradiance: boolean;
  /** Reflections have a history of their own. */
  reflectionDenoising: boolean;
  emitterFeedback: boolean;
  coverageRepair: boolean;
  /** Signals with a ray for each pixel also go through the spatial filter. */
  filterFull: boolean;
  /** The hits wait in a queue and are shaded by material. */
  materialBinning: boolean;
  /** Reflections follow the normal map and the roughness of each pixel. */
  guide: boolean;
  thinReflections: boolean;
  /** Fog lit by the shadow lights. */
  scattering: boolean;
  /** Shadows have layers for their color and for the lights after the third. */
  colored: boolean;
  /** Transparent surfaces tint the shadow rays. */
  tinted: boolean;
  extraShadows: boolean;
  /** Shadow rays start from a surface of their own. */
  origins: boolean;
  /** Vertices bring their own motion. */
  deformed: boolean;
  /** Ambient occlusion with rays in every shadow cell. */
  occlusion: boolean;
  /** Ambient occlusion with rays in a few cells, which the resolve spreads. */
  interleavedAO: boolean;
  /** The interleaved ray also brings light back. */
  interleavedGI: boolean;
  /** Cut-outs are tested in a second dispatch. */
  cutoutPass: boolean;
}

/** Whose light a path brings, which decides what it asks of the radiance cache. The receivers can also queue their hits. */
export type PathUse = "receivers" | "queue" | "cells" | "probes";

/** What the shaders of a view are written from. Each of them is a program of its own, for one effect. */
export interface ViewProgram extends VisibilityVariant {
  /** The functions that the path tracer has too, and those of its radiance cache. */
  library: string;
  radianceLibrary: string;
  grid: RayGrid;
  bounces: number;
  /** The motion of every pixel is known. */
  motion: boolean;
  /** The test of cut-outs and layers in the way of a ray, or nothing where all is solid. */
  coverage: string;
  /** The same test and the shading of what a ray hits, where there is indirect light. */
  paths?: (use: PathUse) => string;
  counters?: Pick<RayProbe, "sampling">;
}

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
  hits: Pick<BounceMaterials, "paths" | "coverage" | "materialBinning" | "tintedShadows" | "sharesRadiance" | "usesProbes" | "media">;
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
  thinReflections: boolean;
  origins: boolean;
  deformed: boolean;
}

/** Each switch with all that it needs. One that would make no difference stays off, so that equal programs share a key. */
export function visibilityVariant(setup: VariantSetup, view: VariantView): VisibilityVariant {
  const { limits, plan } = setup, { hits, history, lights } = view;
  const indirect = !!hits.paths;
  const { materialBinning, sharesRadiance: radianceCache, usesProbes: probes, tintedShadows: tinted } = hits;
  const extraShadows = lights > 3, colored = extraShadows || (tinted && lights > 0);
  const buffers = view.buffers + Number(radianceCache) + probeBuffers * Number(probes);
  const coverageRepair = setup.coverageRepair && indirect && buffers < limits.maxStorageBuffersPerShaderStage;
  // The interleaved rays are worth a dispatch where only the shadows are traced besides.
  const interleavedGI = plan.interleavedGI && !indirect && history && view.sky;
  const interleavedAO = interleavedGI || (plan.interleavedAO && !indirect && history && setup.occlusion);
  const occlusion = setup.occlusion && !interleavedAO;
  return {
    sampling: effectiveSampling(plan.requested, history),
    radianceCache,
    probes,
    filterIrradiance: setup.diffuse && indirect && !probes && history,
    reflectionDenoising: setup.reflectionDenoising && indirect && history,
    // Observing a source needs the first hit and its sampler in the same invocation.
    emitterFeedback: setup.emitterFeedback && indirect && history && !materialBinning &&
      supportsEmitterFeedback(limits, buffers + Number(coverageRepair)),
    coverageRepair,
    // Whatever has full detail goes to a joint provider as it was traced.
    filterFull: plan.filter !== "off" && !(view.joint && plan.grid.mixed),
    materialBinning,
    guide: view.guide && indirect,
    thinReflections: view.thinReflections && indirect,
    scattering: setup.bounce && hits.media.scattering && limits.maxStorageTexturesPerShaderStage >= 4 + Number(colored),
    colored,
    tinted,
    extraShadows,
    origins: view.origins,
    deformed: view.deformed,
    occlusion,
    interleavedAO,
    interleavedGI,
    cutoutPass: setup.cutouts && !!hits.coverage && !indirect && !tinted,
  };
}

export function variantKey(variant: VisibilityVariant) {
  return Object.values(variant).map(value => typeof value === "boolean" ? Number(value) : value).join("");
}

/** How a view makes each signal, or nothing where it has none. One that was made in another way is no history for it. */
export interface SignalSources { occlusion?: string; diffuse?: string; reflections?: string }

export function signalSources(variant: VisibilityVariant, indirect: boolean): SignalSources {
  const { probes, reflectionDenoising, occlusion, interleavedAO, interleavedGI } = variant, rays = probes ? "probes" : "rays";
  return {
    // With the light, these rays see how open the sky is, and not only what is near.
    occlusion: interleavedGI ? "sky" : interleavedAO ? "sparse rays" : occlusion ? "rays" : undefined,
    diffuse: interleavedGI ? "sparse rays" : indirect ? rays : undefined,
    reflections: indirect ? rays + (reflectionDenoising ? ", filtered" : "") : undefined,
  };
}

/** Tells the application what became of the options that it has set. */
export function reportVariant(stats: HybridStats, variant: VisibilityVariant) {
  stats.raySampling = variant.sampling;
  stats.radianceCache = variant.radianceCache;
  stats.screenProbes = variant.probes;
  stats.materialBinning = variant.materialBinning;
  stats.fogScattering = variant.scattering;
  stats.coloredShadows = variant.tinted && stats.lights > 0;
  stats.interleavedAO = variant.interleavedAO;
  stats.interleavedGI = variant.interleavedGI;
  stats.cutoutPass = variant.cutoutPass;
}
