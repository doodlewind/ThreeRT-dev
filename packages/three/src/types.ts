// Engine bridge types for `@threert/three`.
// Structurally 1:1 compatible with `globalThis.__engine` (`@threert/scene` Engine, `renderer/src/api.rs`,
// `renderer/web` wasm32, and `path/` native JSC host), without requiring user apps to import `@threert/scene`.

import type * as THREE from "three";

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type PresetName = "cinematic" | "preview";

// The live view's rendering settings, as the engine takes and reports them (`@threert/scene`'s `rendering`,
// renderer/src/live/rendering.rs): the layer's tests hold these to those.

export type QualityTier = "native" | "quality" | "balanced" | "performance" | "ultra-performance";
/** How many rays, as the render resolution: `"auto"` (dynamic resolution), a named tier, or a scale in (0, 1]. */
export type QualityRequest = "auto" | QualityTier | number;

/** One way of reconstructing the frame. `custom:<id>` names a provider the embedding renderer registered. */
export type ReconstructionMethod = "builtin" | "builtin-upscaler" | "off" | "fsr" | "metalfx" | "metalfx-denoised" | "dlss" | "dlss-rr" | `custom:${string}`;
/** A method, or an order of preference. */
export type ReconstructionRequest = "auto" | ReconstructionMethod | readonly ReconstructionMethod[];
/** Frames shown per frame rendered. */
export type FrameGenerationRequest = "off" | "auto" | "2x" | "3x" | "4x";
export type FrameGenerationMethod = "metalfx";
/** How far the CPU may run ahead of the GPU. */
export type LatencyRequest = "off" | "auto" | "on";

/** The settings to change; those left out stay as they are. */
export interface RenderingRequest {
  quality?: QualityRequest;
  reconstruction?: ReconstructionRequest;
  frameGeneration?: FrameGenerationRequest;
  latency?: LatencyRequest;
}

export type SkipReason = "unavailable" | "unsupported" | "provider-error" | "diagnostic-view";

/** What the last frame ran, with requests not yet applied shown as requested. */
export interface RenderingStatus {
  readonly quality: { readonly requested: string; readonly scale: number; readonly dynamic: boolean };
  readonly reconstruction: {
    /** The request, as a comma-separated list or "auto". */
    readonly requested: string;
    /** The method the last frame ran; null before the first frame. */
    readonly active: ReconstructionMethod | null;
    /** Who removed the noise and who upscaled: "builtin", "none" or a method. */
    readonly denoise: string;
    readonly upscale: string;
    /** Why the first method asked for did not run (null when it did, or for "auto"). */
    readonly fallback: SkipReason | null;
    /** Every method tried before the one that ran, and why it did not. */
    readonly skipped: readonly { readonly method: string; readonly reason: SkipReason; readonly detail: string }[];
  };
  readonly frameGeneration: {
    readonly requested: FrameGenerationRequest;
    readonly active: "off" | "2x";
    readonly method: FrameGenerationMethod | null;
    readonly fallback: SkipReason | null;
    readonly detail: string | null;
  };
  readonly latency: { readonly requested: LatencyRequest; readonly active: "on" | "off"; readonly framesInFlight: number };
}

export interface LightCommonDesc {
  color: Vec3;
  castShadow: boolean;
  volumetricScattering?: number;
  specularScale?: number;
}

/** With a `decay` the light falls off as in Three.js, over the distance and at the edge of its cone. Without one it follows
 * the inverse square, and glTF's cone. */
interface ThreeFalloff {
  decay?: number;
}

