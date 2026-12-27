// Only forward rendering controls from the native host. The API resolves
// quality, explicit overrides and effect budgets in one place.
import { rayTracingOptions, type HybridOptions, type RayTracingOptions } from "@threert/three/hybrid";

const controls = [
  "quality", "rayScale", "shadowRayScale", "diffuseRayScale", "reflectionRayScale",
  "maxShadowLights", "diffuseBounces", "reflectionSamples", "reflectionBounces",
  "maxTransparentLayers", "maxTransmissionCrossings",
  "upscaler", "denoiser", "raySampling", "reflectionMode", "renderScale", "targetFps", "maxRenderPixels",
] as const;
type NativeFlags = Pick<RayTracingOptions, typeof controls[number]> & {
  mode: string;
  live: number;
  interactive: number;
  samplingCounters?: number;
  reflectionCounters?: number;
};
type SceneDefaults = Pick<HybridOptions, "lightRadius" | "aoRadius" | "reflectionBounces">;
declare const __THREERT_HYBRID_OPTIONS__: RayTracingOptions;
declare const __native: { sys: NativeFlags };

const defaults = typeof __THREERT_HYBRID_OPTIONS__ === "undefined" ? {} : __THREERT_HYBRID_OPTIONS__;
export const prewarm = !!defaults.prewarm;

export function resolveLighting(sys: NativeFlags, build: RayTracingOptions, scene?: SceneDefaults): HybridOptions {
  const request = { ...build };
  for (const key of controls) {
    const value = sys[key];
    if (value !== undefined) Object.assign(request, { [key]: value });
  }
  if (sys.samplingCounters) request.samplingCounters = true;
  if (sys.reflectionCounters) request.reflectionCounters = true;

  if (scene) {
    request.lightRadius = scene.lightRadius;
    request.aoRadius = scene.aoRadius;
    // Only the built-in still-image harness asks for a native spatial reference.
    if (!sys.live && request.quality === undefined) {
      request.quality = "ultra";
      request.reflectionBounces ??= scene.reflectionBounces ?? 1;
      request.upscaler ??= request.targetFps || request.maxRenderPixels ? "temporal" : "off";
      if (!request.targetFps && request.raySampling !== "adaptive")
        request.denoiser ??= "spatial";
    }
  }
  const mode = sys.mode;
  if (mode !== "hybrid" && !(sys.interactive && (mode === "raster" || mode === "maps"))) {
    request.globalIllumination = mode === "indirect";
    request.reflections = mode === "reflection";
    request.ambientOcclusion = mode === "ao" || mode === "visibility";
    request.shadows = mode === "shadows" || mode === "visibility";
  }
  return rayTracingOptions(request);
}

// The window toggles these controls in either direction after startup.
export function initializeRayScale() {
  const sys = __native.sys;
  if (!sys.interactive) return;
  const options = resolveLighting(sys, defaults);
  sys.raySampling = options.raySampling;
  sys.reflectionMode = options.reflectionMode;
  sys.rayScale = options.rayScale;
}

export function lightingOptions(scene?: SceneDefaults): HybridOptions {
  return resolveLighting(__native.sys, defaults, scene);
}
