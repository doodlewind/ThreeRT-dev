// The engine calls this package makes: the part of `globalThis.__engine` (`@threert/three`'s `PathEngine`,
// renderer/src/api.rs) a Pixi scene needs, and the two the native Pixi host adds (pixi/src/bridge.rs), which take a
// `GPUTexture` of the page's device.

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];

export interface TextureDesc {
  size: Vec2;
  format?: "rgba8" | "rgba16f" | "rgba32f";
  /** The name of a texture whose pixels are written while the scene runs. */
  stream?: string;
  srgb: boolean;
  wrap: boolean;
  repeat: Vec2;
  offset: Vec2;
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
  thinWalled?: boolean;
  doubleSided: boolean;
  alphaTest?: number;
  transparent?: boolean;
  shader?: { id: string; params: number[]; textures: (number | null)[] };
  unlit?: boolean;
  vertexColors?: boolean;
}

export type LightDesc = { color: Vec3; castShadow: boolean; intensity: number } & (
  | { type: "directional"; angularDiameter: number }
  | { type: "point"; radius: number; range: number }
  | { type: "spot"; radius: number; range: number; angle: number; penumbra: number }
);

export interface CameraDesc {
  fov: number;
  near: number;
  far: number;
  exposure: { mode: "manual"; ev100: number };
  dof?: { focusDistance: number; fStop: number; sensorWidth: number };
}

export type SkyDesc =
  | { type: "color"; color: Vec3; intensity: number; skyLightIntensity: number }
  | { type: "hdri"; texture: number; intensity: number; rotation: number; skyLightIntensity: number }
  | { type: "gradient"; zenith: Vec3; horizon: Vec3; ground: Vec3; intensity: number; skyLightIntensity: number };

export interface EnvironmentDesc {
  sky: SkyDesc;
  background?: Vec3;
  fog?: {
    type: "exponentialHeight";
    density: number;
    heightFalloff: number;
    color: Vec3;
    startDistance?: number;
    volumetric?: { scattering: number; anisotropy: number; albedo?: Vec3; distance?: number };
  };
}

interface ObjectCommon {
  name: string;
  parent: null;
  castShadow: boolean;
  movable?: boolean;
}

export type ObjectDesc = ObjectCommon &
  (
    | { kind: "mesh"; geometry: number; material: number; dynamicGeometry?: boolean }
    | { kind: "instanced"; geometry: number; materials: number[]; count: number }
    | { kind: "light"; light: LightDesc }
    | { kind: "camera"; camera: CameraDesc }
  );

export interface SettingsDesc {
  name: string;
  preset: string;
  overrides?: Record<string, unknown>;
  width: number;
  height: number;
  time: number;
  camera: number;
}

/** What the engine says of a frame it traced. */
export interface FrameSummary {
  frame: number;
  /** The scene was built again (the first frame, or an edit that has no place of its own). */
  rebuilt: boolean;
  triangles: number;
  /** The last frame's GPU time that is known, ms. */
  gpuMs: number;
  /** The traced resolution's share of the output's, a side. */
  scale: number;
}

export interface PixiPathEngine {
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
  bitmapTexture(id: number, desc: TextureDesc, bitmapId: number): void;
  writeStream(name: string, width: number, height: number, data: Uint8Array | null, bitmapId?: number): boolean;
  shader(name: string, code: string, helpers: string): void;
  material(id: number, desc: MaterialDesc): void;
  object(id: number, desc: ObjectDesc): void;
  matrix(id: number, elements: Float32Array): void;
  instances(id: number, count: number, matrices: Float32Array | null, colors: Float32Array | null, customData: Float32Array | null): void;
  visible(id: number, visible: boolean): void;
  light(id: number, desc: LightDesc): void;
  camera(id: number, desc: CameraDesc): void;
  remove(id: number): void;
  environment(desc: EnvironmentDesc): void;
  settings(desc: SettingsDesc): void;
  /** Traces the next frame into a texture of the page's device. The frame's summary, as JSON. */
  renderFrameTo(dt: number, texture: GPUTexture): string;
  /** The next picture of a stream texture, from a texture of the page's device. False while the scene has no such stream. */
  writeStreamTexture(name: string, texture: GPUTexture): boolean;
}

/** The host's engine: null in a browser, or in a ThreeRT host whose device Pixi does not share. */
export function hostEngine(): PixiPathEngine | null {
  const engine = (globalThis as { __engine?: Partial<PixiPathEngine> }).__engine;
  return engine?.renderFrameTo && engine.writeStreamTexture ? (engine as PixiPathEngine) : null;
}

const told = new Set<string>();

/** Says once what a scene has that the path tracer draws otherwise. */
export function note(message: string): void {
  if (told.has(message)) return;
  told.add(message);
  console.warn(`[@threert/pixi] ${message}`);
}
