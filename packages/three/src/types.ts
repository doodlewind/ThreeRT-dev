// Engine bridge types for `@threert/three`.
// Structurally 1:1 compatible with `globalThis.__engine` (`@threert/scene` Engine, `renderer/src/api.rs`,
// `renderer/web` wasm32, and `path/` native JSC host), without requiring user apps to import `@threert/scene`.

import type * as THREE from "three";

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type PresetName = "cinematic" | "preview";

export type QualityTier = "native" | "quality" | "balanced" | "performance" | "ultra-performance";
export type QualityRequest = "auto" | QualityTier | { scale: number };

export type ReconstructionMethod =
  | "builtin"
  | "builtin-upscaler"
  | "fsr"
  | "metalfx"
  | "metalfx-denoised"
  | "dlss"
  | "dlss-rr";

export type ReconstructionRequest = "auto" | ReconstructionMethod | readonly ReconstructionMethod[];
export type FrameGenerationRequest = "off" | "auto" | "2x";
export type LatencyRequest = "off" | "on" | "boost";

export interface RenderingRequest {
  quality?: QualityRequest;
  reconstruction?: ReconstructionRequest;
  frameGeneration?: FrameGenerationRequest;
  latency?: LatencyRequest;
}

export interface RenderingStatus {
  quality: { requested: QualityRequest; renderScale: number; dynamic: boolean };
  reconstruction: {
    requested: ReconstructionRequest;
    active: ReconstructionMethod;
    available: ReconstructionMethod[];
    skipped: { method: ReconstructionMethod; reason: string }[];
  };
  frameGeneration: { requested: FrameGenerationRequest; active: "off" | "2x"; available: boolean; reason?: string };
  latency: { requested: LatencyRequest; active: LatencyRequest; available: boolean; reason?: string };
}

export interface LightCommonDesc {
  color: Vec3;
  castShadow: boolean;
  volumetricScattering?: number;
  specularScale?: number;
}

export type LightDesc =
  | (LightCommonDesc & { type: "directional"; intensity: number; angularDiameter: number })
  | (LightCommonDesc & { type: "point"; intensity: number; radius: number; range: number })
  | (LightCommonDesc & { type: "spot"; intensity: number; radius: number; range: number; angle: number; penumbra: number })
  | (LightCommonDesc & {
      type: "rect";
      intensity: number;
      width: number;
      height: number;
      range?: number;
      barnDoorAngle?: number;
      visible?: boolean;
    });

export type ExposureDesc =
  | { mode: "manual"; ev100: number }
  | { mode: "auto"; compensation: number; minEv100: number; maxEv100: number };

export interface CameraDesc {
  fov: number;
  near: number;
  far: number;
  exposure: ExposureDesc;
  dof?: { focusDistance: number; fStop: number; sensorWidth: number };
}

export type SkyDesc =
  | {
      type: "atmosphere";
      sun: number | null;
      groundAlbedo: Vec3;
      rayleighScale: number;
      mieScale: number;
      mieAnisotropy: number;
      skyLightIntensity: number;
      dynamic?: boolean;
      glow?: Vec3;
      horizonGlow?: [number, number, number, number];
      aerial?: number;
      altitude?: number;
    }
  | { type: "color"; color: Vec3; intensity: number; skyLightIntensity: number }
  | { type: "hdri"; texture: number; intensity: number; rotation: number; skyLightIntensity: number }
  | {
      type: "gradient";
      zenith: Vec3;
      horizon: Vec3;
      ground: Vec3;
      intensity: number;
      horizonExponent?: number;
      glow?: { color: Vec3; intensity: number; height?: number; width?: number; power?: number };
      clouds?: {
        coverage: number;
        color: Vec3;
        scale?: number;
        seed?: number;
        map?: number;
        threshold?: [number, number];
        gain?: number;
        projection?: number;
        bias?: number;
        fade?: number;
      };
      skyLightIntensity: number;
    };

export interface FogDesc {
  type: "exponentialHeight";
  density: number;
  heightFalloff: number;
  height?: number;
  color: Vec3;
  intensity?: number;
  startDistance?: number;
  maxOpacity?: number;
  volumetric?: { scattering: number; anisotropy: number; extinctionScale?: number; albedo?: Vec3; distance?: number };
}

export interface EnvironmentDesc {
  sky: SkyDesc;
  background?: Vec3;
  fog?: FogDesc;
  wetness?: number;
  rain?: number;
  cloudCover?: number;
}

export interface MaterialDesc {
  name: string;
  color: Vec3;
  opacity: number;
  metalness: number;
  roughness: number;
  emissive: Vec3;
  emissiveIntensity: number;
  map?: number;
  normalMap?: number;
  normalScale?: Vec2;
  roughnessMap?: number;
  metalnessMap?: number;
  aoMap?: number;
  emissiveMap?: number;
  specularIntensity?: number;
  clearcoat?: number;
  clearcoatRoughness?: number;
  transmission?: number;
  transmissionMap?: number;
  ior?: number;
  doubleSided: boolean;
  alphaTest?: number;
  transparent?: boolean;
  shader?: { id: string; params: number[]; textures: (number | null)[] };
  unlit?: boolean;
  vertexColors?: boolean;
}

export interface TextureDesc {
  uri?: string;
  size?: Vec2;
  format?: "rgba8" | "rgba16f" | "rgba32f";
  flipY?: boolean;
  stream?: string;
  srgb: boolean;
  wrap: boolean;
  repeat: Vec2;
  offset: Vec2;
}

