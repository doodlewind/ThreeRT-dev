import { interleavedHistoryWGSL, occlusionWGSL, sparseOcclusionWGSL } from "./lighting/occlusion.ts";
import type { planSampling } from "./settings/options.ts";
import { airCellEntries, airCellsWGSL, airRayEntries, airRaysWGSL } from "./lighting/light-volume.ts";
import { glossHistoryWGSL, probeEntries, probeHistoryWGSL, probeRaysWGSL } from "./lighting/probes.ts";
import { cellRaysWGSL, radianceEntries } from "./lighting/radiance.ts";
import { resolveWGSL } from "./lighting/ray-resolve.ts";
import { diffuseHistoryWGSL, receiverRaysWGSL } from "./lighting/receiver-rays.ts";
import { reflectionFilterWGSL } from "./lighting/reflection-filter.ts";
import { shadowHistoryWGSL, shadowsWGSL } from "./lighting/shadows.ts";
import { reprojectionWGSL } from "./lighting/temporal.ts";
import { thinFilterWGSL } from "./lighting/thin-reflections.ts";
import { fogRaysWGSL, fogSumWGSL } from "./lighting/volumetric-fog.ts";
import { type ViewProgram, hitEntries, type Entry } from "./view/program.ts";

/** The shader of one effect, and the passes it has in a view. */
export interface EffectShader {
  label: string;
  code: string;
  entries: Entry[];
}

/** Every effect of a view has a shader of its own, so that a driver compiles them side by side, and one that changes
 * leaves the others as they are. They share the pixels (view/pixels.ts) and the paths of the light (tracing/paths.ts). */
export function viewShaders(view: ViewProgram, plan: Pick<ReturnType<typeof planSampling>, "resolve" | "motion" | "accumulate">): EffectShader[] {
  const shaders: EffectShader[] = [];
  const add = (label: string, code: string, ...entries: Entry[]) => { shaders.push({ label: "ThreeRT " + label, code, entries }); };
  if (view.occlusion) add("occlusion", occlusionWGSL(view), "traceOcclusion");
  if (view.interleavedAO) add("sparse occlusion", sparseOcclusionWGSL(view), "occlude", ...(view.interleavedGI ? ["widenRows", "widenColumns"] as const : []));
  add("shadows", shadowsWGSL(view, view.cutoutPass ? "find" : undefined), "traceShadows");
  if (view.cutoutPass) add("cutouts", shadowsWGSL(view, "test"), "testCutouts");
  if (plan.resolve) add("resolve", resolveWGSL(view), "resolve");
  if (plan.motion) add("reprojection", reprojectionWGSL(view), "reproject");
  if (plan.accumulate) {
    add("shadow history", shadowHistoryWGSL(view), "accumulateShadows");
    const diffuse = view.interleavedGI ? interleavedHistoryWGSL : view.probes ? probeHistoryWGSL : diffuseHistoryWGSL;
    if (view.interleavedGI || view.paths) add("diffuse history", diffuse(view), "accumulateDiffuse");
    if (view.paths) add("reflection history", reflectionFilterWGSL(view), "accumulateReflections",
      ...(view.reflectionDenoising ? ["filterReflections"] as const : view.probes ? ["mixReflections"] as const : []));
    if (view.probes) add("gloss history", glossHistoryWGSL(view), "accumulateGloss");
  }
  // It makes the roughness of the glass, also without a denoiser.
  if (view.thinReflections) add("pane filter", thinFilterWGSL(view), "thinHorizontal", "thinVertical");
  if (view.radianceCache) add("radiance cache", cellRaysWGSL(view), ...radianceEntries);
  if (view.probes) add("probes", probeRaysWGSL(view), ...probeEntries);
  if (view.lightVolume) {
    add("light volume", airCellsWGSL(view), ...airCellEntries);
    add("light volume rays", airRaysWGSL(view), ...airRayEntries);
  }
  if (view.volumetricFog) {
    add("fog", fogRaysWGSL(view), "lightFog");
    add("fog sum", fogSumWGSL(view), "sumFog");
  }
  // Queue the most expensive one last.
  if (view.paths) add("receiver rays", receiverRaysWGSL(view), ...(view.materialBinning ? hitEntries : []), "indirectLight");
  return shaders;
}
