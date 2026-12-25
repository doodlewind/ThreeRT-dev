import type { HybridSetting } from "../../packages/three/src/hybrid/settings/settings.ts";

// Keep the public CLI spelling and the build tool's field mapping together.
export const hybridValueFlags = {
  quality: "quality", upscaler: "upscaler", denoiser: "denoiser", effects: "effects",
  "ray-sampling": "raySampling", "reflection-mode": "reflectionMode",
  "shadow-lights": "maxShadowLights", "reflection-samples": "reflectionSamples",
  "diffuse-bounces": "diffuseBounces", bounces: "reflectionBounces",
  "transparent-layers": "maxTransparentLayers", "transmission-crossings": "maxTransmissionCrossings",
  "render-scale": "renderScale", "target-fps": "targetFps", "max-render-pixels": "maxRenderPixels",
  "ray-scale": "rayScale", "shadow-ray-scale": "shadowRayScale",
  "diffuse-ray-scale": "diffuseRayScale", "reflection-ray-scale": "reflectionRayScale",
} as const satisfies Record<string, HybridSetting>;
