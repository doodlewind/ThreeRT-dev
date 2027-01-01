/// <reference types="@webgpu/types" />
import { qualityProfiles, qualitySamples, type RayTracingQuality } from "./quality.ts";
import { hybridSettingError, hybridSettingKeys } from "./settings.ts";

export type PipelineSource = "render" | "compileAsync" | "cache";
export type ReflectionMode = "hardware" | "screen-first" | "hit-reuse";
export type Upscaler = "off" | "auto" | "temporal" | "fsr" | "dlss" | "metalfx";
/** Reconstructs the picture and removes its noise in one go. */
export type JointDenoiser = "dlss-rr" | "metalfx-denoised";
/** Both share one sequence. Adaptive treats the configured sample counts as ceilings for each effect. */
export type RaySampling = "sobol" | "adaptive";

export interface HybridOptions {
  /** Reuse native render bundles for rigid opaque G-buffer draws when supported. */
  retainedPrepass?: boolean;
  /** Find each view's visible triangles with one camera ray per pixel and draw only
   * those. The image is the same. Worth it where triangles cost more than rays: a
   * scene of millions of triangles on a mobile GPU. Off by default.
   *
   * With "covered" a compute pass asks each triangle by itself, and only those are drawn that get a sample of the picture:
   * not the ones seen from behind, out of the frame or between the samples. This needs no rays. It is for scenes whose
   * meshes are not those that the rays meet (`userData.threeRTTraced`), or change their triangles as they are drawn. */
  visibleTriangles?: boolean | "covered";
  /** Trace static opaque meshes that share a place in the scene as chunks of space, instead of one acceleration
   * structure for each. Much faster where many large meshes overlap, such as a city exported by material. Costs four
   * bytes of memory for each triangle, and a rebuild when one of the meshes changes. Not yet used together with
   * reflections or indirect light. Default false. */
  rayChunks?: boolean;
  /** Skip point and spot lights that cannot reach a pixel in the camera pass: beyond their distance, or behind the
   * surface. The image is the same. Worth it with many lights of a limited range, up to 256 of them: with more, only
   * lights out of the camera's view are left out. Default false. */
  nearLights?: boolean;
  /** Keep rendering during background compilation. Compatible surfaces
   * can still be traced. Explicit compileAsync waits for the full view.
   * It takes effect where another draw follows: in the loop of `setAnimationLoop`, or for a page with a loop of its own if this
   * is a function, which is asked once for each draw and says whether there will be another one. */
  backgroundCompile?: boolean | (() => boolean);
  /** Trace the rays in one pass, then shade the hits that need it in another, sorted by material. On by default
   * with the radiance cache, and without it once a material has a program of its own. */
  materialBinning?: boolean;
  /** Total scratch budget in MiB per pass, including instance transforms.
   * Defaults to 64. Smaller budgets split the work or select inline tracing. */
  materialBinBudgetMiB?: number;
  /** The rays that meet particles, lines and other effects without a `userData.threeRTEffect`: those for reflections
   * (the default), none ("marked") or all of them ("world"). `true` lets all rays meet one effect, `false` none. */
  effects?: "marked" | "reflections" | "world";
  /** Collect a JSON-compatible report for the last main view. Off by default. */
  diagnostics?: boolean;
  /** Replace main-view surface colors with the coverage legend. Implies diagnostics. */
  debugView?: "coverage";
  /** Trace shadows for directional, point and spot lights with castShadow enabled. */
  shadows?: boolean;
  /** Light that passes transparent surfaces gets darker. It takes on their color too while Three's
   * `renderer.shadowMap.transmitted` is on, which costs more memory and filtering. False lets the light through
   * unchanged, and cutoutPass work. Default true. */
  tintedShadows?: boolean;
  /** With fewer rays than pixels, how many cells of rays around its own a pixel takes its light from: 2 looks at 25 cells,
   * and 1 at 9. That is 2.8 times less work in every pixel, for shadows and reflections with more noise before the
   * history averages it out. Default 2. */
  raySpread?: 1 | 2;
  /** Surfaces from this roughness on send no rays for their reflections, and no pass filters what they would have found.
   * They keep the environment there, or what `softRadiance` in the context of the pass says is around them. The light of a
   * lobe that wide hardly depends on where it looks. Between 0 and 1. By default 0.4 without diffuse light, where the
   * probes would take over with it. A pass of its own (`createHybridPass`) has no bound unless its options name one. */
  reflectionRoughness?: number;
  /** The fragments of the camera pass work out their velocity, normal and view direction from what the vertices hand to them
   * anyway, instead of having each from the vertices. The image is the same. Worth it where triangles are about as many as
   * pixels, above all on a GPU that draws in tiles. On by default with visibleTriangles only. */
  leanVaryings?: boolean;
  /** Test cut-out materials (alphaTest, maskNode, discard) in a pass of their own, only where a shadow ray meets one.
   * The shadows are the same, and four to five times as fast on an Adreno 740. Occlusion rays skip cut-outs. Not used
   * together with tinted shadows. Default false. */
  cutoutPass?: boolean;
  /** Reflections and indirect light show solid surfaces only: their rays pass cut-outs, glass and particles. The code that tests those is in
   * the way of every ray on a mobile GPU, even of those that never meet one. Default false. */
  solidReflections?: boolean;
  /** From this many metres on, refit the acceleration structure of a deforming mesh every second frame, and from three
   * times as far every fourth. The camera still draws its current pose; the shadows it casts are up to three frames
   * late. Saves GPU time with a crowd of skinned meshes. Default: always refit. */
  distantRefits?: number;
  /** The most instances that rays meet: each copy of an `InstancedMesh` is one, and any other mesh is one. When a scene has
   * more, those copies are left out that look smallest from where the camera is. It draws them as ever, but they cast no
   * shadow and no reflection shows them. By default as many as a ray scene can have, 1,048,576. Each frame in which one of
   * them moves costs GPU time by how many there are. */
  maxRayInstances?: number;
  /** Metres a mesh's traced geometry can lie outside the surface that is drawn. For scenes that draw fine clusters and
   * trace a coarse cut of them: a ray that starts inside its own coarse cut starts at that cut's outside instead, for
   * shadows, occlusion, indirect light and reflections. Default 0: only simplified meshlets are corrected, for shadows
   * and occlusion, within a pixel. */
  proxyTolerance?: number;
  /** With `proxyTolerance`: that geometry is closed and has its front on the outside, as what `StillScene.traced` makes. A shadow ray that
   * starts inside of it then passes the back that it leaves by, and does not have to look for the way out first: one ray instead
   * of up to four. Default false. */
  closedProxies?: boolean;
  /** Triangles that rays will meet at once in a scene that streams. Room for their records, 48 bytes each, is made with
   * the first of them. Without it the records are moved to a larger buffer, all at once, whenever they outgrow theirs,
   * and that frame is late. Default 0. */
  reserveTriangles?: number;
  /** Lights with a traced shadow at one pixel, from 1 to 11. Default 7. The picture as a whole can have up to 255 of them,
   * and each keeps its history wherever it shines. Where more than this reach a pixel, the ones that give it the most
   * light have a shadow there. A mask with four channels holds three lights and the occlusion, and four lights in each
   * further layer. */
  maxShadowLights?: number;
  /** The size of every light that does not say its own: the radius in the world, and for distant lights the tangent of half
   * the angle. Without it a lamp has a radius of 0.025 and the sun is 0.5357 degrees wide. A light says its size with
   * userData.radius, or with userData.angularDiameter in degrees. */
  lightRadius?: number;
  /** Integrate local source size into isotropic base and clearcoat highlights. */
  finiteLightSpecular?: boolean;
  shadowSamples?: number;
  /** Sobol traces the configured sample counts. Adaptive uses temporal
   * feedback within each count, and is the default with targetFps. */
  raySampling?: RaySampling;
  /** Diagnostic atomics, read explicitly using readSamplingCounters(). */
  samplingCounters?: boolean;
  /** World-space occlusion radius. Zero disables AO. Beside screen probes it ends half way from one to the next. */
  aoRadius?: number;
  /** Defaults to zero when both indirect lobes are traced, because their
   * rays already find nearby occluders. Screen probes miss what is only a few
   * pixels wide: with samples, short rays shade that. */
  aoSamples?: number;
  aoStrength?: number;
  /** For a prepared scene (`@threert/three/still`), whose light is known but for what moves through it. Its occlusion rays
   * look for nothing else: how much of the sky it hides, and how much of the lamps that `StillAir.light` was given. The
   * scene's own light takes both off. Two lights at a pixel have a traced shadow then. Default false. */
  stillOcclusion?: boolean;
  /** Trace the occlusion of a quarter of the ray grid in each frame, and leave the rest to the filters. A quarter of
   * the cost of the same aoSamples. Needs the built-in temporal filter, so it rests while a joint denoiser runs. Default
   * false. */
  interleavedAO?: boolean;
  /** One bounce of diffuse light at the cost of the ambient occlusion: a ray for one pixel of every 4×4 block, light
   * from the environment map, from what the last frame showed where the ray lands, and an estimate for surfaces out of
   * the picture. It takes the place of the occlusion in the diffuse light. Needs the built-in temporal filter and an
   * equirectangular scene.environment. Ignored with globalIllumination, which is exact. Default false. */
  interleavedGI?: boolean;
  /** Temporal adds per-instance motion, disocclusion rejection and history clamping. A joint denoiser takes shadows and
   * reflections as they were traced, and the light of the probes with its history. */
  denoiser?: "off" | "spatial" | "temporal" | "auto" | "oidn" | JointDenoiser;
  /** Reconstruct the HDR frame before post processing. Explicit OIDN is offline only. */
  upscaler?: Upscaler;
  /** Render resolution relative to display when using a reconstruction method. */
  renderScale?: number;
  /** Optional internal pixel budget. Applies before the effect-specific ray grids. */
  maxRenderPixels?: number;
  /** Enable feedback from GPU timestamps. renderScale is the upper limit. */
  targetFps?: number;
  /** Milliseconds of targetFps' frame that the page's own passes need on the GPU, on top of the usual final composite.
   * The view gets what is left. See reserveGpuTime. */
  reservedGpuMs?: number;
  /** The feedback goes down to a view of this many pixels. Default: half the width and height of the display. */
  minRenderPixels?: number;
  /** Cap for temporal accumulation, 2 to 32 frames. */
  historyLength?: number;
  /** Trace at full or half the primary view dimensions.
   * Half resolution always uses the depth/normal-aware resolve. While a joint denoiser runs there is a ray for every
   * pixel, and the samples of a cell are spread over its pixels. */
  rayScale?: 1 | 0.5;
  /** Overrides relative to the primary view. Shadows and AO share one visibility mask, whose scale every quality preset
   * sets to 1. Sample counts are for each cell of the grid. Screen probes stand 16 pixels apart with diffuse rays at
   * full rate and 32 pixels otherwise, where those in the world send fewer rays too. Sharp glass and water always have
   * a reflection ray for every pixel. */
  shadowRayScale?: 1 | 0.5;
  diffuseRayScale?: 1 | 0.5;
  reflectionRayScale?: 1 | 0.5;
  /** Diffuse samples per receiver. Defaults to zero in the low-level pass.
   * Traced light replaces all of the receiver's indirect diffuse light,
   * including the environment, ambient and hemisphere lights. */
  diffuseSamples?: number;
  /** Share the light of traced surfaces between rays and frames, on by default.
   * Set false to compare pictures pixel by pixel, because the order in which
   * rays reach the cache varies from run to run. */
  radianceCache?: boolean;
  /** Diffuse light comes from probes on the visible surfaces, on by default when
   * `diffuseSamples` is at least one. Needs the radiance cache. Set false for
   * rays of each receiver. `stats.screenProbesReason` tells why they are in use. */
  screenProbes?: boolean;
  /** Glass, water and smoke take their indirect light from cells in the air, on by default when `diffuseSamples` is at
   * least one. Runs only while the camera sees such a surface. Set false to leave them the environment and the ambient
   * light, as if nothing stood in the way. The cells are 64 pixels wide, or 32 with diffuse rays at full rate. */
  lightVolume?: boolean;
  /** The lamps, the sun and the surroundings light scene.fog up to 60 metres away, with shadows. three.js still decides
   * how dense it is, and its color is that of the fog farther away. Needs the light volume. Default false. */
  volumetricFog?: boolean;
  /** Segment limit for diffuse paths. Defaults to one. Later segments
   * can sample diffuse or GGX at a standard surface. */
  diffuseBounces?: 1 | 2 | 3 | 4;
  /** Reflection samples per receiver. Traced light replaces the
   * environment in the specular lobe. */
  reflectionSamples?: number;
  /** Use per-pixel material inputs for reflection rays when available.
   * Set false to use geometric normals and scalar roughness without the extra attachment. */
  reflectionGuide?: boolean;
  /** Widen highlights by the relief of a normal map that a pixel of the display cannot show, during temporal upscaling. */
  specularAA?: boolean;
  /** Smooth what the picture shows of noisy glossy reflections. Their history is the same without it. */
  reflectionDenoising?: boolean;
  /** First specular segment. Both reuse paths fall back to hardware. */
  reflectionMode?: ReflectionMode;
  /** Enable diagnostic GPU atomics. Call readReflectionCounters() explicitly. */
  reflectionCounters?: boolean;
  /** Segment limit for reflection rays. When both bounce limits exceed one,
   * a reflected surface can sample indirect light within both budgets.
   * Clear sheets and refraction crossings have independent limits. */
  reflectionBounces?: 1 | 2 | 3 | 4;
  /** Ordered transparent surfaces per path, 1 to 16. Defaults to four in a standalone pass. */
  maxTransparentLayers?: number;
  /** Refraction or internal reflection events per path, 1 to 16. */
  maxTransmissionCrossings?: number;
  /** Minimum surface offset in world units. Primary receivers also
   * account for raster depth precision. Set to zero to disable both. */
  normalBias?: number;
  /** Directional light visibility range. Also sets the legacy bounce limit unless overridden. */
  shadowDistance?: number;
  /** Maximum length of one reflected or indirect ray. With no explicit
   * distance, cover at least the finite far plane of the active camera. */
  secondaryDistance?: number;
}

