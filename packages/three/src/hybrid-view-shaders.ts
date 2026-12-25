import { hitEntries, type Entry } from "./hybrid-pipelines.ts";
import { interleavedHistoryWGSL, occlusionWGSL, sparseOcclusionWGSL } from "./hybrid-occlusion.ts";
import type { planSampling } from "./hybrid-options.ts";
import { probeEntries, probeHistoryWGSL, probeRaysWGSL } from "./hybrid-probes.ts";
import { cellRaysWGSL, radianceEntries } from "./hybrid-radiance.ts";
import { resolveWGSL } from "./hybrid-ray-resolve.ts";
import { diffuseHistoryWGSL, receiverRaysWGSL } from "./hybrid-receiver-rays.ts";
import { reflectionFilterWGSL } from "./hybrid-reflection-filter.ts";
import { shadowHistoryWGSL, shadowsWGSL } from "./hybrid-shadows.ts";
import { reprojectionWGSL } from "./hybrid-temporal.ts";
import { thinFilterWGSL } from "./hybrid-thin-reflections.ts";
import type { ViewProgram } from "./hybrid-variant.ts";

/** The shader of one effect, and the passes it has in a view. */
export interface EffectShader {
  label: string;
  code: string;
  entries: Entry[];
}

/** Every effect of a view has a shader of its own, so that a driver compiles them side by side, and one that changes
 * leaves the others as they are. They share the pixels (hybrid-pixels.ts) and the paths of the light (hybrid-paths.ts). */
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
      ...(view.reflectionDenoising ? ["filterReflections"] as const : []));
  }
  if (view.thinReflections && plan.resolve) add("pane filter", thinFilterWGSL(view), "thinHorizontal", "thinVertical");
  if (view.radianceCache) add("radiance cache", cellRaysWGSL(view), ...radianceEntries);
  if (view.probes) add("probes", probeRaysWGSL(view), ...probeEntries);
  // Queue the most expensive one last.
  if (view.paths) add("receiver rays", receiverRaysWGSL(view), ...(view.materialBinning ? hitEntries : []), "indirectLight");
  return shaders;
}
