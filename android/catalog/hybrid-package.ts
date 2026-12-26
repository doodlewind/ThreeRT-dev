// The renderer, authoring tools and installed players can all be different ages.
// This is the format-1 package boundary. See docs/HYBRID-PACKAGES.md.
import { qualityProfiles, qualitySamples, type RayTracingQuality } from "../../packages/three/src/hybrid/settings/quality.ts";
import { type hybridChoices, hybridSettingError, type HybridSetting } from "../../packages/three/src/hybrid/settings/settings.ts";

type Values = Record<string, string | number | boolean>;

// A new option must deliberately choose a wire representation. V1 is the
// common vocabulary of the released clients. V2 adds optional refinements
// that can be dropped without changing the renderer or requiring a new app.
type Choices = typeof hybridChoices;
type Wire = {
  [K in HybridSetting]: K extends "quality" ? "expand" :
    K extends keyof Choices ? Record<Choices[K][number], 1 | 2> : 1 | 2
};
const wire = {
  quality: "expand",
  effects: { marked: 1, world: 1 },
  raySampling: { sobol: 1, adaptive: 1 },
  reflectionMode: { hardware: 1, "screen-first": 1, "hit-reuse": 1 },
  denoiser: { auto: 1, off: 1, spatial: 1, temporal: 1, oidn: 1, "dlss-rr": 1, "metalfx-denoised": 1 },
  upscaler: { auto: 1, off: 1, fsr: 1, dlss: 1, metalfx: 1, temporal: 2 },
  renderScale: 1, rayScale: 1, coverageRepair: 1, shadows: 1, reflections: 1,
  ambientOcclusion: 1, globalIllumination: 1, prewarm: 1,
  shadowSamples: 1, aoSamples: 1, diffuseSamples: 1, reflectionSamples: 1,
  diffuseBounces: 1, reflectionBounces: 1, maxShadowLights: 1, maxTransparentLayers: 1,
  maxTransmissionCrossings: 1,
  targetFps: 2, maxRenderPixels: 2, nearLights: 2, shadowRayScale: 2, diffuseRayScale: 2, reflectionRayScale: 2,
} as const satisfies Wire;

function extension(key: string, value: unknown) {
  const field = wire[key as HybridSetting];
  return typeof field === "object" ? (field as Record<string, number>)[String(value)] === 2 : field === 2;
}

/** Publish numeric defaults. A preset name belongs to the author's SDK.
 * Old players throw on a name they do not know, disabling all ray tracing. */
export function packageHybrid(settings: Values): { hybrid: Values; hybridV2?: Values } {
  for (const [key, value] of Object.entries(settings)) {
    const problem = hybridSettingError(key, value, "hybrid." + key);
    if (problem) throw new Error(problem);
  }
  // A missing preset keeps the device default. Preserve explicit zeroes and
  // the AO switch for bounced lighting when expanding a named preset.
  const profile = Object.hasOwn(settings, "quality") ? qualityProfiles[settings.quality as RayTracingQuality] : undefined;
  const resolved = profile ? { ...profile, ...settings, ...qualitySamples(profile, settings) } : settings;
  const hybrid: Values = {}, hybridV2: Values = {};
  for (const [key, value] of Object.entries(resolved)) {
    if (key === "quality") continue;
    if (extension(key, value)) {
      hybridV2[key] = value;
      if (key === "upscaler") hybrid.upscaler = "auto";
    } else hybrid[key] = value;
  }
  return Object.keys(hybridV2).length ? { hybrid, hybridV2 } : { hybrid };
}

export interface PackageLighting { hybrid?: unknown; hybridV2?: unknown }

/** Read only supported fields. An invalid optional preference leaves the
 * base value in place. Device and user policy must retain the last word. */
export function readPackageHybrid(game?: PackageLighting, warn?: (problem: string) => void): Values {
  const result: Values = {};
  for (const layer of ["hybrid", "hybridV2"] as const) {
    const raw = game?.[layer];
    if (raw === undefined) continue;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      warn?.(layer + " must be an object");
      continue;
    }
    for (const [key, value] of Object.entries(raw)) {
      const problem = hybridSettingError(key, value, layer + "." + key);
      if (problem || (layer === "hybridV2" && !extension(key, value))) {
        warn?.(problem ?? ("unsupported override " + layer + "." + key));
        continue;
      }
      result[key] = value as Values[string];
    }
  }
  return result;
}