export type RasterReason =
  | "disabled"
  | "ray-query-unavailable"
  | "native-library"
  | "multiple-render-targets"
  | "depth-mode"
  | "override-material"
  | "drawing-pipeline"
  | "scissor"
  | "render-hook"
  | "target"
  | "viewport"
  | "camera"
  | "no-geometry"
  | "no-effects"
  | "storage-limit"
  | "shadow-layers"
  | "pipeline-compiling"
  | "pipeline-error";

export interface HybridStats {
  /** How the visibility compute pipelines for this draw were obtained. */
  pipelineSource: PipelineSource | null;
  materialBinning: boolean;
  materialBinningReason: "inline" | "reflection-mode" | "counters" | "media" | "dispersion" | "limits" | "budget" | null;
  materialBinTiles: number;
  materialBinBytes: number;
  active: boolean;
  /** Why the whole view used the regular draw. Partial material or mesh
   * coverage and reconstruction provider fallback have separate counters. */
  rasterReason: RasterReason | null;
  bounce: boolean;
  /** Diffuse ray segment limit. Zero when no diffuse rays are scheduled. */
  diffuseBounces: number;
  /** Scene environment visibility is part of the diffuse path estimate. */
  tracedSky: boolean;
  raySampling: RaySampling | null;
  /** Traced surfaces share their light through a world-space cache. */
  radianceCache: boolean;
  radianceCacheBytes: number;
  radianceCacheReason: "temporal-required" | "storage-limit" | null;
  /** Probes on the visible surfaces trace the diffuse light. */
  screenProbes: boolean;
  screenProbeBytes: number;
  screenProbesReason: "radiance-cache" | "storage-limit" | null;
  reflectionMode: ReflectionMode | null;
  /** Per-pixel camera material inputs in the existing normal prepass. */
  reflectionGuide: boolean;
  /** Packed diffuse and directional specular albedo at the negotiated input size. */
  materialGuideBytes: number;
  materialGuideReason: "attachment-limit" | "no-material" | null;
  specularAA: boolean;
  /** GPU bytes for the deviation and age of the reflections, for this frame and the last one. */
  reflectionDenoisingBytes: number;
  reflectionGuideReason: "attachment-limit" | "texture-limit" | null;
  /** A validated previous color view is available. Per-hit validation still applies. */
  reflectionHistory: boolean;
  /** Only populated for a requested color shortcut. The hardware path remains available. */
  reflectionHistoryReason: "medium" | "previous-medium" | "history-reset" | "missing-color" | null;
  /** Whether the options of these names are in use. Each needs more than its switch. */
  interleavedAO: boolean;
  interleavedGI: boolean;
  cutoutPass: boolean;
  lights: number;
  instances: number;
  skippedMeshes: number;
  /** Copies of instanced meshes that the camera draws and no ray meets: there are more than `maxRayInstances`, and these
   * look smallest. */
  skippedCopies: number;
  /** Meshes visible to the camera that wait for a shader in the making. Until then the solid ones are only in shadows and
   * occlusion, and the others in no rays. */
  pendingMeshes: number;
  /** Surface programs still compiling while a compatible visibility pipeline runs. */
  pendingPrograms: number;
  /** All BLAS commands this frame, including refits. */
  blasBuilds: number;
  /** Full builds, including new geometries and changes to topology. */
  blasRebuilds: number;
  /** In-place updates of existing hierarchies. */
  blasRefits: number;
  /** Subset of full builds: hierarchies that had been updated in place often enough. */
  blasQualityRebuilds: number;
  /** Live geometries with no BLAS command, when reported by the runtime. */
  blasReused: number;
  /** Stable TLAS slots sent to the native backend this frame, including removals. */
  instanceUpdates: number;
  /** Live instances carried forward without rebuilding their world transforms. */
  reusedInstances: number;
  /** Native G-buffer command bundles recorded this frame. */
  prepassBundleBuilds: number;
  /** Draws replayed from a previous frame's G-buffer bundles. */
  prepassReusedDraws: number;
  /** The view drew only triangles a camera ray had met, or that get a sample of the picture. */
  visibleTriangles: boolean;
  /** Copies of instanced meshes of which only those in the picture are drawn. */
  askedCopies: number;
  /** Chunks standing in for static meshes in the ray scene. */
  rayChunks: number;
  /** Clusters of virtual meshes in the ray scene, of 64 triangles at most, a few frames ago: what rays meet where the
   * device can. 0 where they meet the proxies. */
  rayClusters: number;
  rayClusterInstances: number;
  /** So many times the error that rays see was doubled, for want of room. */
  rayClusterLevel: number;
  rayClusterBytes: number;
  tlasBuilt: boolean;
  triangles: number;
  materialGroups: number;
  maskedGroups: number;
  decalGroups: number;
  transparentGroups: number;
  coloredShadows: boolean;
  effectInstances: number;
  /** Number of billboard batches, particles placed on GPU and host bytes for placement this frame. */
  particleBatches: number;
  computedParticles: number;
  particleUploadBytes: number;
  /** Bytes of packed position data prepared for CPU-readable nonstandard geometry. */
  preparedVertexBytes: number;
  /** Vertices actually computed this frame. Unchanged inputs reuse the buffer. */
  deformedVertices: number;
  deformationUploadBytes: number;
  normalUploadBytes: number;
  materialUploadBytes: number;
  sampledTextures: number;
  cubeTextures: number;
  /** Direct 3D density or color fields, including GPU storage textures. */
  volumeTextures: number;
  packedTextures: number;
  textureCopies: number;
  skippedTextures: number;
  fallbackMaterials: number;
  partialMaterials: number;
  /** Number of distinct active secondary TSL programs and the records using them. */
  materialPrograms: number;
  programmedMaterials: number;
  /** Objects outside the picture that this frame has made ready, counted once for each pass of the camera, and the time it took. */
  earlyDraws: number;
  earlyMs: number;
  /** The draw of the camera began with the depth of the G-buffer, so that hidden pixels were not shaded. */
  depthReused: boolean;
  /** The fog of the scene is lit by its lights. */
  volumetricFog: boolean;
  volumetricFogBytes: number;
  /** Rays look for the reflection in the nearest sharp see-through surface. */
  thinReflections: boolean;
  /** Glass, water and smoke take their indirect light from cells in the air. */
  lightVolume: boolean;
  lightVolumeBytes: number;
  volumes: number;
  skippedVolumes: number;
  denoiser: Exclude<NonNullable<HybridOptions["denoiser"]>, "auto">;
  upscaler: Exclude<Upscaler, "auto"> | JointDenoiser;
  /** Provider version reported by the active SDK context. */
  upscalerVersion: string | null;
  reconstructionFallback: string | null;
  outputWidth: number;
  outputHeight: number;
  /** Latest sampled GPU time for the primary view, excluding presentation. */
  viewGpuMs: number | null;
  dynamicResolution: boolean;
  /** Reason requested GPU feedback is inactive for this view. */
  dynamicResolutionFallback: "gpu-timestamps-unavailable" | null;
  /** Adaptive sampling budget level at the lower resolution limit. */
  rayBudgetLevel: number;
  renderWidth: number;
  renderHeight: number;
  historyFrames: number;
  /** Regions around what moved in the latest frame. */
  localMotionRegions: number;
  /** GPU storage for emissive geometry and reflection sampling feedback. */
  reflectionEmitterBytes: number;
  movingInstances: number;
  motionUploadBytes: number;
  /** Shared dispatch size, followed by the effective sampling extents. */
  rayWidth: number;
  rayHeight: number;
  shadowRayWidth: number;
  shadowRayHeight: number;
  diffuseRayWidth: number;
  diffuseRayHeight: number;
  reflectionRayWidth: number;
  reflectionRayHeight: number;
}

