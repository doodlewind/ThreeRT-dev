// What the passes of a view know about its frame. Each part of the pipeline fills in its own fields before the upload.
import * as THREE from "three/webgpu";
import { depthTransform } from "./depth.ts";
import { clamp, occlusionSamples, type HybridOptions } from "../settings/options.ts";
import { array, f32, mat3x3f, mat4x4f, struct, u32, vec2f, vec3f, vec4f, vec4u, type View } from "../graph/struct.ts";
import { Light } from "./light.ts";

export const regionCapacity = 16;
export const volumeCapacity = 8;
/** Lights with a shadow at the camera. A byte holds the place of one, and its last value stands for none. */
export const shadowLightCapacity = 255;
export const emitterCapacity = 16;
export const stillLampCapacity = 24;
/** Of balls around what moves through a prepared scene. */
export const moverCapacity = 64;
/** More of them than that, or one of an unknown size: rays look everywhere. */
export const MOVERS_ANYWHERE = 0xffffffff;
/** The most that `maxTransparentLayers` can ask for. */
export const layerCapacity = 16;

export const LocalMedium = struct("LocalMedium", {
  worldToLocal: mat4x4f,
  /** Radiance, and the extinction with a sign for the shape. With zero the others name a program. */
  scattering: vec4f,
});

export const ViewParams = struct("ViewParams", {
  worldFromClip: mat4x4f,
  clipFromWorld: mat4x4f,
  previousWorldFromClip: mat4x4f,
  previousClipFromWorld: mat4x4f,
  /** The position of the camera. An orthographic one has the direction towards it. */
  eye: vec3f,
  perspective: f32,
  /** The offset of the picture in pixels. */
  jitter: vec2f,
  previousJitter: vec2f,

  /** Turns the random samples. It stays at zero without a history to add them up, and a camera cut takes it back there. */
  frame: u32,
  /** Counts the frames from one, for the age of what the world keeps. It never goes back. */
  clock: u32,
  /** Which pixel of its cell a half-size pass takes. */
  phase: u32,
  /** In frames. Zero without any motion. */
  historyLimit: u32,
  /** Whether the light of the rays adds up here. A reconstruction can do it in its own place. */
  accumulates: u32,
  /** The same for the light of the probes, which adds up here in any case. */
  probesAccumulate: u32,
  hasPreviousView: u32,
  /** Whether light of the last frame is still valid. */
  hasHistory: u32,
  /** How far the adaptive sampling saves rays. */
  rayBudgetLevel: u32,
  skyMoves: u32,
  /** The most that the history of its shadow may count, for each light, four by four. */
  shadowHistory: array(vec4f, Math.ceil(shadowLightCapacity / 4)),
  occlusionHistory: f32,
  /** How many frames of each light can add up by now. Zero without any, and above the limit it bounds nothing. */
  diffuseAge: f32,
  reflectionAge: f32,
  /** Whether any light changed, or something moved that has no region. */
  lightChanged: u32,
  /** Spheres around what moved. */
  regions: array(vec4f, regionCapacity),
  regionCount: u32,

  exposure: f32,
  /** The first texel of an exposure meter, in half floats. The GPU copies it here. */
  meteredExposure: vec4u,

  lightCount: u32,
  /** The slots of every pixel, where so few lights shine that each has a channel of its own: a byte for each, as in
   * shadow-channels.ts. Zero where the pixels have to choose. */
  fewLights: u32,
  shadowSamples: u32,
  occlusionSamples: u32,
  diffuseRays: u32,
  reflectionRays: u32,
  reflectionBounces: u32,
  /** From this roughness on there are no rays, where the options say so (`reflectionRoughness`). */
  reflectionLimit: f32,
  /** Whether a reflection finds its hit in the last picture. */
  reusesPicture: u32,
  transparentLayers: u32,
  transmissionCrossings: u32,
  normalBias: f32,
  occlusionRadius: f32,
  occlusionStrength: f32,
  shadowDistance: f32,
  secondaryDistance: f32,
  decalDepth: f32,
  /** In levels, for a picture that will be enlarged. */
  textureBias: f32,
  time: f32,

  /** The map of the environment: a panorama above zero, a cube below. */
  environment: f32,
  environmentIntensity: f32,
  environmentRotation: mat3x3f,
  environmentTint: vec3f,
  /** Zero has no other tint at the horizon. */
  horizonFalloff: f32,
  horizonTint: vec3f,
  /** Zero has no glow. */
  glowExponent: f32,
  glowTint: vec3f,
  glowDirection: vec3f,

  fogColor: vec3f,
  /** Of exponential fog. */
  fogDensity: f32,
  linearFog: u32,
  fogStart: f32,
  fogEnd: f32,
  /** The depth where the cells in the air begin: the near plane of an orthographic camera. */
  cellStart: f32,
  mediaCount: u32,
  /** A bit for each volume that only the rays for reflections meet. */
  mirroredMedia: u32,
  media: array(LocalMedium, volumeCapacity),

  emitterCount: u32,
  /** Whether there are more emitters than here, in a table that ranks them. */
  ranksEmitters: u32,
  emitterPower: array(vec4f, emitterCapacity / 4),
  emitterBounds: array(vec4f, emitterCapacity),

  /** The lamps whose light is in a prepared scene already: their places and strengths, then their ranges and radii. */
  stillLampCount: u32,
  stillLamps: array(vec4f, 2 * stillLampCapacity),
  /** Balls around those who move there (scene/movers.ts). A ray that passes all of them need not be sent. */
  moverCount: u32,
  movers: array(vec4f, moverCapacity),

  /** The strongest distant light, black without any. One with a shadow comes first. */
  sun: Light,
  /** Those with a shadow at the camera. Last, so that an upload can end after the lights there are. */
  lights: array(Light, shadowLightCapacity),
});
export interface ViewParams extends View<typeof ViewParams> {}

