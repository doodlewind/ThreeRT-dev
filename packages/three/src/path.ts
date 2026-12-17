// @threert/three/path: the full path tracer for vanilla three.js.
//
//   import { PathTracedRenderer } from "@threert/three/path";
//   const renderer = new PathTracedRenderer({ antialias: true });   // in place of THREE.WebGLRenderer
//
// The scene graph, its loaders, controls and animation loop stay three.js; every frame is path traced natively, on
// ray-tracing hardware. `@threert/three` exports the same. Node materials (TSL) are `@threert/three/tsl`; ray-traced
// lighting added to three.js's own WebGPURenderer is `@threert/three/hybrid`.
export { PathTracedRenderer, ThreeRTRenderer, PathTracingRenderer } from "./renderer.ts";
export {
  PMREMGenerator,
  ThreeRTSkyAtmosphere,
  ThreeRTVolume,
  attachMaterialFunction,
  type SkyAtmosphereOptions,
  type VolumeOptions,
  type MaterialFunctionSpec,
  type AttachedMaterialShader,
} from "./addons.ts";
export type {
  PathEngine,
  PathTracedRendererParameters,
  ThreeRTRendererParameters,
  NodeMaterialCompiler,
  NodeMaterialContext,
  CompiledNodeMaterial,
  NodeMaterialFrame,
  SyncStats,
  PresetName,
  QualityTier,
  QualityRequest,
  ReconstructionMethod,
  ReconstructionRequest,
  FrameGenerationRequest,
  FrameGenerationMethod,
  LatencyRequest,
  SkipReason,
  RenderingRequest,
  RenderingStatus,
  PickHit,
  LightDesc,
  CameraDesc,
  ExposureDesc,
  EnvironmentDesc,
  SkyDesc,
  FogDesc,
  MaterialDesc,
  TextureDesc,
  ObjectDesc,
  SettingsDesc,
  Vec2,
  Vec3,
} from "./types.ts";