export function clamp(v: number, lo: number, hi: number) {
  if (!Number.isFinite(v)) throw new RangeError("Hybrid rendering requires finite settings");
  return Math.max(lo, Math.min(hi, v));
}

export const emptyStats = (): HybridStats => ({
  pipelineSource: null,
  materialBinning: false,
  materialBinningReason: null,
  materialBinTiles: 0,
  materialBinBytes: 0,
  active: false,
  bounce: false,
  diffuseBounces: 0,
  tracedSky: false,
  raySampling: null,
  radianceCache: false,
  radianceCacheBytes: 0,
  radianceCacheReason: null,
  screenProbes: false,
  screenProbeBytes: 0,
  screenProbesReason: null,
  reflectionMode: null,
  reflectionGuide: false,
  materialGuideBytes: 0,
  materialGuideReason: null,
  specularAA: false,
  reflectionDenoisingBytes: 0,
  reflectionGuideReason: null,
  reflectionHistory: false,
  reflectionHistoryReason: null,
  interleavedAO: false,
  interleavedGI: false,
  cutoutPass: false,
  lights: 0,
  instances: 0,
  skippedMeshes: 0,
  skippedCopies: 0,
  pendingMeshes: 0,
  pendingPrograms: 0,
  upscaler: "off",
  rasterReason: null,
  upscalerVersion: null,
  reconstructionFallback: null,
  outputWidth: 0,
  outputHeight: 0,
  viewGpuMs: null,
  dynamicResolution: false,
  dynamicResolutionFallback: null,
  rayBudgetLevel: 0,
  renderWidth: 0,
  renderHeight: 0,
  denoiser: "off",
  historyFrames: 0,
  localMotionRegions: 0,
  reflectionEmitterBytes: 0,
  movingInstances: 0,
  motionUploadBytes: 0,
  materialUploadBytes: 0,
  sampledTextures: 0,
  cubeTextures: 0,
  volumeTextures: 0,
  packedTextures: 0,
  textureCopies: 0,
  skippedTextures: 0,
  fallbackMaterials: 0,
  partialMaterials: 0,
  materialPrograms: 0,
  programmedMaterials: 0,
  earlyDraws: 0,
  earlyMs: 0,
  depthReused: false,
  volumetricFog: false,
  volumetricFogBytes: 0,
  thinReflections: false,
  lightVolume: false,
  lightVolumeBytes: 0,
  volumes: 0,
  skippedVolumes: 0,
  blasBuilds: 0,
  blasRebuilds: 0,
  blasRefits: 0,
  blasQualityRebuilds: 0,
  blasReused: 0,
  instanceUpdates: 0,
  reusedInstances: 0,
  prepassBundleBuilds: 0,
  prepassReusedDraws: 0,
  visibleTriangles: false,
  askedCopies: 0,
  rayChunks: 0,
  rayClusters: 0,
  rayClusterInstances: 0,
  rayClusterLevel: 0,
  rayClusterBytes: 0,
  tlasBuilt: false,
  triangles: 0,
  materialGroups: 0,
  maskedGroups: 0,
  decalGroups: 0,
  transparentGroups: 0,
  coloredShadows: false,
  effectInstances: 0,
  particleBatches: 0,
  computedParticles: 0,
  particleUploadBytes: 0,
  preparedVertexBytes: 0,
  deformedVertices: 0,
  deformationUploadBytes: 0,
  normalUploadBytes: 0,
  rayWidth: 0,
  rayHeight: 0,
  shadowRayWidth: 0,
  shadowRayHeight: 0,
  diffuseRayWidth: 0,
  diffuseRayHeight: 0,
  reflectionRayWidth: 0,
  reflectionRayHeight: 0,
});