/** What the options of a renderer decide for all of its frames. */
export function writeSettings(params: ViewParams, options: HybridOptions) {
  const { diffuseSamples = 0, reflectionSamples = 0 } = options;
  if (diffuseSamples >= 1 || reflectionSamples >= 1) {
    params.reflectionRays = Math.floor(clamp(reflectionSamples, 0, 64));
    params.reflectionBounces = options.reflectionBounces ?? 1;
    params.transparentLayers = Math.min(options.maxTransparentLayers ?? 4, layerCapacity);
    params.transmissionCrossings = options.maxTransmissionCrossings ?? 4;
  }
  params.shadowSamples = Math.floor(clamp(options.shadowSamples ?? 8, 1, 128));
  params.occlusionRadius = clamp(options.aoRadius ?? 1, 0, 1e6);
  params.occlusionSamples = params.occlusionRadius ? Math.floor(clamp(occlusionSamples(options), 0, 128)) : 0;
  params.normalBias = clamp(options.normalBias ?? 0.002, 0, 1e3);
  params.occlusionStrength = clamp(options.aoStrength ?? 1, 0, options.stillOcclusion ? 2 : 1);
  params.shadowDistance = clamp(options.shadowDistance ?? 1000, 0.001, 1e8);
}

const matrix = new THREE.Matrix4(), vector = new THREE.Vector3();

/** The lamps that a prepared scene has in its light. They are not drawn, so nobody has placed them for this frame. */
export function writeStillLamps(params: ViewParams, lamps: readonly THREE.PointLight[], radius: number) {
  let count = 0;
  for (const lamp of lamps) {
    const { r, g, b } = lamp.color, power = lamp.intensity * (0.2126 * r + 0.7152 * g + 0.0722 * b);
    if (!(power > 0) || count === stillLampCapacity) continue;
    const { x, y, z } = lamp.getWorldPosition(vector), range = lamp.distance > 0 ? lamp.distance : 1e6;
    params.stillLamps.set([x, y, z, power, range, (lamp.userData.radius as number | undefined) ?? radius, 0, 0], 8 * count);
    count++;
  }
  params.stillLampCount = count;
}

export function writeCamera(params: ViewParams, camera: THREE.Camera) {
  depthTransform(camera, matrix).toArray(params.worldFromClip);
  matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).toArray(params.clipFromWorld);
  if (camera instanceof THREE.OrthographicCamera) {
    camera.getWorldDirection(vector).negate().toArray(params.eye);
    params.perspective = 0;
    params.cellStart = camera.near;
  } else {
    camera.getWorldPosition(vector).toArray(params.eye);
    params.perspective = 1;
    params.cellStart = 0;
  }
}
