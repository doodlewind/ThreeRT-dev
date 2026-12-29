/** Fractions of each screen dimension, independent of lighting quality. */
export const renderScales = Object.freeze({
  performance: 1 / 2,
  balanced: 7 / 12,
  quality: 2 / 3,
  native: 1,
});

// The renderer only consumes the expanded options. Keep this module free of
// renderer imports so the build CLI can validate the same names as the API.
// Every pixel sends its own shadow rays. On grass and leaves its neighbours are other blades, with other shadows.
const low = {
  renderScale: renderScales.performance, rayScale: 0.5, shadowRayScale: 1,
  shadowSamples: 1, aoSamples: 1, diffuseSamples: 0, reflectionSamples: 0,
  reflectionBounces: 1, maxTransparentLayers: 4, maxTransmissionCrossings: 4,
} as const;
const medium = {
  ...low, renderScale: renderScales.quality,
  aoSamples: 2, diffuseSamples: 2, reflectionSamples: 2,
} as const;
const high = {
  ...medium, renderScale: 0.87,
  aoSamples: 3, diffuseSamples: 4,
  maxTransparentLayers: 8, maxTransmissionCrossings: 8,
} as const;
const ultra = {
  ...high, renderScale: renderScales.native, rayScale: 1,
  shadowSamples: 4, aoSamples: 24, diffuseSamples: 8, reflectionSamples: 4,
  reflectionBounces: 2, maxTransparentLayers: 12,
} as const;

export const qualityProfiles = { low, medium, high, ultra } as const;
export type RayTracingQuality = keyof typeof qualityProfiles;
export const qualityNames = Object.freeze(Object.keys(qualityProfiles));

/** Shared by the runtime and the format-1 package writer. Keep this
 * calculation independent of Three.js, GPU and DOM types. */
export function qualitySamples(preset: typeof qualityProfiles[RayTracingQuality], options: {
  ambientOcclusion?: boolean; reflections?: boolean; globalIllumination?: boolean;
  aoSamples?: number; diffuseSamples?: number; reflectionSamples?: number;
}) {
  const { ambientOcclusion, reflections, globalIllumination } = options;
  // A positive switch can enable a lobe omitted by a cheap profile. A zero
  // sample override is intentional, and an explicit disable always wins.
  const diffuse = globalIllumination === false ? 0 :
    options.diffuseSamples ?? (globalIllumination && !preset.diffuseSamples ? 1 : preset.diffuseSamples);
  const specular = reflections === false ? 0 :
    options.reflectionSamples ?? (reflections && !preset.reflectionSamples ? 2 : preset.reflectionSamples);
  // When both indirect lobes trace their own visibility, a separate AO
  // pass counts local blockers twice. An explicit AO request still wins.
  const complete = diffuse >= 1 && specular >= 1;
  const skipAO = ambientOcclusion === false || (complete && ambientOcclusion !== true && options.aoSamples === undefined);
  return {
    aoSamples: skipAO ? 0 : options.aoSamples ?? preset.aoSamples,
    diffuseSamples: diffuse,
    reflectionSamples: specular,
  };
}
