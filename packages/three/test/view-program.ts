import { planRayGrid } from "../src/hybrid/settings/options.ts";
import type { ViewProgram } from "../src/hybrid/view/program.ts";
import { viewShaders } from "../src/hybrid/view-shaders.ts";

/** A view with shadows and nothing else. */
export const shadowView: ViewProgram = {
  sampling: "sobol", radianceCache: false, screenProbes: false, filterIrradiance: false, reflectionDenoising: false, emitterFeedback: false,
  coverageRepair: false, filterFull: true, materialBinning: false, guide: false, thinReflections: false, lightVolume: false, volumetricFog: false,
  colored: false, tinted: false, extraShadows: false, origins: false, deformed: false, occlusion: false, interleavedAO: false,
  interleavedGI: false, cutoutPass: false, library: "", radianceLibrary: "", grid: planRayGrid({}), bounces: 1, motion: false, coverage: "",
};

/** The text of every shader of a view by its name, with shadows and what is asked for here. */
export function shadersOf(options: Partial<ViewProgram> = {}) {
  const view = { ...shadowView, ...options };
  const shaders = viewShaders(view, { resolve: true, motion: view.motion, accumulate: view.motion });
  return Object.fromEntries(shaders.map(({ label, code }) => [label, code]));
}
