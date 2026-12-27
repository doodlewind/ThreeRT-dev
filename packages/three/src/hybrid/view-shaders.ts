import { featureShaders } from "./features.ts";
import { interleavedHistoryWGSL, occlusionWGSL } from "./lighting/occlusion.ts";
import { glossHistoryWGSL, probeHistoryWGSL } from "./lighting/probes.ts";
import { resolveWGSL } from "./lighting/ray-resolve.ts";
import { diffuseHistoryWGSL, receiverRaysWGSL } from "./lighting/receiver-rays.ts";
import { reflectionFilterWGSL } from "./lighting/reflection-filter.ts";
import { lightSlotsWGSL } from "./lighting/shadow-slots.ts";
import { shadowHistoryWGSL, shadowsWGSL } from "./lighting/shadows.ts";
import { reprojectionWGSL } from "./lighting/temporal.ts";
import { hitSortWGSL } from "./tracing/hit-queue-wgsl.ts";
import { type EffectShader, type Entry, paneEntries, passLabels, type ViewProgram } from "./view/program.ts";
import { filteredHere, type Signal } from "./view/signals.ts";

/** Every effect of a view has a shader of its own, so that a driver compiles them side by side, and one that changes
 * leaves the others as they are. They share the pixels (view/pixels.ts) and the paths of the light (tracing/paths.ts). */
export function viewShaders(view: ViewProgram): EffectShader[] {
  const shaders: EffectShader[] = [], { signals, grid } = view;
  const keeps = (signal?: Signal) => signal?.denoiser === "temporal";
  const add = (label: string, code: string, ...entries: Entry[]) => {
    shaders.push({ label, code, passes: Object.fromEntries(entries.map(name => [name, passLabels[name]])) });
  };
  if (view.lightSlots) add("light slots", lightSlotsWGSL(view), "pickLights");
  if (view.occlusion) add("occlusion", occlusionWGSL(view), "traceOcclusion");
  add("shadows", shadowsWGSL(view, view.cutoutPass ? "find" : undefined), "traceShadows");
  if (view.cutoutPass) add("cutouts", shadowsWGSL(view, "test"), "testCutouts");
  // Without a filter of ours and with a ray for every pixel, there is only the light of the probes to look up.
  if (grid.hasHalf || filteredHere(view.denoiser) || view.screenProbes) add("resolve", resolveWGSL(view), "resolve");
  if (view.motion) add("reprojection", reprojectionWGSL(view), "reproject");
  if (keeps(signals.shadows)) add("shadow history", shadowHistoryWGSL(view), "accumulateShadows");
  const diffuse = view.interleavedGI ? interleavedHistoryWGSL : view.screenProbes ? probeHistoryWGSL : diffuseHistoryWGSL;
  if (keeps(signals.diffuse)) add("diffuse history", diffuse(view), "accumulateDiffuse");
  const reflections: Entry[] = keeps(signals.reflections) ? ["accumulateReflections"] : [];
  if (view.reflectionDenoising) reflections.push("filterReflections");
  else if (signals.gloss) reflections.push("mixReflections");
  if (reflections.length) add("reflection history", reflectionFilterWGSL(view), ...reflections);
  if (signals.gloss) add("gloss history", glossHistoryWGSL(view), "accumulateGloss");
  shaders.push(...featureShaders(view));
  // Queue the most expensive one last.
  if (view.materialBinning) add("hit queue", hitSortWGSL, "hitOffsets", "groupHits");
  const waiting: Entry[] = view.materialBinning ? ["traceHits", "shadeHits", ...(view.thinReflections ? paneEntries : [])] : [];
  if (view.paths) add("receiver rays", receiverRaysWGSL(view), ...waiting, "indirectLight");
  return shaders;
}
