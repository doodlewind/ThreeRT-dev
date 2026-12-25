// What a frame tells the application about itself (HybridStats). None of it changes the picture.
import type { BounceMaterials } from "./tracing/bounce.ts";
import type { HybridStats, RayGrid } from "./settings/options.ts";
import type { RayScene } from "../three-compat.ts";

export function reportMaterials(stats: HybridStats, hits: BounceMaterials) {
  const { textures, functions, media } = hits;
  stats.materialUploadBytes = hits.uploadBytes;
  stats.cubeTextures = textures.cubes;
  stats.volumeTextures = textures.volumes;
  stats.sampledTextures = textures.count + textures.cubes + textures.volumes;
  stats.packedTextures = textures.packed;
  stats.textureCopies = textures.copies;
  stats.skippedTextures = textures.skipped;
  stats.fallbackMaterials = hits.dropped;
  stats.partialMaterials = hits.partial;
  stats.materialPrograms = functions.count;
  stats.programmedMaterials = hits.programmed;
  stats.volumes = media.count;
  stats.skippedVolumes = media.skipped;
}

export function reportSizes(stats: HybridStats, width: number, height: number, grid: RayGrid) {
  if (!stats.outputWidth) {
    stats.outputWidth = width;
    stats.outputHeight = height;
  }
  stats.renderWidth = width;
  stats.renderHeight = height;
  stats.rayWidth = Math.ceil(width / grid.dispatch);
  stats.rayHeight = Math.ceil(height / grid.dispatch);
  stats.shadowRayWidth = Math.ceil(width / grid.shadow);
  stats.shadowRayHeight = Math.ceil(height / grid.shadow);
  stats.diffuseRayWidth = Math.ceil(width / grid.diffuse);
  stats.diffuseRayHeight = Math.ceil(height / grid.diffuse);
  stats.reflectionRayWidth = Math.ceil(width / grid.reflection);
  stats.reflectionRayHeight = Math.ceil(height / grid.reflection);
}

/** `builds` is negative without a scene to build. */
export function reportBuilds(stats: HybridStats, rays: RayScene, builds: number) {
  stats.blasBuilds = Math.max(0, builds);
  stats.blasRefits = rays.blasRefits ?? 0;
  stats.blasQualityRebuilds = rays.blasQualityRebuilds ?? 0;
  stats.blasSampled = rays.blasSampled ?? 0;
  stats.blasRebuilds = stats.blasBuilds - stats.blasRefits;
  stats.blasReused = (rays.blasCount ?? stats.blasBuilds) - stats.blasBuilds;
  stats.tlasRefit = rays.tlasRefit ?? false;
  stats.instanceUpdates = rays.changes;
  stats.tlasBuilt = builds >= 0 && rays.blasCount !== 0;
}
