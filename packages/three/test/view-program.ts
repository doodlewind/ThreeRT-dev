import { planRayGrid } from "../src/hybrid/settings/options.ts";
import type { ViewProgram } from "../src/hybrid/shared/program.ts";
import { planSignals } from "../src/hybrid/shared/signals.ts";
import { viewShaders } from "../src/hybrid/passes/shaders.ts";

/** A view with shadows and nothing else. */
export const shadowView: ViewProgram = {
  denoiser: "spatial", sampling: "sobol", radianceCache: false, screenProbes: false, diffuseRays: true, filterIrradiance: false, reflectionDenoising: false, emitterFeedback: false,
  materialBinning: false, guide: false, thinReflections: false, lightVolume: false, volumetricFog: false,
  colored: false, shadowTint: "none", lightSlots: 0, origins: false, deformed: false, occlusion: false, stillOcclusion: false, interleavedAO: false,
  interleavedGI: false, cutoutPass: false, solidReflections: false, library: "", oneSided: true, radianceLibrary: "", grid: planRayGrid({}), probeSpacing: 16,
  signals: { shadows: { source: "0 slots", denoiser: "spatial" } }, bounces: 1, motion: false, coverage: "",
};

/** How a view with rays for all of its light makes that, with a history here unless `options` says otherwise. */
export const signalsOf = (options: Partial<ViewProgram> = {}, indirect = true) =>
  planSignals({ ...shadowView, denoiser: "temporal", ...options }, indirect);

/** The text of every shader of a view by its name, with shadows and what is asked for here. */
export function shadersOf(options: Partial<ViewProgram> = {}) {
  const view: ViewProgram = { ...shadowView, denoiser: options.motion ? "temporal" : "spatial", ...options };
  const shaders = viewShaders({ ...view, signals: planSignals(view, !!view.paths) });
  return Object.fromEntries(shaders.map(({ label, code }) => [label, code]));
}
