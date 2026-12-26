// Shared native 3D scene-graph bridge protocol for ThreeRT console backends.
// Implemented natively by:
//   - PlayStation 3 RSX (NV40 + 6x Cell SPU): globalThis.__rsx3d (`console/ps3/engine/rsx3d_js.c`)
//   - PlayStation Vita GXM (SGX543MP4+ + 3x Cortex-A9): globalThis.__gxm3d (`console/vita/runtime/src/gxm3d_js.rs`)
//   - VideoCore IV V3D (12 QPUs + 4x Cortex-A53): globalThis.__v3d3d (threert-vc4 `src/three/js.rs`)
import type * as THREE from "three";

export interface ConsoleNativeStats {
  drawCalls: number;
  triangles: number;
  points: number;
  lines: number;
  geometries: number;
  textures: number;
  vramBytes: number;
  tvWidth: number;
  tvHeight: number;
  renderMs: number;
  culledBatches?: number;
  totalBatches?: number;
}

export interface ConsoleSceneCamera {
  position: [number, number, number];
  target: [number, number, number];
  fov: number;
}

export interface ConsoleSceneInfo {
  loaded: boolean;
  numTextures: number;
  numBatches: number;
  numVerts: number;
  numIndices: number;
  vramBytes: number;
  loadMs: number;
  exposure: number;
  bloomThreshold: number;
  bloomIntensity: number;
  bloomEnabled: boolean;
  cameras: ConsoleSceneCamera[];
}

export interface ConsoleComputeStats {
  activeSpus: number;
  lastMs: number;
  lastVerts: number;
  totalDispatches: number;
}

export interface ConsoleBloomConfig {
  enabled: boolean;
  threshold: number;
  intensity: number;
}

export interface ConsoleSkyConfig {
  enabled: boolean;
  zenith: THREE.ColorRepresentation;
  horizon: THREE.ColorRepresentation;
  ground: THREE.ColorRepresentation;
  sunDirection?: THREE.Vector3;
  sunColor?: THREE.ColorRepresentation;
}

export interface ConsoleMirrorConfig {
  enabled: boolean;
  planeY: number;
  reflectivity: number;
  mesh: THREE.Mesh;
}

export interface ThreeNativeBridge {
  createGeometry(
    interleaved: Float32Array,
    vertCount: number,
    indices: Uint16Array | Uint32Array | null,
  ): number;
  createDynamicGeometry(maxVerts: number): number;
  updateGeometry(geoId: number, interleaved: Float32Array, vertCount: number): boolean;
  disposeGeometry(geoId: number): void;
  createTexture(
    rgba: Uint8Array,
    width: number,
    height: number,
    repeat: boolean,
    linear: boolean,
  ): number;
  disposeTexture(texId: number): void;
  beginFrame(r: number, g: number, b: number, a: number): void;
  setSky(enabled: boolean, params?: Float32Array): void;
  setCamera(params: Float32Array): void;
  setLights(params: Float32Array): void;
  setFog(r: number, g: number, b: number, density: number): void;
  setEnvironment(texId: number): void;
  setBloom(enabled: boolean, threshold: number, intensity: number): void;
  setMirror(
    enabled: boolean,
    planeY?: number,
    reflectivity?: number,
    geoId?: number,
    texId?: number,
    params?: Float32Array,
  ): void;
  drawMesh(
    geoId: number,
    texId: number,
    params: Float32Array,
    flags: number,
    mrTexId?: number,
    emissiveTexId?: number,
    normalTexId?: number,
  ): void;
  drawInstanced(
    geoId: number,
    texId: number,
    matrices: Float32Array,
    colors: Float32Array | null,
    count: number,
    params: Float32Array,
    flags: number,
  ): void;
  drawUnlit(geoId: number, primType: number, params: Float32Array, flags: number): void;
  endFrame(): void;
  /** Gives the next draw an app's node material: the digest of its nodes, the
   *  numbers they read, and pairs of a texture id and 1 for a normal map. */
  setNodes?(digest: string, values: Float32Array, textures: Float32Array): void;
  /** The graph behind a digest, for the build. */
  defineNodes?(digest: string, graph: string): void;
  /** The sun's shadow camera: view-projection by columns, then the size of a
   *  texel in world units. Without arguments nothing casts. */
  setShadow?(params?: Float32Array): void;
  /** Makes a geometry follow bones: four indices and four weights per vertex. */
  setSkin?(geoId: number, joints: Uint16Array, weights: Float32Array): void;
  /** Moves it: bone matrices, then the bind matrix and its inverse. */
  setBones?(geoId: number, bones: Float32Array, bind: Float32Array): void;
  getStats(): ConsoleNativeStats;
  spuMarchingCubes(
    geoId: number,
    gridN: number,
    boundsHalf: number,
    isoLevel: number,
    time: number,
    colorMode: number,
    balls: Float32Array,
  ): number;
  spuInitParticles(count: number, innerR: number, outerR: number): boolean;
  spuStepParticles(
    geoId: number,
    count: number,
    time: number,
    curlAmp: number,
    swirlSpeed: number,
  ): number;
  getSpuStats(): ConsoleComputeStats;
  loadScene(path: string): boolean;
  unloadScene(): void;
  setSceneOpts(
    drawScene: boolean,
    giEnabled: boolean,
    frustumCull: boolean,
    exposureScale: number,
    emissiveScale: number,
    render720p?: boolean,
  ): void;
  getSceneInfo(): ConsoleSceneInfo;
  nowMs(): number;
  getRightStick?(): Float32Array | null;
  getControl?(): string | null;
  /** What a host with a contract in hosts/ has here and now, by the ids of contracts/capabilities.ts. */
  readonly capabilities?: readonly string[];
  /** The app's own, which VideoCore IV's runtime calls once per frame: seconds, and x, y in 0..1 of each finger that is down. */
  frame?(seconds: number, touches: Float32Array): void;
}

// Backward-compatible type aliases for PS3 scene code.
export type Rsx3dNativeStats = ConsoleNativeStats;
export type Rsx3dSceneCamera = ConsoleSceneCamera;
export type Rsx3dSceneInfo = ConsoleSceneInfo;
export type RsxSpuStats = ConsoleComputeStats;
export type RSXBloomConfig = ConsoleBloomConfig;
export type RSXSkyConfig = ConsoleSkyConfig;
export type RSXMirrorConfig = ConsoleMirrorConfig;

declare global {
  // eslint-disable-next-line no-var
  var __rsx3d: ThreeNativeBridge | undefined;
  // eslint-disable-next-line no-var
  var __gxm3d: ThreeNativeBridge | undefined;
  // eslint-disable-next-line no-var
  var __pica3d: ThreeNativeBridge | undefined;
  // eslint-disable-next-line no-var
  var __v3d3d: ThreeNativeBridge | undefined;
}

export function getNativeBridge(): ThreeNativeBridge | null {
  return globalThis.__rsx3d ?? globalThis.__gxm3d ?? globalThis.__pica3d ?? globalThis.__v3d3d ?? null;
}
