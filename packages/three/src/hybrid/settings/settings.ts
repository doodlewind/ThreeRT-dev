// Settings shared by project manifests, the desktop builder and the JS API.
// This layer is also loaded by tools that do not import Three.js.
import { qualityNames } from "./quality.ts";

export const hybridChoices = {
  quality: qualityNames,
  effects: ["marked", "world"],
  raySampling: ["sobol", "adaptive"],
  reflectionMode: ["hardware", "screen-first", "hit-reuse"],
  upscaler: ["auto", "off", "temporal", "fsr", "dlss", "metalfx"],
  denoiser: ["auto", "off", "spatial", "temporal", "oidn", "dlss-rr", "metalfx-denoised"],
} as const;

const integers = {
  shadowSamples: [1, 128], aoSamples: [0, 128], diffuseSamples: [0, 64], reflectionSamples: [0, 64],
  diffuseBounces: [1, 4], reflectionBounces: [1, 4], maxShadowLights: [1, 11],
  maxTransparentLayers: [1, 16], maxTransmissionCrossings: [1, 16],
  targetFps: [1, 0xffffffff], maxRenderPixels: [1, 0xffffffff],
} as const;

const switches = [
  "shadows", "ambientOcclusion", "reflections", "globalIllumination",
  "coverageRepair", "prewarm", "nearLights",
] as const;
const grids = ["rayScale", "shadowRayScale", "diffuseRayScale", "reflectionRayScale"] as const;

export type HybridSetting = keyof typeof hybridChoices | keyof typeof integers |
  typeof switches[number] | typeof grids[number] | "renderScale";

export function hybridSettingError(key: string, value: unknown, label = key): string | undefined {
  if (Object.hasOwn(hybridChoices, key)) {
    const choices: readonly string[] = hybridChoices[key as keyof typeof hybridChoices];
    if (typeof value !== "string" || !choices.includes(value)) return label + " must be one of " + choices.join(", ");
  } else if (Object.hasOwn(integers, key)) {
    const [min, max] = integers[key as keyof typeof integers];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
      return label + " must be an integer from " + min + " to " + max;
  } else if (key === "renderScale") {
    if (typeof value !== "number" || !(value >= 1/3 && value <= 1)) return label + " must be between 1/3 and 1";
  } else if (grids.some(name => name === key)) {
    if (value !== 0.5 && value !== 1) return label + " must be 0.5 or 1";
  } else if (switches.some(name => name === key)) {
    if (typeof value !== "boolean") return label + " must be a boolean";
  } else return "unknown field " + label;
}

export const hybridSettingKeys = [
  ...Object.keys(hybridChoices), ...Object.keys(integers), ...switches, ...grids, "renderScale",
] as HybridSetting[];