export type LightDesc =
  | (LightCommonDesc & { type: "directional"; intensity: number; angularDiameter: number })
  | (LightCommonDesc & { type: "point"; intensity: number; radius: number; range: number } & ThreeFalloff)
  | (LightCommonDesc & { type: "spot"; intensity: number; radius: number; range: number; angle: number; penumbra: number } & ThreeFalloff)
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
  /** The material's meshes carry the geometry's vertex colours for its function to read; its colour is not multiplied by them. */
  vertexColorData?: boolean;
  /** A vertex function (registered as a function is, its code declared `fn vf_<name>`): it moves the vertices of a mesh of the material. */
  vertex?: { id: string; params: number[] };
  unlit?: boolean;
  /**
   * three.js `Material.toneMapped`, where it is false: what the material shows to the camera is not scaled by the
   * exposure. (The tone mapping is of the whole picture: with one other than none it is applied to it all the same.)
   */
  toneMapped?: boolean;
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
    }
  | {
      name: string;
      parent: number | null;
      castShadow: boolean;
      movable?: boolean;
      /** `count` quads that the particle function `emitter` places every frame, drawn with `material`. */
      kind: "particles";
      count: number;
      emitter: { id: string; params: number[] };
      material: number;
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
  /** A particle function's WGSL (`fn pf_<name>`), which places the quads of the particles objects that name it. */
  particleFunction(name: string, code: string, helpers: string): void;
  /** A particles object's data for its particles: `rows` vec4 each, a particle after another (`pdata` in its function). */
  particleData(id: number, rows: number, data: Float32Array): void;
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

export interface PathTracedRendererParameters {
  /** Target canvas (`globalThis.__threertGpuCanvas` in native ThreeRT hosts, or a browser `<canvas>`). */
  canvas?: HTMLCanvasElement | OffscreenCanvas | null;
  /** Accepted for `THREE.WebGLRenderer` / `THREE.WebGPURenderer` constructor compatibility. */
  antialias?: boolean;
  /** When true and `scene.background` is null, transparent clear state is tracked (`getClearAlpha()`). */
  alpha?: boolean;
  /** Optional explicit engine implementation (defaults to `globalThis.__engine`). */
  engine?: PathEngine;
  /** Render preset (`"cinematic"` default, or `"preview"`): how the picture is traced and, with `look: "preset"`, its look. */
  preset?: PresetName;
  /** Optional preset overrides (e.g. `{ native: { maxBounces: 6 }, post: { bloom: { intensity: 0.4 } } }`). */
  presetOverrides?: Record<string, unknown>;
  /**
   * Where the picture's look comes from. `"three"` (default): three.js's renderer properties, as its own renderers
   * show them: `toneMapping` (none by default) with `toneMappingExposure`, and no lens effects. `"preset"`: the
   * preset's post chain as it is (the film rendering with its tone curve, bloom, a vignette); `toneMapping` is not
   * read, and `toneMappingExposure` is the exposure.
   */
  look?: "three" | "preset";
  /** Exposure mode: `"manual"` (default, driven by `toneMappingExposure`) or `"auto"` (histogram auto-exposure). */
  exposureMode?: "manual" | "auto";
  /** Initial live rendering quality / denoiser / upscaler request. */
  rendering?: RenderingRequest;
  /**
   * What compiles a three.js node material (TSL) into a material function: `compileNodeMaterial` of
   * `@threert/three/tsl`. Without it a node material is drawn as the standard material it extends.
   */
  nodeMaterials?: NodeMaterialCompiler | null;
}

/** What a frame's uniforms may ask of (three.js's own update callbacks take the same names). */
export interface NodeMaterialFrame {
  camera: import("three").Camera | null;
  scene: import("three").Scene | null;
  renderer: unknown;
  material: import("three").Material | null;
  /** The actual object for per-object hybrid and particle inputs, null for a material-only frame. */
  object: import("three").Object3D | null;
  time: number;
}

/** One interpolant supplied by the hybrid renderer at a vertex or ray hit. */
export type HybridAttribute = {
  name: string;
  size: number;
  instanced: boolean;
  /** Explicit bufferAttribute(...) input. Named inputs resolve on the current geometry. */
  source?: import("three").BufferAttribute | import("three").InterleavedBufferAttribute;
  /** The attribute itself where compute shaders write it, so that only the GPU has its values. */
  storage?: import("three").BufferAttribute;
};

/** What a hybrid vertex program reads of the GPU. */
export interface VertexResource {
  /** The variable of the program. */
  name: string;
  type: string;
  /** For a buffer. */
  space?: "storage,read" | "uniform";
  /** Its `value` is the attribute, array or texture. An application can put in another one at any time. */
  node: { value: any };
  /** The attribute of the geometry with this name, instead of the value of the node. */
  attribute?: string;
}

/** A buffer that a surface reads at a hit. An application can put another attribute into the node at any time. */
export type StorageInput = Pick<VertexResource, "node" | "attribute">;

/** A node material's surface slots as a material function (`@threert/three/tsl`, docs/MATERIAL_FUNCTIONS.md). */
export interface CompiledNodeMaterial {
  /** Extra interpolants in declaration order. Geometry names never enter the program hash. */
  attributes?: HybridAttribute[];
  perObject?: boolean;
  /** The function's name: a hash of its code, so materials with the same nodes share one function. */
  name: string;
  /** The body of `fn mf_<name>(i: MatIn, m: Material, base: MatOut) -> MatOut` (`o` is the result). */
  code: string;
  /** Module-scope WGSL the body calls (`wgslFn` functions, the functions three.js generates). */
  helpers: string;
  /** Frame values. The path ABI has 32 floats. Hybrid surfaces can reference extra property rows. */
  params(frame: NodeMaterialFrame): number[];
  /** The function's textures, up to eight on the path ABI or sixteen with extended hybrid bindings. */
  textures: import("three").Texture[];
  /** The storage buffers that the hybrid surface reads, by their number in the shader. */
  storage?: StorageInput[];
  /** The slots compiled. */
  used: string[];
  /**
   * The slots left to the standard material, each with what it needed and a hit does not have. `alternative` where
   * it is what the slot's nodes read (not the slot itself that the path tracer has no place for): the material can
   * give the path tracer a node of its own around the one that reads it, `rayTraced(raster, traced)` of
   * `@threert/three/nodes`.
   */
  dropped: { slot: string; needs: string[]; alternative?: boolean }[];
  /** What is carried over as something close, not the same. */
  approximations: string[];
  /**
   * The function writes the colour the material shows (an unlit type's colorNode, an outputNode, a fragmentNode):
   * the material is sent as the engine's unlit one, its own colour as 1 (the unit of the function's).
   */
  shown: boolean;
  /** Hybrid only. A final color transform that reads the lit output at a hit. */
  afterLighting?: string;
  /** Hybrid only. A custom LightingModel.direct body for one light at a hit. */
  directLighting?: string;
  /** A material callback runs during camera rendering. Do not replay it in a receiver pass. */
  cameraUpdates?: boolean;
  /** A surface graph can reject a candidate even without alphaTest or maskNode. */
  discards?: boolean;
  /** A dropped RGB-only colorNode leaves the independent opacity graph intact. */
  rgbFallback?: boolean;
  /** Same coverage and shadow masks without the independent RGB shading.
   * Only for queries that consume alpha alone. */
  coverageCode?: string;
  /** A surface slot was compiled: `code` is a material function's body (false: the material has only a `vertex`). */
  surface: boolean;
  /**
   * The material's positionNode as a vertex function of the engine's skinning pass (skin.wgsl): the body that sets
   * `p`, the corner's new position in the mesh's own space, its helpers, and its 32 parameter floats as its
   * uniforms are now. Null where the material has none, or it could not be compiled (`dropped`).
   */
  vertex: {
    name: string; code: string; helpers: string; params(frame: NodeMaterialFrame): number[];
    /** Hybrid compute bindings. Path vertex programs receive none. */
    resources?: VertexResource[];
    /** The program also gives the normal of the vertex, in the mesh's own space. */
    normal?: boolean;
    /** Width of the hybrid vertex uniform block, in vec4 rows. */
    parameterSlots?: number;
    /** The camera still needs the authored position graph's varyingProperty writes. */
    writesVaryings?: boolean;
    attributes?: HybridAttribute[];
    /** Parameters must be evaluated for individual meshes, even with a shared geometry and material. */
    perObject?: boolean;
  } | null;
  /** A local-space vertex function used only by shadow rays, independent of positionNode. */
  shadowVertex?: NonNullable<CompiledNodeMaterial["vertex"]>;
  /**
   * The per-instance attributes the function reads, each where it is among an instance's four custom floats: the
   * renderer sends them as the instances' custom data.
   */
  instanced: { name: string; at: number; size: number }[];
  /** The function reads the geometry's vertex colours (`vertexColor()`): the renderer has the material's meshes carry them. */
  vertexColors: boolean;
  /**
   * Where the material was compiled for an object drawn as quads that face the view (`NodeMaterialContext.particles`):
   * the particle function that places them (particles.wgsl `pf_<name>`), three.js's sprite vertex stage with the
   * material's positionNode, scaleNode and rotationNode. Null elsewhere.
   */
  particle: CompiledParticleFunction | null;
}

/**
 * Where an object's quads are as a particle function of the engine (docs/MATERIAL_FUNCTIONS.md): a sprite node
 * material's placement, or the points of a `THREE.Points`.
 */
export interface CompiledParticleFunction {
  /** The function's name: a hash of its code. */
  name: string;
  /** The body of `fn pf_<name>(i: PIn, p: array<vec4<f32>, 8>) -> POut` (`o` is the result). */
  code: string;
  /** Module-scope WGSL the body calls. */
  helpers: string;
  /** The 32 parameter floats as the uniforms are now, for the object in `frame.object`. It can write over earlier ones. */
  params(frame: NodeMaterialFrame, out?: number[], next?: boolean): number[];
  /** Native hybrid placement inputs, addressed by the source instance or point index. */
  attributes?: HybridAttribute[];
  /** vec4s of data a particle has (`engine.particleData`): the attributes that are a value of each instance. 0: none. */
  rows: number;
  /**
   * The data of `count` particles of the object, `rows` vec4 each. `element(k)`: which element of the attributes the
   * k-th particle is (the points of an indexed geometry: its vertices through the index); the k-th without it.
   */
  data(object: import("three").Object3D, count: number, element?: (k: number) => number): Float32Array;
  /** What `data` is made of, as a number that changes when it does (the attributes' versions). */
  dataVersion(object: import("three").Object3D): string;
  /**
   * The material says where its quads are or what each shows: a placement slot is set, or its surface reads a value
   * of each instance or object. False: every object of it is one quad placed as three.js's plain sprite is.
   */
  own: boolean;
}

/** What a hit knows of the pixel: enough for the "levels" of textures, or also to estimate the derivatives of pure
 * position and attribute expressions. "rgb" confines these to RGB independent of an explicit opacity graph. */
export type SurfaceFootprint = boolean | "rgb" | "levels";

/** What a compile is told of the object the material is on. */
export interface NodeMaterialContext {
  /** Hit program for the native WebGPU secondary pass, using its texture
   * bindings and layered material outputs. Omit for the path tracer. */
  hybrid?: {
    /** A hit-property table with three direct parameter blocks after the inline
     * block. extraResources also allows indexed access to longer contiguous arrays. */
    extraParameters?: boolean;
    /** Extended texture table and WebGPU storage bindings, only for reading, for secondary surfaces. */
    extraResources?: boolean;
    surfaceFootprint?: SurfaceFootprint;
    unavailable?: ReadonlySet<import("three").Texture | import("three").BufferAttribute>;
    /** Whether the device filters textures of 32-bit floats. */
    float32Filterable?: boolean;
    attribute?: (name: string, source?: HybridAttribute["source"], instanced?: boolean) => HybridAttribute | undefined;
    /** Whether the mesh has a pose of its skin or morph targets, a matrix of each instance, or a color of each instance
     * or each object of a batch. */
    mesh?: (has: "pose" | "instances" | "instanceColor" | "batchColor") => boolean;
  };
  /**
   * The geometry's attributes that are a value of each instance (`InstancedBufferAttribute`), by name, with their
   * size: read at a hit from the instance's four custom floats (`CompiledNodeMaterial.instanced`).
   */
  instanced?: Record<string, number>;
  /**
   * The object is drawn as quads that face the view, placed by a particle function (a sprite node material on a
   * sprite, a mesh or an instanced mesh): the material's placement is compiled too (`CompiledNodeMaterial.particle`),
   * and what its surface reads of an instance or of the object is carried to the hit by that function.
   * `center`: the object has a sprite's `center`. `rect`: the quad is its geometry's extent in x and y (a mesh's;
   * a sprite's is one unit about its origin). `points`: the material is a points node material, whose quads have
   * a size in pixels (its `sizeNode` or `size`, with `sizeAttenuation` as three.js has it) and no `center`.
   * `vertices`: the object is a `THREE.Points`, a quad each vertex: every attribute of the geometry (all in
   * `instanced`) is a value of each quad, a quad is where its `position` is unless a positionNode says, and those
   * drawn are the geometry's `drawRange`.
   */
  particles?: { center: boolean; rect: boolean; points?: boolean; vertices?: boolean; translated?: boolean };
}

export type NodeMaterialCompiler = (material: import("three").Material, context?: NodeMaterialContext) => CompiledNodeMaterial;