export type { RayTracingQuality } from "./quality.ts";

export interface RayTracingOptions extends HybridOptions {
  /** Lighting and reconstruction defaults. Individual overrides take precedence. */
  quality?: RayTracingQuality;
  ambientOcclusion?: boolean;
  reflections?: boolean;
  globalIllumination?: boolean;
}

export function checkHybridOptions(options: RayTracingOptions) {
  for (const key of hybridSettingKeys) {
    const value = options[key];
    if (value === undefined) continue;
    const error = hybridSettingError(key, value);
    if (error) throw new RangeError(error);
  }
  const { materialBinBudgetMiB: budget } = options;
  if (budget !== undefined && (!Number.isFinite(budget) || budget < 0))
    throw new RangeError("materialBinBudgetMiB must be a finite nonnegative number");
  if (options.minRenderPixels !== undefined && !(Number.isInteger(options.minRenderPixels) && options.minRenderPixels > 0))
    throw new RangeError("minRenderPixels must be a positive integer");
  if (options.reservedGpuMs !== undefined && !(options.reservedGpuMs >= 0 && options.reservedGpuMs < Infinity))
    throw new RangeError("reservedGpuMs must be a finite nonnegative number");
  if (options.maxRayInstances !== undefined && !(Number.isInteger(options.maxRayInstances) && options.maxRayInstances > 0))
    throw new RangeError("maxRayInstances must be a positive integer");
  if (options.distantRefits !== undefined && !(options.distantRefits >= 0))
    throw new RangeError("distantRefits must be a nonnegative number");
  if (options.proxyTolerance !== undefined && !(options.proxyTolerance >= 0 && options.proxyTolerance < Infinity))
    throw new RangeError("proxyTolerance must be a finite nonnegative number");
  if (options.visibleTriangles !== undefined && typeof options.visibleTriangles !== "boolean" && options.visibleTriangles !== "covered")
    throw new TypeError('visibleTriangles must be a boolean or "covered"');
  if (options.raySpread !== undefined && options.raySpread !== 1 && options.raySpread !== 2)
    throw new RangeError("raySpread must be 1 or 2");
  if (options.reflectionRoughness !== undefined && !(options.reflectionRoughness > 0 && options.reflectionRoughness <= 1))
    throw new RangeError("reflectionRoughness must be above 0 and at most 1");
  if (options.reserveTriangles !== undefined && !(Number.isInteger(options.reserveTriangles) && options.reserveTriangles >= 0))
    throw new RangeError("reserveTriangles must be a nonnegative integer");
  for (const name of ["finiteLightSpecular", "reflectionGuide", "specularAA", "reflectionDenoising", "radianceCache", "screenProbes", "lightVolume", "materialBinning", "stillOcclusion", "retainedPrepass", "rayChunks", "nearLights", "leanVaryings", "interleavedAO", "interleavedGI", "tintedShadows", "cutoutPass", "solidReflections", "closedProxies"] as const) {
    if (options[name] !== undefined && typeof options[name] !== "boolean")
      throw new TypeError(name + " must be a boolean");
  }
}