export type ObjectDesc =
  | { name: string; parent: number | null; castShadow: boolean; movable?: boolean; kind: "group" }
  | {
      name: string;
      parent: number | null;
      castShadow: boolean;
      movable?: boolean;
      kind: "mesh";
      geometry: number;
      material: number;
      materials?: number[];
      dynamicGeometry?: boolean;
    }
  | { name: string; parent: number | null; castShadow: boolean; movable?: boolean; kind: "light"; light: LightDesc }
  | { name: string; parent: number | null; castShadow: boolean; movable?: boolean; kind: "camera"; camera: CameraDesc }
  | {
      name: string;
      parent: number | null;
      castShadow: boolean;
      movable?: boolean;
      kind: "volume";
      shape: "box" | "sphere";
      volume: { id: string; params: number[] };
      majorant: number;
      g: number;
      homogeneous?: boolean;
      animated?: boolean;
      grid?: number;
    }
  | {
      name: string;
      parent: number | null;
      castShadow: boolean;
      movable?: boolean;
      kind: "instanced";
      geometry: number;
      procedural?: boolean;
      materials: number[];
      count: number;
    };

export interface SettingsDesc {
  name: string;
  preset: PresetName;
  overrides?: Record<string, unknown>;
  width: number;
  height: number;
  time: number;
  camera: number;
}

export interface PickHit {
  target: string;
  object?: THREE.Object3D;
  point: Vec3;
  ray: { origin: Vec3; direction: Vec3 };
  instanceId?: number;
}

/** Low-level engine interface implemented by `threert-path` (native JSC), `renderer/web` (wasm32), and tests. */
export interface PathEngine {
  geometry(
    id: number,
    positions: Float32Array,
    normals: Float32Array,
    uvs: Float32Array,
    indices: Uint32Array,
    groups?: Uint32Array | null,
    colors?: Float32Array | null,
  ): void;
  texture(id: number, desc: TextureDesc, data: Uint8Array | null): void;
  /** Optional zero-copy native `threert-canvas2d` bitmap texture upload (`Image` / `ImageBitmap` / `HTMLCanvasElement`). */
  bitmapTexture?(id: number, desc: TextureDesc, bitmapId: number): void;
  /** Optional fast in-place update for an active `StreamTexture` (`THREE.CanvasTexture` / video / dynamic `DataTexture`). */
  writeStream?(name: string, width: number, height: number, data: Uint8Array | null, bitmapId?: number): boolean;
  shader(name: string, code: string, helpers: string): void;
  volumeFunction(name: string, code: string, helpers: string): void;
  material(id: number, desc: MaterialDesc): void;
  object(id: number, desc: ObjectDesc): void;
  transform(id: number, trs: Float32Array): void;
  matrix?(id: number, elements: Float32Array): void;
  instances(
    id: number,
    count: number,
    matrices: Float32Array | null,
    colors: Float32Array | null,
    customData: Float32Array | null,
  ): void;
  visible(id: number, visible: boolean): void;
  power(id: number, power: number): void;
  customData(id: number, v: [number, number, number, number]): void;
  light(id: number, desc: LightDesc): void;
  camera(id: number, desc: CameraDesc): void;
  remove(id: number): void;
  environment(desc: EnvironmentDesc): void;
  settings(desc: SettingsDesc): void;
  setRendering?(json: string): void;
  renderingStatus?(): string;
  /** Native / Wasm host hook: commits pending `World` changes to `LiveCore` and renders one path-traced frame. */
  renderFrame?(width: number, height: number, dt: number): string | void;
  /** Hardware BVH screen-space pick (`u`, `v` in `[0, 1]` from top-left). */
  pick?(u: number, v: number): string | null;
}

export interface SyncStats {
  created: number;
  updated: number;
  removed: number;
}

export interface ThreeRTRendererParameters {
  /** Target canvas (`globalThis.__threertGpuCanvas` in native ThreeRT hosts, or a browser `<canvas>`). */
  canvas?: HTMLCanvasElement | OffscreenCanvas | null;
  /** Accepted for `THREE.WebGLRenderer` / `THREE.WebGPURenderer` constructor compatibility. */
  antialias?: boolean;
  /** When true and `scene.background` is null, transparent clear state is tracked (`getClearAlpha()`). */
  alpha?: boolean;
  /** Optional explicit engine implementation (defaults to `globalThis.__engine`). */
  engine?: PathEngine;
  /** Render preset (`"cinematic"` default, or `"preview"`). */
  preset?: PresetName;
  /** Optional preset overrides (e.g. `{ native: { maxBounces: 6 }, post: { bloom: { intensity: 0.4 } } }`). */
  presetOverrides?: Record<string, unknown>;
  /** Exposure mode: `"manual"` (default, driven by `toneMappingExposure`) or `"auto"` (histogram auto-exposure). */
  exposureMode?: "manual" | "auto";
  /** Initial live rendering quality / denoiser / upscaler request. */
  rendering?: RenderingRequest;
  /** Default radius in world units for `THREE.Points` converted into ray-traced micro-quads (default `0.025`). */
  pointSizeScale?: number;
  /** Default half-width in world units for `THREE.Line` / `THREE.LineSegments` converted into ray-traced ribbons (default `0.006`). */
  lineThickness?: number;
}
