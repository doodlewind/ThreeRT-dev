// What the passes of a view know about its frame. Each part of the pipeline fills in its own fields before the upload.
import * as THREE from "three/webgpu";
import { depthTransform } from "./hybrid-depth.ts";
import { emitterCapacity } from "./hybrid-emitter-feedback.ts";
import { clamp, occlusionSamples, type HybridOptions } from "./hybrid-options.ts";
import { array, f32, mat3x3f, mat4x4f, struct, u32, vec2f, vec3f, vec4f, vec4u, type View } from "./hybrid-struct.ts";

export const regionCapacity = 16;
export const volumeCapacity = 8;
export const shadowLightCapacity = 11;

export const Light = struct("Light", {
  /** Of a local light. A distant one has the direction towards it. */
  position: vec3f,
  local: f32,
  color: vec3f,
  /** How much of the light its shadow takes away. */
  shadow: f32,
  /** Zero has no end. */
  range: f32,
  decay: f32,
  /** The cosines of the cone, -1 for every direction. */
  outerCone: f32,
  innerCone: f32,
  /** From what the light aims at towards it. */
  direction: vec3f,
  radius: f32,
});
export interface Light extends View<typeof Light> {}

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

  /** Turns the random samples. It stays at zero without a history to add them up. */
  frame: u32,
  /** Which pixel of its cell a half-size pass takes. */
  phase: u32,
  /** In frames. Zero without any motion. */
  historyLimit: u32,
  /** Whether light adds up here. A reconstruction can do it in its own place. */
  accumulates: u32,
  hasPreviousView: u32,
  /** Whether light of the last frame is still valid. */
  hasHistory: u32,
  /** How far the adaptive sampling saves rays. */
  rayBudgetLevel: u32,
  skyMoves: u32,
  /** The most that the history may count, of the shadow of each light and of the occlusion. */
  shadowHistory: vec4f,
  /** How many frames of each light can add up by now. Zero without any, and above the limit it bounds nothing. */
  diffuseAge: f32,
  reflectionAge: f32,
  /** Whether any light changed without a region. */
  lightChanged: u32,
  /** Spheres where the light changed. A negative radius is one that moves on. */
  regions: array(vec4f, regionCapacity),
  regionCount: u32,

  exposure: f32,
  /** The first texel of an exposure meter, in half floats. The GPU copies it here. */
  meteredExposure: vec4u,

  lightCount: u32,
  /** How many of the lights also reach the hits of other rays. */
  secondaryLightCount: u32,
  /** The list of the lights at a hit, or zero for those here. */
  lightList: u32,
  /** A bit for every light whose reach only its own nodes know. */
  unknownReach: u32,
  shadowSamples: u32,
  occlusionSamples: u32,
  diffuseRays: u32,
  reflectionRays: u32,
  reflectionBounces: u32,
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
  /** Ambient and hemisphere lights. */
  skyLight: vec3f,
  groundLight: vec3f,
  skyDirection: vec3f,

  fogColor: vec3f,
  /** Of exponential fog. */
  fogDensity: f32,
  linearFog: u32,
  fogStart: f32,
  fogEnd: f32,
  fogAlbedo: f32,
  fogAnisotropy: f32,
  mediaCount: u32,
  media: array(LocalMedium, volumeCapacity),

  emitterCount: u32,
  /** Whether there are more emitters than here, in a table that ranks them. */
  ranksEmitters: u32,
  emitterPower: array(vec4f, emitterCapacity / 4),
  emitterBounds: array(vec4f, emitterCapacity),

  /** Eight bits for each light: the ray mask of what casts its shadow. */
  casters: vec4u,
  /** Last, so that an upload can end after the lights there are. */
  lights: array(Light, shadowLightCapacity),
});
export interface ViewParams extends View<typeof ViewParams> {}

/** What the options of a renderer decide for all of its frames. */
export function writeSettings(params: ViewParams, options: HybridOptions) {
  const { diffuseSamples = 0, reflectionSamples = 0 } = options;
  if (diffuseSamples >= 1 || reflectionSamples >= 1) {
    params.reflectionRays = Math.floor(clamp(reflectionSamples, 0, 64));
    params.reflectionBounces = options.reflectionBounces ?? 1;
    params.transparentLayers = options.maxTransparentLayers ?? 4;
    params.transmissionCrossings = options.maxTransmissionCrossings ?? 4;
  }
  params.shadowSamples = Math.floor(clamp(options.shadowSamples ?? 8, 1, 128));
  params.occlusionRadius = clamp(options.aoRadius ?? 1, 0, 1e6);
  params.occlusionSamples = params.occlusionRadius ? Math.floor(clamp(occlusionSamples(options), 0, 128)) : 0;
  params.normalBias = clamp(options.normalBias ?? 0.002, 0, 1e3);
  params.occlusionStrength = clamp(options.aoStrength ?? 1, 0, 1);
  params.shadowDistance = clamp(options.shadowDistance ?? 1000, 0.001, 1e8);
}

const matrix = new THREE.Matrix4(), vector = new THREE.Vector3();

export function writeCamera(params: ViewParams, camera: THREE.Camera) {
  depthTransform(camera, matrix).toArray(params.worldFromClip);
  matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).toArray(params.clipFromWorld);
  if (camera instanceof THREE.OrthographicCamera) {
    camera.getWorldDirection(vector).negate().toArray(params.eye);
    params.perspective = 0;
  } else {
    camera.getWorldPosition(vector).toArray(params.eye);
    params.perspective = 1;
  }
}