export function occlusionSamples(options: HybridOptions) {
  const traced = (options.diffuseSamples ?? 0) >= 1 && (options.reflectionSamples ?? 0) >= 1;
  return options.aoSamples ?? (traced ? 0 : 8);
}

const finest = (...strides: (1 | 2 | undefined)[]) => strides.includes(1) ? 1 : strides.includes(2) ? 2 : undefined;

// Shadows and occlusion share a dispatch on the finest grid. The rays for diffuse light and reflections leave together,
// on the finer of their two. An inactive signal inherits a grid, so that overriding a disabled effect cannot increase the cost.
export function planRayGrid(options: HybridOptions) {
  const stride = (scale = options.rayScale): 1 | 2 => scale === 0.5 ? 2 : 1;
  const visible = options.shadows !== false || (occlusionSamples(options) >= 1 && (options.aoRadius ?? 1) > 0);
  const shadow = visible ? stride(options.shadowRayScale) : undefined;
  const diffuse = (options.diffuseSamples ?? 0) >= 1 ? stride(options.diffuseRayScale) : undefined;
  const reflection = (options.reflectionSamples ?? 0) >= 1 ? stride(options.reflectionRayScale) : undefined;
  const active = [shadow, diffuse, reflection];
  const dispatch = finest(...active) ?? stride(), receivers = finest(diffuse, reflection) ?? dispatch;
  return {
    dispatch,
    receivers,
    shadow: shadow ?? dispatch,
    diffuse: diffuse ?? receivers,
    reflection: reflection ?? receivers,
    hasHalf: dispatch === 2 || active.includes(2),
    mixed: dispatch === 1 && active.includes(2),
  } as const;
}

