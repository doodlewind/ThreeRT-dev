import type { RayGrid, RaySampling } from "../settings/options.ts";
import type { VisibilityVariant } from "./program.ts";

/** Who takes the noise out of a signal. "temporal" is ours and has a history here, "spatial" is ours and looks at this
 * frame alone. The display provider has a history of its own. */
export type Denoiser = "temporal" | "spatial" | "provider" | "off";

/** Our filters take the noise out. */
export const filteredHere = (denoiser: Denoiser) => denoiser === "temporal" || denoiser === "spatial";
/** The noise of several frames averages out, wherever that happens. */
export const averagesFrames = (denoiser: Denoiser) => denoiser === "temporal" || denoiser === "provider";

/** The rays of a frame: where they start, how they are drawn, and who takes out their noise. */
export interface RayPlan {
  readonly denoiser: Denoiser;
  readonly grid: RayGrid;
  readonly sampling: RaySampling;
  /** A grid that is finer than the options ask for spreads the rays of a cell over its pixels. This is what one gets. */
  readonly spread: Readonly<Record<"shadow" | "diffuse" | "reflection", number>>;
}

export interface Signal {
  /** How it is made. What was made in another way is no past for it. */
  readonly source: string;
  readonly denoiser: Denoiser;
}

/** How a frame makes each part of its light, or nothing where it has none. */
export interface SignalPlan {
  readonly shadows: Signal;
  readonly occlusion?: Signal;
  readonly diffuse?: Signal;
  /** What the probes give to the reflections. */
  readonly gloss?: Signal;
  readonly reflections?: Signal;
}

/** The one place that decides it. The shaders, the passes and the histories follow. */
export function planSignals(variant: VisibilityVariant, indirect: boolean): SignalPlan {
  const { denoiser, sampling, screenProbes, diffuseRays, occlusion, interleavedAO, interleavedGI, lightSlots } = variant;
  const rays = (source: string): Signal => ({ source, denoiser });
  // Probes average rays of their own, which no provider knows of.
  const probes: Signal | undefined = indirect && screenProbes ? { source: "probes", denoiser: "temporal" } : undefined;
  return {
    shadows: rays(`${lightSlots} slots`),
    // With the light, these rays see how open the sky is, and not only what is near.
    occlusion: interleavedGI ? rays("sky") : interleavedAO ? rays("sparse rays") : occlusion ? rays("rays") : undefined,
    diffuse: interleavedGI ? rays("sparse rays") : probes ??
      // Adaptive sampling keeps the errors of the reflections in this history.
      (indirect && (diffuseRays || sampling === "adaptive") ? rays("rays") : undefined),
    gloss: probes,
    // They leave out what the probes bring.
    reflections: indirect ? rays(probes ? "rays beside probes" : "rays") : undefined,
  };
}