export type RayGrid = ReturnType<typeof planRayGrid>;

export function viewUpscaler(options: HybridOptions) {
  return options.upscaler ?? (options.targetFps || options.maxRenderPixels ? "temporal" : "off");
}

function defaultSampling(options: HybridOptions): RaySampling {
  return options.targetFps ? "adaptive" : "sobol";
}

export function planSampling(options: HybridOptions) {
  const requested = options.raySampling ?? defaultSampling(options);
  const reflections = (options.reflectionSamples ?? 0) >= 1;
  const reuseMode = reflections && options.reflectionMode !== "hardware" ? options.reflectionMode : undefined;
  const reuse = !!reuseMode;
  const diffuse = (options.diffuseSamples ?? 0) >= 1;
  const bounces = diffuse ? options.diffuseBounces ?? 1 : 0;
  const denoiser = options.denoiser ?? (requested === "adaptive" ? "temporal" : "spatial");
  const joint = denoiser === "dlss-rr" || denoiser === "metalfx-denoised";
  const accumulate = denoiser === "temporal" || denoiser === "auto" || joint;
  const upscale = viewUpscaler(options);
  const adaptive = requested === "adaptive" && accumulate;
  const grid = planRayGrid(options);
  // A provider removes the noise of single pixels, and light that was spread from every fourth one is none.
  const full = planRayGrid({ ...options, rayScale: 1, shadowRayScale: 1, diffuseRayScale: 1, reflectionRayScale: 1 });
  return {
    rays: {
      own: {
        denoiser: accumulate ? "temporal" : denoiser === "off" ? "off" : "spatial",
        grid,
        // Feedback comes from the last frames.
        sampling: adaptive ? "adaptive" : "sobol",
        spread: { shadow: 1, diffuse: 1, reflection: 1 },
      },
      /** For a frame that a joint provider denoises. It can give up at any time, so a view has what both need. */
      provided: {
        denoiser: "provider",
        grid: full,
        sampling: "sobol",
        spread: { shadow: grid.shadow ** -2, diffuse: grid.diffuse ** -2, reflection: grid.reflection ** -2 },
      },
    },
    reconstruct: reuse || upscale !== "off" || denoiser === "oidn" || joint,
    motion: reuse || accumulate || upscale !== "off",
    validateColor: reuse || adaptive,
    bounces,
    interleavedAO: !!options.interleavedAO && !options.stillOcclusion && accumulate,
    interleavedGI: !!options.interleavedGI && !diffuse && !reflections && accumulate,
    classifyReflections: adaptive && reflections,
    // Velocity and previous HDR use two sampled slots together. Adaptive
    // feedback needs just the velocity slot.
    historyTextures: reuse ? 2 : Number(adaptive),
    reuseMode,
    accumulate,
  } as const;
}

/** Resolve the same controls for an installed renderer, a standalone pass
 * or a bundled application. Explicit effect switches override sample counts. */
export function rayTracingOptions(options: RayTracingOptions = {}): HybridOptions {
  const { quality = "high", ambientOcclusion, reflections, globalIllumination, ...settings } = options;
  checkHybridOptions(options);
  const preset = qualityProfiles[quality];
  const overrides = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
  const samples = qualitySamples(preset, options);
  return {
    shadows: true,
    upscaler: "auto",
    denoiser: "temporal",
    raySampling: defaultSampling(options),
    reflectionMode: "hardware",
    ...preset,
    // Rough reflections have the light of the probes, which come with diffuse light. Without it they keep the environment
    // from the same roughness on. Rays for all of them would cost more than the diffuse light does.
    ...(samples.reflectionSamples >= 1 && samples.diffuseSamples < 1 ? { reflectionRoughness: 0.4 } : {}),
    ...overrides,
    ...samples,
  };
}
