// `PathTracedRenderer` (`@threert/three/path`): drop-in native hardware path-tracing renderer layer
// for vanilla Three.js (`import * as THREE from "three"`).
//
// Keeps the full Three.js scene graph, loaders (`GLTFLoader`, `HDRLoader`, `EXRLoader`, `TextureLoader`),
// `AnimationMixer`, `SkinnedMesh`, `InstancedMesh`, `OrbitControls`, and math ecosystem unchanged,
// while replacing `WebGLRenderer` / `WebGPURenderer` with ThreeRT's Rust + wgpu path-tracing engine.

import * as THREE from "three";
import {
  MATERIAL_SHADER_KEY,
  ThreeRTSkyAtmosphere,
  ThreeRTVolume,
  type AttachedMaterialShader,
} from "./addons.ts";
import {
  deformationSignature,
  extractMeshGeometry,
} from "./geometry.ts";
import { LINES, THIN_LINES, fatLineSegments, fatLineStyle, fatLineTubes, fatLineVersion, isFatLine, isThinLine, lineShape, thinLineSegments, thinLineStyle, tubeScale, type BuiltinMaterialShader, type LineStyle } from "./lines.ts";
import { POINTS, POINT_COLORS, pointsDrawn } from "./points.ts";
import { SpriteBatches } from "./sprites.ts";
import { TextureSync, unwrapEquirectTexture } from "./textures.ts";
import type {
  CameraDesc,
  CompiledNodeMaterial,
  CompiledParticleFunction,
  EnvironmentDesc,
  ExposureDesc,
  LightDesc,
  MaterialDesc,
  NodeMaterialCompiler,
  NodeMaterialContext,
  NodeMaterialFrame,
  ObjectDesc,
  PathEngine,
  PickHit,
  PresetName,
  RenderingRequest,
  RenderingStatus,
  SettingsDesc,
  SkyDesc,
  SyncStats,
  PathTracedRendererParameters,
  Vec2,
  Vec3,
} from "./types.ts";

interface BoundGeometry {
  id: number;
  posVersion: number;
  normVersion: number;
  uvVersion: number;
  colVersion: number;
  idxVersion: number;
  drawStart: number;
  drawCount: number;
  deformSig: string;
  triangleCount: number;
}

interface BoundMaterial {
  id: number;
  version: number;
  hot: Float64Array;
  mapKeys: string;
  shaderKey: string;
  vertexColors: boolean;
}

interface BoundNode {
  id: number;
  name: string;
  parent: number | null;
  kindKey: string;
  matrix: Float32Array;
  hasMatrixSent: boolean;
  visible: boolean;
  power: number;
  customKey: string;
  lightKey: string;
  cameraKey: string;
  instCount: number;
  instMatVersion: number;
  instColVersion: number;
  instCustomVersion: number;
  /** The versions of the per-instance attributes a node material reads, as they were last sent as custom data. */
  instAttrVersion?: string;
  /**
   * Where the object is quads that a particle function places (`quadSystem`, `pointSystem`): how many, the
   * function's parameters as they were last sent, and what its particles' data was made of.
   */
  quads?: { count: number; params: string; data: string };
  ownGeo: BoundGeometry | null;
  epoch: number;
}

/** A sprite as a node material is compiled for it: it has a `center`, and its quad is a unit about its origin. */
const ON_SPRITE: NodeMaterialContext = { particles: { center: true, rect: false } };
/** A sprite of a points node material: a quad of a size in pixels (three.js does not read a point's `center`). */
const ON_POINT_SPRITE: NodeMaterialContext = { particles: { center: false, rect: false, points: true } };
/** The slots of a line's node material (a `Line2NodeMaterial`, a `LineBasicNodeMaterial`, a `LineDashedNodeMaterial`) whose nodes it would be drawn by. */
const LINE_NODE_SLOTS = ["colorNode", "opacityNode", "offsetNode", "dashScaleNode", "dashSizeNode", "gapSizeNode", "positionNode", "fragmentNode", "outputNode"] as const;

/**
 * What an object that is drawn as quads of its own particle system is made with (`PathTracedRenderer.quadSystem`,
 * `pointSystem`). `element`, `version`: which element of the geometry's attributes a particle is, where it is not
 * the one of its number (the points of an indexed geometry), and what changes when that does.
 */
interface QuadSystem {
  fn: CompiledParticleFunction;
  count: number;
  params: number[];
  material: number;
  element?: (k: number) => number;
  version?: string;
}

/**
 * How many instances three.js draws of an object: its geometry's where that is an instanced one (without a count of
 * its own, as many as its shortest attribute of each instance has), else the object's `count` (a sprite's, a mesh's,
 * an instanced mesh's), else one. None is none drawn.
 */
function drawnInstances(obj: THREE.Object3D): number {
  const g = (obj as THREE.Mesh).geometry as THREE.InstancedBufferGeometry | undefined;
  let n: number = 1;
  if (g?.isInstancedBufferGeometry === true) {
    n = g.instanceCount;
    if (!Number.isFinite(n)) {
      n = Infinity;
      for (const a of Object.values(g.attributes)) {
        const per = a as THREE.InstancedBufferAttribute;
        if (per.isInstancedBufferAttribute === true) n = Math.min(n, per.count * per.meshPerAttribute);
      }
      if (!Number.isFinite(n)) n = 1;
    }
  } else {
    const count = (obj as unknown as { count?: number }).count;
    if (count !== undefined) n = count;
  }
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 1;
}

const HOT_MATERIAL_FLOATS = 16;

function colorToVec3(c: THREE.Color): Vec3 {
  return [c.r, c.g, c.b];
}

function createFallbackCanvas(width: number, height: number): HTMLCanvasElement | OffscreenCanvas {
  const g = globalThis as Record<string, unknown>;
  if (g.__threertGpuCanvas) {
    return g.__threertGpuCanvas as HTMLCanvasElement;
  }
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    // As three.js's renderers make theirs: a block, so that a page the canvas fills has no line's descent under it.
    c.style.display = "block";
    return c;
  }
  // Minimal EventTarget-compatible mock canvas for headless Node tests (`OrbitControls` attaches listeners here).
  const docTarget = typeof document !== "undefined" ? document : new EventTarget();
  const target = new EventTarget() as unknown as HTMLCanvasElement;
  Object.assign(target, {
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    ownerDocument: docTarget,
    getRootNode: () => docTarget,
    style: { width: `${width}px`, height: `${height}px`, touchAction: "none" },
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
    focus: () => {},
  });
  return target;
}

function resolveDefaultEngine(): PathEngine {
  const g = globalThis as { __engine?: PathEngine };
  if (!g.__engine) {
    throw new Error(
      "PathTracedRenderer: globalThis.__engine is not installed. Run inside ThreeRT's path runtime (`threert-path`), load `renderer/web` wasm, or pass `{ engine }` explicitly.",
    );
  }
  return g.__engine;
}

/** The engine's names (a preset's `post.tonemapper.type`) for three.js's tone mappings. */
const TONE_OPERATORS: Record<number, string> = {
  [THREE.NoToneMapping]: "linear",
  [THREE.LinearToneMapping]: "linear",
  [THREE.ReinhardToneMapping]: "reinhard",
  [THREE.CineonToneMapping]: "cineon",
  [THREE.ACESFilmicToneMapping]: "aces-filmic",
  [THREE.AgXToneMapping]: "agx",
  [THREE.NeutralToneMapping]: "neutral",
};

/** `over` merged over `base`, member by member, as the engine merges a scene's overrides over its preset. */
function mergeOverrides(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  for (const [k, v] of Object.entries(over)) out[k] = record(v) && record(out[k]) ? mergeOverrides(out[k], v) : v;
  return out;
}

export class PathTracedRenderer {
  readonly isPathTracedRenderer = true as const;
  /** Set by ThreeRT's other renderers too (Android's raster one): a renderer of ThreeRT's, of either kind. */
  readonly isThreeRTRenderer = true as const;
  readonly domElement: HTMLCanvasElement | OffscreenCanvas;

  autoClear = true;
  autoClearColor = true;
  autoClearDepth = true;
  autoClearStencil = true;
  sortObjects = true;

  /**
   * three.js's tone mapping, read every frame, to three.js's own definitions: none by default, as in its own
   * renderers. As there, `toneMappingExposure` counts with a tone mapping only. (`look: "preset"`: not read.)
   */
  toneMapping: THREE.ToneMapping = THREE.NoToneMapping;
  toneMappingExposure = 1.0;
  outputColorSpace: THREE.ColorSpace = THREE.SRGBColorSpace;
  exposureMode: "manual" | "auto";
  preset: PresetName;
  presetOverrides: Record<string, unknown> | undefined;
  /** Where the picture's look comes from (`PathTracedRendererParameters.look`). */
  look: "three" | "preset";

  /** Accepted for `THREE.WebGLRenderer` / `THREE.WebGPURenderer` compatibility; path tracing always traces shadows. */
  readonly shadowMap = {
    enabled: true,
    autoUpdate: true,
    needsUpdate: false,
    type: THREE.PCFSoftShadowMap as THREE.ShadowMapType,
  };

  readonly capabilities = {
    isWebGL2: false,
    isPathTracer: true,
    getMaxAnisotropy: () => 16,
    maxTextures: 2048,
    maxTextureSize: 16384,
  };

  readonly info = {
    render: { frame: 0, calls: 0, triangles: 0, points: 0, lines: 0 },
    memory: { geometries: 0, textures: 0 },
    autoReset: true,
  };

  /** Last scene-graph synchronization delta counts. */
  lastSyncStats: SyncStats = { created: 0, updated: 0, removed: 0 };

  private readonly engine: PathEngine;
  private readonly textures: TextureSync;
  private readonly alpha: boolean;
  private readonly clearColor = new THREE.Color(0x000000);
  private clearAlpha = 1.0;

  private width = 1280;
  private height = 720;
  private pixelRatio = 1;
  private animationLoop: ((time: number, frame?: unknown) => void) | null = null;
  private rafId: number | null = null;
  private lastRenderTimeMs: number | null = null;
  private disposed = false;

  private nextId = 1;
  private epoch = 0;
  private boundScene: THREE.Scene | null = null;
  private readonly nodes = new Map<THREE.Object3D, BoundNode>();
  /** The scene's sprites, as the engine's particle systems. */
  private readonly sprites: SpriteBatches;
  private readonly byName = new Map<string, THREE.Object3D>();
  private readonly nameFloor = new Map<string, number>();
  private readonly sharedGeos = new Map<string, BoundGeometry>();
  private readonly materials = new Map<string, BoundMaterial>();
  private readonly shaderCode = new Map<string, string>();
  /**
   * What compiles a three.js node material (TSL) into a material function (`compileNodeMaterial` of
   * `@threert/three/tsl`), or null: a node material is then drawn as the standard material it extends.
   */
  nodeMaterials: NodeMaterialCompiler | null;
  /** A node material's function by the material's uuid, compiled once a `material.version`; null where none came of it. */
  private readonly nodeShaders = new Map<string, { version: number; compiled: CompiledNodeMaterial | null; report: CompiledNodeMaterial | null }>();
  private readonly unmovedWarned = new Set<string>();
  private readonly lineNodesWarned = new Set<string>();
  private readonly nodeFrame: NodeMaterialFrame = { camera: null, scene: null, renderer: this, material: null, object: null, time: 0 };
  private readonly volumeCode = new Map<string, string>();
  private defaultMaterialId: number | null = null;
  private unlitWhiteMaterialId: number | null = null;
  private readonly explicitExposureMode: boolean;
  private warnedToneMapping = false;
  private hasActiveAtmosphere = false;
  private envKey = "";
  private settingsKey = "";

  // Scratch math objects (zero per-frame heap churn in matrix computations)
  private readonly tmpLocalMat = new THREE.Matrix4();
  private readonly tmpParentInv = new THREE.Matrix4();
  private readonly tmpLookMat = new THREE.Matrix4();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpTargetPos = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();
  private readonly trsBuf = new Float32Array(10);
  private readonly matHotScratch = new Float64Array(HOT_MATERIAL_FLOATS);

  constructor(parameters: PathTracedRendererParameters = {}) {
    this.engine = parameters.engine ?? resolveDefaultEngine();
    this.alpha = parameters.alpha ?? false;
    this.clearAlpha = this.alpha ? 0.0 : 1.0;
    this.preset = parameters.preset ?? "cinematic";
    this.presetOverrides = parameters.presetOverrides;
    this.look = parameters.look ?? "three";
    this.explicitExposureMode = parameters.exposureMode !== undefined;
    this.exposureMode = parameters.exposureMode ?? "manual";
    this.nodeMaterials = parameters.nodeMaterials ?? null;

    const g = globalThis as { innerWidth?: number; innerHeight?: number; devicePixelRatio?: number };
    if (typeof g.innerWidth === "number" && g.innerWidth > 0) this.width = g.innerWidth;
    if (typeof g.innerHeight === "number" && g.innerHeight > 0) this.height = g.innerHeight;
    if (typeof g.devicePixelRatio === "number" && g.devicePixelRatio > 0) this.pixelRatio = g.devicePixelRatio;

    this.domElement = parameters.canvas ?? createFallbackCanvas(this.width, this.height);
    this.textures = new TextureSync(this.engine, () => this.allocId());
    this.sprites = new SpriteBatches(this.engine, () => this.allocId());

    if (parameters.rendering) {
      this.setRendering(parameters.rendering);
    }
  }

  private allocId(): number {
    return this.nextId++;
  }

  /** Async initialization hook matching `THREE.WebGPURenderer.init()`. */
  async init(): Promise<this> {
    return this;
  }

  getPixelRatio(): number {
    return this.pixelRatio;
  }

  setPixelRatio(value: number): void {
    if (!Number.isFinite(value) || value <= 0) return;
    this.pixelRatio = value;
    this.updateCanvasDimensions(false);
  }

  getSize(target: THREE.Vector2): THREE.Vector2 {
    return target.set(this.width, this.height);
  }

  setSize(width: number, height: number, updateStyle = true): void {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    this.updateCanvasDimensions(updateStyle);
  }

  getDrawingBufferSize(target: THREE.Vector2): THREE.Vector2 {
    return target.set(
      Math.max(1, Math.round(this.width * this.pixelRatio)),
      Math.max(1, Math.round(this.height * this.pixelRatio)),
    );
  }

  setDrawingBufferSize(width: number, height: number, pixelRatio: number): void {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    this.pixelRatio = pixelRatio > 0 ? pixelRatio : 1;
    this.updateCanvasDimensions(false);
  }

  private updateCanvasDimensions(updateStyle: boolean): void {
    const dw = Math.max(1, Math.round(this.width * this.pixelRatio));
    const dh = Math.max(1, Math.round(this.height * this.pixelRatio));
    const el = this.domElement as HTMLCanvasElement;
    if (typeof el.width === "number") el.width = dw;
    if (typeof el.height === "number") el.height = dh;
    if (updateStyle && el.style) {
      el.style.width = `${this.width}px`;
      el.style.height = `${this.height}px`;
    }
  }

  getClearColor(target: THREE.Color): THREE.Color {
    return target.copy(this.clearColor);
  }

  setClearColor(color: THREE.ColorRepresentation, alpha = 1.0): void {
    this.clearColor.set(color);
    this.clearAlpha = Math.max(0, Math.min(1, alpha));
  }

  getClearAlpha(): number {
    return this.clearAlpha;
  }

  setClearAlpha(alpha: number): void {
    this.clearAlpha = Math.max(0, Math.min(1, alpha));
  }

  clear(_color?: boolean, _depth?: boolean, _stencil?: boolean): void {}

  compile(scene: THREE.Object3D, camera: THREE.Camera): Set<THREE.Material> {
    if (scene instanceof THREE.Scene) {
      this.syncScene(scene, camera);
    }
    return new Set();
  }

  async compileAsync(scene: THREE.Object3D, camera: THREE.Camera): Promise<THREE.Object3D> {
    this.compile(scene, camera);
    return scene;
  }

  setAnimationLoop(callback: ((time: number) => void) | null): void {
    this.animationLoop = callback;
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (!callback || typeof requestAnimationFrame !== "function") return;
    const tick = (now: number) => {
      if (this.disposed || this.animationLoop !== callback) return;
      this.rafId = requestAnimationFrame(tick);
      callback(now);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  /** Requests live quality, reconstruction (OIDN / MetalFX / DLSS / FSR), or frame generation settings. */
  setRendering(request: RenderingRequest): void {
    this.engine.setRendering?.(JSON.stringify(request));
  }

  /** Queries current active live rendering status from the engine. */
  getRenderingStatus(): RenderingStatus | null {
    const raw = this.engine.renderingStatus?.();
    if (!raw) return null;
    try {
      return JSON.parse(raw) as RenderingStatus;
    } catch {
      return null;
    }
  }

  /** Performs a hardware BVH ray pick at normalized viewport coordinates `(u, v)` in `[0, 1]` (top-left origin). */
  pick(u: number, v: number): PickHit | null {
    const raw = this.engine.pick?.(u, v);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as PickHit;
      if (parsed.target) {
        parsed.object = this.byName.get(parsed.target);
      }
      return parsed;
    } catch {
      return null;
    }
  }

  /** Looks up the Three.js `Object3D` corresponding to an engine object name. */
  objectNamed(name: string): THREE.Object3D | undefined {
    return this.byName.get(name);
  }

  /** Synchronizes `scene` and `camera` to the path-tracing engine without triggering a frame present. */
  syncScene(scene: THREE.Scene, camera: THREE.Camera): SyncStats {
    this.nodeFrame.camera = camera;
    this.nodeFrame.scene = scene;
    this.nodeFrame.time = (typeof performance !== "undefined" ? performance.now() : Date.now()) * 0.001;
    if (this.boundScene && this.boundScene !== scene) {
      this.resetBoundScene();
    }
    this.boundScene = scene;

    if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
    if (camera.parent === null && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();

    const stats: SyncStats = { created: 0, updated: 0, removed: 0 };
    const epoch = ++this.epoch;

    let triangleTotal = 0;
    let drawCalls = 0;
    const sprites: THREE.Sprite[] = [];
    let atmosphereNode: ThreeRTSkyAtmosphere | null = null;
    scene.traverseVisible((o) => {
      if (!atmosphereNode && o instanceof ThreeRTSkyAtmosphere) atmosphereNode = o;
    });
    this.hasActiveAtmosphere = atmosphereNode !== null;

    const visit = (obj: THREE.Object3D, parentId: number | null, inheritedVisible: boolean) => {
      const effectiveVisible = inheritedVisible && obj.visible;
      const bound = this.bindNode(obj, parentId, effectiveVisible, stats);
      bound.epoch = epoch;
      if (bound.quads) {
        if (effectiveVisible && bound.quads.count > 0) {
          triangleTotal += 2 * bound.quads.count;
          drawCalls++;
        }
      } else if (effectiveVisible && bound.ownGeo) {
        triangleTotal += bound.ownGeo.triangleCount;
        drawCalls++;
      } else if (effectiveVisible && (obj as THREE.InstancedMesh).isInstancedMesh) {
        const im = obj as THREE.InstancedMesh;
        const geo = this.sharedGeos.get(`${im.geometry.uuid}:0:0`);
        if (geo) triangleTotal += geo.triangleCount * Math.max(0, im.count);
        drawCalls++;
      } else if (effectiveVisible && (obj as THREE.Mesh).isMesh) {
        const m = obj as THREE.Mesh;
        for (const [k, g] of this.sharedGeos) {
          if (k.startsWith(m.geometry.uuid)) {
            triangleTotal += g.triangleCount;
            break;
          }
        }
        drawCalls++;
      } else if (effectiveVisible && (obj as THREE.Sprite).isSprite && drawnInstances(obj) > 0) {
        sprites.push(obj as THREE.Sprite);
        triangleTotal += 2;
        drawCalls++;
      }
      for (let i = 0; i < obj.children.length; i++) {
        visit(obj.children[i]!, bound.id, effectiveVisible);
      }
    };

    for (let i = 0; i < scene.children.length; i++) {
      visit(scene.children[i]!, null, scene.visible);
    }

    let camBound = this.nodes.get(camera);
    if (!camBound || camBound.epoch !== epoch) {
      camBound = this.bindNode(camera, null, true, stats);
      camBound.epoch = epoch;
    }

    // The frame's sprites: each of them a row of its material's particle system (sprites.ts).
    for (const sprite of sprites) {
      const material = sprite.material ? this.syncMaterial(sprite.material, false, stats, false, this.spriteContext(sprite.material)) : this.getUnlitWhiteMaterial();
      this.sprites.add(sprite, material, epoch);
    }
    this.sprites.commit(epoch, stats);

    // Remove any previously bound nodes no longer present in `scene`
    for (const [obj, b] of this.nodes) {
      if (b.epoch === epoch) continue;
      this.engine.remove(b.id);
      this.nodes.delete(obj);
      this.byName.delete(b.name);
      stats.removed++;
    }

    // Environment & Sky
    const env = this.buildEnvironmentDesc(scene, atmosphereNode, stats);
    const envKey = JSON.stringify(env);
    if (envKey !== this.envKey) {
      this.envKey = envKey;
      this.engine.environment(env);
      stats.updated++;
    }

    // Render Settings
    const dw = Math.max(1, Math.round(this.width * this.pixelRatio));
    const dh = Math.max(1, Math.round(this.height * this.pixelRatio));
    const overrides = this.settingsOverrides();
    const settings: SettingsDesc = {
      name: scene.name || "three_scene",
      preset: this.preset,
      ...(overrides ? { overrides } : {}),
      width: dw,
      height: dh,
      time: (typeof performance !== "undefined" ? performance.now() : Date.now()) * 0.001,
      camera: camBound.id,
    };
    const settingsKey = `${settings.name}:${settings.preset}:${dw}x${dh}:${settings.camera}:${JSON.stringify(overrides ?? null)}`;
    if (settingsKey !== this.settingsKey) {
      this.settingsKey = settingsKey;
      this.engine.settings(settings);
      stats.updated++;
    }

    this.info.render.calls = drawCalls;
    this.info.render.triangles = triangleTotal;
    this.info.memory.geometries = this.sharedGeos.size;
    this.info.memory.textures = this.textures.count;
    this.lastSyncStats = stats;
    return stats;
  }

  /**
   * The preset's overrides as the engine gets them. With `look: "three"` the post chain is what three.js's own
   * renderers have: the tone mapping `toneMapping` names and no lens effects (the preset's bloom and vignette), with
   * the application's `presetOverrides` over that.
   */
  private settingsOverrides(): Record<string, unknown> | undefined {
    if (this.look !== "three") return this.presetOverrides;
    const post = { tonemapper: { type: this.toneOperator() }, bloom: { intensity: 0 }, vignette: 0 };
    return mergeOverrides({ post }, this.presetOverrides ?? {});
  }

  /** The engine's operator for `toneMapping` (a preset's `post.tonemapper.type`). */
  private toneOperator(): string {
    const operator = TONE_OPERATORS[this.toneMapping];
    if (operator !== undefined) return operator;
    if (!this.warnedToneMapping) {
      this.warnedToneMapping = true;
      const custom = this.toneMapping === THREE.CustomToneMapping;
      console.warn(`PathTracedRenderer: ${custom ? "CustomToneMapping is a GLSL function of the application's, which is not translated" : `toneMapping ${this.toneMapping} is not one this renderer knows`}; drawn as NoToneMapping`);
    }
    return "linear";
  }

  /** What `toneMappingExposure` scales the picture by: as in three.js, nothing without a tone mapping. */
  private exposureScale(): number {
    const none = this.toneMapping === THREE.NoToneMapping || TONE_OPERATORS[this.toneMapping] === undefined;
    return this.look === "three" && none ? 1 : this.toneMappingExposure;
  }

  /** Renders one path-traced frame of `scene` from `camera`. */
  render(scene: THREE.Scene, camera: THREE.Camera): void {
    if (this.disposed) return;
    this.syncScene(scene, camera);

    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const dt =
      this.lastRenderTimeMs === null ? 1 / 60 : Math.max(0, Math.min(0.1, (now - this.lastRenderTimeMs) * 0.001));
    this.lastRenderTimeMs = now;

    const dw = Math.max(1, Math.round(this.width * this.pixelRatio));
    const dh = Math.max(1, Math.round(this.height * this.pixelRatio));
    this.engine.renderFrame?.(dw, dh, dt);
    this.info.render.frame++;
  }

  dispose(): void {
    this.disposed = true;
    this.setAnimationLoop(null);
    this.resetBoundScene();
  }

  private resetBoundScene(): void {
    for (const [, b] of this.nodes) {
      this.engine.remove(b.id);
    }
    this.nodes.clear();
    this.sprites.clear();
    this.byName.clear();
    this.nameFloor.clear();
    this.sharedGeos.clear();
    this.materials.clear();
    this.nodeShaders.clear();
    this.textures.clear();
    this.defaultMaterialId = null;
    this.unlitWhiteMaterialId = null;
    this.envKey = "";
    this.settingsKey = "";
    this.boundScene = null;
  }

  private uniqueName(o: THREE.Object3D): string {
    const explicit = typeof o.userData?.id === "string" ? o.userData.id : "";
    if (explicit && !this.byName.has(explicit)) return explicit;
    if (o.name && !this.byName.has(o.name)) return o.name;
    const base = (o.name || o.type || "object").toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    let n = (this.nameFloor.get(base) ?? 1) - 1;
    let candidate = "";
    do {
      candidate = `${base}_${++n}`;
    } while (this.byName.has(candidate));
    this.nameFloor.set(base, n + 1);
    return candidate;
  }

  private bindNode(
    obj: THREE.Object3D,
    parentId: number | null,
    effectiveVisible: boolean,
    stats: SyncStats,
  ): BoundNode {
    let b = this.nodes.get(obj);
    const { desc, kindKey, ownGeo, lightKey, cameraKey, quads } = this.classifyObject(obj, parentId, b, stats);

    if (!b || b.kindKey !== kindKey || b.parent !== parentId) {
      const isNew = !b;
      if (!b) {
        const name = this.uniqueName(obj);
        b = {
          id: this.allocId(),
          name,
          parent: parentId,
          kindKey,
          matrix: new Float32Array(16),
          hasMatrixSent: false,
          visible: true,
          power: 1,
          customKey: "0,0,0,0",
          lightKey: "",
          cameraKey: "",
          instCount: -1,
          instMatVersion: -1,
          instColVersion: -1,
          instCustomVersion: -1,
          ownGeo: null,
          epoch: 0,
        };
        this.nodes.set(obj, b);
        this.byName.set(name, obj);
      }
      b.parent = parentId;
      b.kindKey = kindKey;
      b.ownGeo = ownGeo;
      desc.name = b.name;
      desc.parent = parentId;
      this.engine.object(b.id, desc);
      // (An object made again keeps being shown or hidden, its power and its customData, in the engine: what was
      // sent of them still holds.)
      b.hasMatrixSent = false;
      b.lightKey = desc.kind === "light" ? lightKey : "";
      b.cameraKey = desc.kind === "camera" ? cameraKey : "";
      b.instCount = -1;
      b.instMatVersion = -1;
      b.instColVersion = -1;
      b.instCustomVersion = -1;
      // (Its particles' data is for the count it was made with: sent again.)
      b.quads = quads ? { count: quads.count, params: quads.params.join(","), data: "" } : undefined;
      if (isNew) stats.created++;
      else stats.updated++;
    } else {
      b.ownGeo = ownGeo;
      if (quads && b.quads && desc.kind === "particles") {
        // The function's parameters as its uniforms are this frame: the object set again with them alone, which
        // the engine takes in place.
        const params = quads.params.join(",");
        if (params !== b.quads.params) {
          b.quads.params = params;
          desc.name = b.name;
          desc.parent = parentId;
          this.engine.object(b.id, desc);
          stats.updated++;
        }
      }
      if (desc.kind === "light" && lightKey !== b.lightKey) {
        b.lightKey = lightKey;
        this.engine.light(b.id, desc.light);
        stats.updated++;
      } else if (desc.kind === "camera" && cameraKey !== b.cameraKey) {
        b.cameraKey = cameraKey;
        this.engine.camera(b.id, desc.camera);
        stats.updated++;
      }
    }

    // Transform synchronization
    this.syncNodeTransform(obj, b, stats);

    // Visibility
    if (effectiveVisible !== b.visible) {
      b.visible = effectiveVisible;
      this.engine.visible(b.id, effectiveVisible);
      stats.updated++;
    }

    // Optional `userData.power` & `userData.customData`
    const power = typeof obj.userData?.power === "number" && Number.isFinite(obj.userData.power) && obj.userData.power >= 0
      ? obj.userData.power
      : 1;
    if (power !== b.power) {
      b.power = power;
      this.engine.power(b.id, power);
      stats.updated++;
    }

    const udCustom = obj.userData?.customData;
    if (Array.isArray(udCustom) && udCustom.length >= 4) {
      const v: [number, number, number, number] = [
        Number(udCustom[0]) || 0,
        Number(udCustom[1]) || 0,
        Number(udCustom[2]) || 0,
        Number(udCustom[3]) || 0,
      ];
      const ck = v.join(",");
      if (ck !== b.customKey) {
        b.customKey = ck;
        this.engine.customData(b.id, v);
        stats.updated++;
      }
    }

    // The attributes that are a value of each instance (of each point), as its particles' rows of data.
    if (quads && b.quads && quads.fn.rows > 0 && quads.count > 0) {
      const data = `${quads.fn.name}:${quads.count}:${quads.fn.dataVersion(obj)}:${quads.version ?? ""}`;
      if (data !== b.quads.data) {
        b.quads.data = data;
        this.engine.particleData(b.id, quads.fn.rows, quads.fn.data(obj, quads.count, quads.element));
        stats.updated++;
      }
    }

    // `InstancedMesh` matrices & colors (quads that face the view are not placed by them: three.js's sprite vertex
    // stage does not read an instance's matrix)
    if ((obj as THREE.InstancedMesh).isInstancedMesh && !b.quads) {
      this.syncInstancedMesh(obj as THREE.InstancedMesh, b, stats);
    }

    return b;
  }

  private syncNodeTransform(obj: THREE.Object3D, b: BoundNode, stats: SyncStats): void {
    const isTargetedLight =
      ((obj as THREE.DirectionalLight).isDirectionalLight || (obj as THREE.SpotLight).isSpotLight) &&
      Boolean((obj as THREE.DirectionalLight | THREE.SpotLight).target);

    if (isTargetedLight) {
      const light = obj as THREE.DirectionalLight | THREE.SpotLight;
      const target = light.target;
      if (target.parent) target.updateWorldMatrix(true, false);
      else if (target.matrixAutoUpdate) target.updateMatrix();
      this.tmpPos.setFromMatrixPosition(light.matrixWorld);
      if (target.parent) this.tmpTargetPos.setFromMatrixPosition(target.matrixWorld);
      else this.tmpTargetPos.copy(target.position);

      this.tmpDir.subVectors(this.tmpTargetPos, this.tmpPos);
      if (this.tmpDir.lengthSq() < 1e-12) {
        this.tmpDir.set(0, -1, 0);
      } else {
        this.tmpDir.normalize();
      }
      this.tmpUp.copy(Math.abs(this.tmpDir.y) > 0.999 ? new THREE.Vector3(0, 0, 1) : light.up);
      this.tmpLookMat.lookAt(this.tmpPos, this.tmpTargetPos, this.tmpUp);
      this.tmpQuat.setFromRotationMatrix(this.tmpLookMat);

      this.tmpLocalMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale.set(1, 1, 1));
      if (b.parent !== null && obj.parent) {
        this.tmpParentInv.copy(obj.parent.matrixWorld).invert();
        this.tmpLocalMat.premultiply(this.tmpParentInv);
      }
    } else if (b.parent === null) {
      // Top-level object (under scene root, or detached active camera): its engine local matrix IS its world matrix.
      this.tmpLocalMat.copy(obj.matrixWorld);
    } else if (obj.matrixAutoUpdate && obj.matrixWorldAutoUpdate) {
      this.tmpLocalMat.copy(obj.matrix);
    } else if (obj.parent) {
      this.tmpParentInv.copy(obj.parent.matrixWorld).invert();
      this.tmpLocalMat.multiplyMatrices(this.tmpParentInv, obj.matrixWorld);
    } else {
      this.tmpLocalMat.copy(obj.matrixWorld);
    }

    const el = this.tmpLocalMat.elements;
    let changed = !b.hasMatrixSent;
    if (!changed) {
      for (let i = 0; i < 16; i++) {
        if (b.matrix[i] !== Math.fround(el[i]!)) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;

    for (let i = 0; i < 16; i++) b.matrix[i] = el[i]!;
    b.hasMatrixSent = true;

    if (this.engine.matrix) {
      // Use direct 4x4 affine matrix when decomposed TRS would lose shear, or use TRS when orthogonal for fastest path.
      this.tmpLocalMat.decompose(this.tmpPos, this.tmpQuat, this.tmpScale);
      this.tmpLookMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      let isPureTrs = true;
      for (let i = 0; i < 16; i++) {
        if (Math.abs(this.tmpLookMat.elements[i]! - el[i]!) > 1e-5 * Math.max(1, Math.abs(el[i]!))) {
          isPureTrs = false;
          break;
        }
      }
      if (isPureTrs) {
        this.trsBuf[0] = this.tmpPos.x;
        this.trsBuf[1] = this.tmpPos.y;
        this.trsBuf[2] = this.tmpPos.z;
        this.trsBuf[3] = this.tmpQuat.x;
        this.trsBuf[4] = this.tmpQuat.y;
        this.trsBuf[5] = this.tmpQuat.z;
        this.trsBuf[6] = this.tmpQuat.w;
        this.trsBuf[7] = this.tmpScale.x;
        this.trsBuf[8] = this.tmpScale.y;
        this.trsBuf[9] = this.tmpScale.z;
        this.engine.transform(b.id, this.trsBuf);
      } else {
        this.engine.matrix(b.id, b.matrix);
      }
    } else {
      this.tmpLocalMat.decompose(this.tmpPos, this.tmpQuat, this.tmpScale);
      this.trsBuf[0] = this.tmpPos.x;
      this.trsBuf[1] = this.tmpPos.y;
      this.trsBuf[2] = this.tmpPos.z;
      this.trsBuf[3] = this.tmpQuat.x;
      this.trsBuf[4] = this.tmpQuat.y;
      this.trsBuf[5] = this.tmpQuat.z;
      this.trsBuf[6] = this.tmpQuat.w;
      this.trsBuf[7] = this.tmpScale.x;
      this.trsBuf[8] = this.tmpScale.y;
      this.trsBuf[9] = this.tmpScale.z;
      this.engine.transform(b.id, this.trsBuf);
    }
    stats.updated++;
  }

  /**
   * An instanced mesh's attributes that are a value of each instance (`InstancedBufferAttribute`), by name, with
   * their size: what a node material on it may read at a hit. None where the mesh has custom data of its own
   * (`userData.instanceCustomData`): the instances' four custom floats are that then.
   */
  private instancedAttributes(im: THREE.InstancedMesh): Record<string, number> | undefined {
    if (this.nodeMaterials === null || im.userData?.instanceCustomData) return undefined;
    const out: Record<string, number> = {};
    for (const [name, a] of Object.entries(im.geometry.attributes)) {
      if ((a as THREE.InstancedBufferAttribute).isInstancedBufferAttribute === true) out[name] = a.itemSize;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  private syncInstancedMesh(im: THREE.InstancedMesh, b: BoundNode, stats: SyncStats): void {
    const capacity = im.instanceMatrix.count;
    const count = Math.max(0, Math.min(capacity, im.count | 0));
    const matChanged = im.instanceMatrix.version !== b.instMatVersion;
    const colChanged = im.instanceColor ? im.instanceColor.version !== b.instColVersion : false;
    const udCustom = im.userData?.instanceCustomData as { version?: number; array?: Float32Array } | undefined;
    const customChanged = udCustom?.array ? (udCustom.version ?? 0) !== b.instCustomVersion : false;
    // The per-instance attributes its node material reads (`CompiledNodeMaterial.instanced`): the instances' custom data.
    const on = this.instancedAttributes(im);
    const first = Array.isArray(im.material) ? im.material[0] : im.material;
    const layout = on && first ? (this.nodeShaders.get(`${first.uuid}|${JSON.stringify({ instanced: on })}`)?.compiled?.instanced ?? []) : [];
    const attrVersion = layout.map((l) => `${l.name}:${l.at}:${(im.geometry.getAttribute(l.name) as THREE.BufferAttribute | undefined)?.version ?? -1}`).join(",");
    const attrChanged = layout.length > 0 && attrVersion !== b.instAttrVersion;

    if (!matChanged && !colChanged && !customChanged && !attrChanged && count === b.instCount) return;

    const mats = matChanged
      ? im.instanceMatrix.array instanceof Float32Array
        ? im.instanceMatrix.array
        : new Float32Array(im.instanceMatrix.array)
      : null;
    const cols =
      colChanged && im.instanceColor
        ? im.instanceColor.array instanceof Float32Array
          ? im.instanceColor.array
          : new Float32Array(im.instanceColor.array)
        : null;
    let cust =
      customChanged && udCustom?.array && udCustom.array.length === capacity * 4
        ? udCustom.array
        : null;
    if (attrChanged) {
      cust = new Float32Array(capacity * 4);
      for (const l of layout) {
        const a = im.geometry.getAttribute(l.name);
        for (let k = 0; k < Math.min(capacity, a.count); k++) {
          for (let c = 0; c < l.size; c++) cust[k * 4 + l.at + c] = a.getComponent(k, c);
        }
      }
      b.instAttrVersion = attrVersion;
    }

    b.instCount = count;
    if (matChanged) b.instMatVersion = im.instanceMatrix.version;
    if (colChanged && im.instanceColor) b.instColVersion = im.instanceColor.version;
    if (customChanged && udCustom) b.instCustomVersion = udCustom.version ?? 0;

    this.engine.instances(b.id, count, mats, cols, cust);
    stats.updated++;
  }

  private classifyObject(
    obj: THREE.Object3D,
    parentId: number | null,
    existing: BoundNode | undefined,
    stats: SyncStats,
  ): { desc: ObjectDesc; kindKey: string; ownGeo: BoundGeometry | null; lightKey: string; cameraKey: string; quads?: QuadSystem } {
    const movable = obj.userData?.movable === true || !obj.matrixAutoUpdate ? true : undefined;
    const base = {
      name: existing?.name ?? "",
      parent: parentId,
      castShadow: obj.castShadow !== false,
      ...(movable ? { movable: true } : {}),
    };

    // 1. `ThreeRTVolume` addon node
    if (obj instanceof ThreeRTVolume) {
      this.ensureVolumeFunction(obj);
      const params = new Array<number>(32).fill(0);
      for (let i = 0; i < Math.min(32, obj.params.length); i++) params[i] = obj.params[i]!;
      const desc: ObjectDesc = {
        ...base,
        kind: "volume",
        shape: obj.shape,
        volume: { id: obj.functionName, params },
        majorant: Math.max(1e-4, obj.majorant),
        g: Math.max(-0.99, Math.min(0.99, obj.anisotropy)),
        ...(obj.homogeneous ? { homogeneous: true } : {}),
        ...(obj.animated ? { animated: true } : {}),
      };
      const kindKey = `volume:${obj.shape}:${obj.functionName}:${params.join(",")}:${desc.majorant}:${desc.g}:${obj.homogeneous}:${obj.animated}`;
      return { desc, kindKey, ownGeo: null, lightKey: "", cameraKey: "" };
    }

    // 2. Quads the view places: a particle system of the object's own. Those a material's nodes place (a sprite
    // node material's), the points of a `THREE.Points`, the segments of a fat line whose width is in pixels (or
    // which is dashed), and those of a `THREE.Line`, a `LineSegments` or a `LineLoop`.
    const quads = this.quadSystem(obj, stats) ?? this.pointSystem(obj, stats) ?? this.lineSystem(obj, stats);
    // (None of them drawn: a node that shows nothing.)
    if (quads && quads.count === 0) return { desc: { ...base, kind: "group" }, kindKey: `quads:none:${base.castShadow}`, ownGeo: null, lightKey: "", cameraKey: "", quads };
    if (quads) {
      const desc: ObjectDesc = {
        ...base,
        // (three.js draws no sprite into a shadow map; a mesh of quads is drawn into one as any mesh.)
        castShadow: (obj as THREE.Sprite).isSprite === true ? false : obj.castShadow === true,
        kind: "particles",
        count: quads.count,
        emitter: { id: quads.fn.name, params: quads.params },
        material: quads.material,
      };
      const kindKey = `quads:${quads.fn.name}:${quads.count}:${quads.material}:${desc.castShadow}`;
      return { desc, kindKey, ownGeo: null, lightKey: "", cameraKey: "", quads };
    }

    // 3. A fat line whose width is in the world's units (one without dashes: a dashed one is `lineSystem`'s): a tube
    //    each segment, geometry of the object's own.
    if (isFatLine(obj)) {
      const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
      const style = fatLineStyle(mat, obj.geometry);
      const ownGeo = this.syncTubeGeometry(obj, style, existing?.ownGeo ?? null, stats);
      // (None of its segments drawn, or of no width: a node that shows nothing.)
      if (!ownGeo) return { desc: { ...base, kind: "group" }, kindKey: `tubes:none:${base.castShadow}`, ownGeo: null, lightKey: "", cameraKey: "" };
      const matId = mat ? this.syncMaterial(mat, style.colors !== "none", stats) : this.getUnlitWhiteMaterial();
      const desc: ObjectDesc = { ...base, castShadow: obj.castShadow === true, kind: "mesh", geometry: ownGeo.id, material: matId };
      return { desc, kindKey: `tubes:${ownGeo.id}:${matId}:${desc.castShadow}`, ownGeo, lightKey: "", cameraKey: "" };
    }

    // 4. `THREE.InstancedMesh`
    if ((obj as THREE.InstancedMesh).isInstancedMesh) {
      const im = obj as THREE.InstancedMesh;
      const instanced = this.instancedAttributes(im);
      const mats = this.syncObjectMaterials(im.material, im.geometry, stats, false, instanced ? { instanced } : undefined);
      const flat = this.anyFlatShading(im.material);
      const geoId = this.syncSharedGeometry(im.geometry, mats.length > 1, flat, stats);
      if (geoId !== null) {
        const capacity = im.instanceMatrix.count;
        const desc: ObjectDesc = {
          ...base,
          kind: "instanced",
          geometry: geoId,
          materials: mats,
          count: capacity,
        };
        const kindKey = `instanced:${geoId}:${mats.join(",")}:${capacity}:${base.castShadow}`;
        return { desc, kindKey, ownGeo: null, lightKey: "", cameraKey: "" };
      }
    }

    // 5. `THREE.Mesh` & `THREE.SkinnedMesh`
    if ((obj as THREE.Mesh).isMesh) {
      const mesh = obj as THREE.Mesh;
      // (A positionNode moves the vertices of a mesh whose geometry stands: one that is skinned, morphed or sent again
      // as it changes is moved on the CPU already, and is not put through the engine's vertex function too.)
      const stands = !(mesh as THREE.SkinnedMesh).isSkinnedMesh && !(mesh.morphTargetInfluences && mesh.morphTargetInfluences.length > 0 && mesh.geometry.morphAttributes.position?.length) && mesh.userData?.dynamicGeometry !== true && (mesh.geometry.getAttribute("position") as THREE.BufferAttribute | undefined)?.usage !== THREE.DynamicDrawUsage && (mesh.geometry.getAttribute("position") as THREE.BufferAttribute | undefined)?.usage !== THREE.StreamDrawUsage;
      const mats = this.syncObjectMaterials(mesh.material, mesh.geometry, stats, stands);
      const flat = this.anyFlatShading(mesh.material);
      const skinned = (mesh as THREE.SkinnedMesh).isSkinnedMesh ? (mesh as THREE.SkinnedMesh) : null;
      const hasMorphs = Boolean(
        mesh.morphTargetInfluences &&
          mesh.morphTargetInfluences.length > 0 &&
          mesh.geometry.morphAttributes.position?.length,
      );

      if (skinned || hasMorphs) {
        const ownGeo = this.syncDeformingGeometry(mesh, skinned, mats.length > 1, flat, existing?.ownGeo ?? null, stats);
        if (ownGeo) {
          const desc: ObjectDesc = {
            ...base,
            movable: true,
            kind: "mesh",
            geometry: ownGeo.id,
            material: mats[0]!,
            ...(mats.length > 1 ? { materials: mats } : {}),
            dynamicGeometry: true,
          };
          const kindKey = `mesh_dyn:${ownGeo.id}:${mats.join(",")}:${base.castShadow}`;
          return { desc, kindKey, ownGeo, lightKey: "", cameraKey: "" };
        }
      } else {
        const geoId = this.syncSharedGeometry(mesh.geometry, mats.length > 1, flat, stats);
        if (geoId !== null) {
          const posAttr = mesh.geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
          const isDynamic =
            mesh.userData?.dynamicGeometry === true ||
            posAttr?.usage === THREE.DynamicDrawUsage ||
            posAttr?.usage === THREE.StreamDrawUsage;
          const desc: ObjectDesc = {
            ...base,
            kind: "mesh",
            geometry: geoId,
            material: mats[0]!,
            ...(mats.length > 1 ? { materials: mats } : {}),
            ...(isDynamic ? { dynamicGeometry: true } : {}),
          };
          const kindKey = `mesh:${geoId}:${mats.join(",")}:${base.castShadow}:${isDynamic}`;
          return { desc, kindKey, ownGeo: null, lightKey: "", cameraKey: "" };
        }
      }
    }

    // 6. Punctual & Area Lights (`DirectionalLight`, `PointLight`, `SpotLight`, `RectAreaLight`)
    const lightDesc = this.extractLightDesc(obj);
    if (lightDesc) {
      const lightKey = JSON.stringify(lightDesc);
      const desc: ObjectDesc = {
        ...base,
        castShadow: obj.castShadow !== false,
        kind: "light",
        light: lightDesc,
      };
      const kindKey = `light:${lightDesc.type}:${desc.castShadow}:${lightDesc.type === "rect" ? lightDesc.visible !== false : ""}`;
      return { desc, kindKey, ownGeo: null, lightKey, cameraKey: "" };
    }

    // 7. `THREE.Camera` (`PerspectiveCamera` & `OrthographicCamera` fallback)
    if ((obj as THREE.Camera).isCamera) {
      const camDesc = this.extractCameraDesc(obj as THREE.Camera);
      const cameraKey = JSON.stringify(camDesc);
      const desc: ObjectDesc = { ...base, kind: "camera", camera: camDesc };
      return { desc, kindKey: "camera", ownGeo: null, lightKey: "", cameraKey };
    }

    // 8. Default `Group` / `Object3D` / `Bone`
    return {
      desc: { ...base, kind: "group" },
      kindKey: `group:${base.castShadow}`,
      ownGeo: null,
      lightKey: "",
      cameraKey: "",
    };
  }

  private isDynamicGeometry(g: THREE.BufferGeometry): boolean {
    const pos = g.getAttribute("position") as THREE.BufferAttribute | undefined;
    return pos?.usage === THREE.DynamicDrawUsage || pos?.usage === THREE.StreamDrawUsage;
  }

  private anyFlatShading(mat: THREE.Material | THREE.Material[] | undefined): boolean {
    if (!mat) return false;
    const list = Array.isArray(mat) ? mat : [mat];
    return list.some((m) => (m as THREE.MeshStandardMaterial).flatShading === true);
  }

  private syncSharedGeometry(
    geometry: THREE.BufferGeometry,
    multiMaterial: boolean,
    flatShading: boolean,
    stats: SyncStats,
  ): number | null {
    const key = `${geometry.uuid}:${multiMaterial ? 1 : 0}:${flatShading ? 1 : 0}`;
    const pos = geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (!pos || pos.count === 0) return null;
    const norm = geometry.getAttribute("normal") as THREE.BufferAttribute | undefined;
    const uv = geometry.getAttribute("uv") as THREE.BufferAttribute | undefined;
    const col = geometry.getAttribute("color") as THREE.BufferAttribute | undefined;
    const idx = geometry.getIndex();

    const posV = pos.version;
    const normV = norm?.version ?? -1;
    const uvV = uv?.version ?? -1;
    const colV = col?.version ?? -1;
    const idxV = idx?.version ?? -1;
    const dStart = geometry.drawRange.start;
    const dCount = geometry.drawRange.count;

    const existing = this.sharedGeos.get(key);
    if (
      existing &&
      existing.posVersion === posV &&
      existing.normVersion === normV &&
      existing.uvVersion === uvV &&
      existing.colVersion === colV &&
      existing.idxVersion === idxV &&
      existing.drawStart === dStart &&
      existing.drawCount === dCount
    ) {
      return existing.id;
    }

    const extracted = extractMeshGeometry(geometry, { multiMaterial, flatShading });
    if (!extracted) return null;

    const id = existing?.id ?? this.allocId();
    this.engine.geometry(
      id,
      extracted.positions,
      extracted.normals,
      extracted.uvs,
      extracted.indices,
      extracted.groups,
      extracted.colors,
    );
    this.sharedGeos.set(key, {
      id,
      posVersion: posV,
      normVersion: normV,
      uvVersion: uvV,
      colVersion: colV,
      idxVersion: idxV,
      drawStart: dStart,
      drawCount: dCount,
      deformSig: "",
      triangleCount: (extracted.indices.length / 3) | 0,
    });
    if (existing) stats.updated++;
    return id;
  }

  private syncDeformingGeometry(
    mesh: THREE.Mesh,
    skinned: THREE.SkinnedMesh | null,
    multiMaterial: boolean,
    flatShading: boolean,
    prev: BoundGeometry | null,
    stats: SyncStats,
  ): BoundGeometry | null {
    const g = mesh.geometry;
    const pos = g.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (!pos || pos.count === 0) return null;
    const sig = deformationSignature(mesh);
    const posV = pos.version;

    if (prev && prev.posVersion === posV && prev.deformSig === sig) {
      return prev;
    }

    const extracted = extractMeshGeometry(g, {
      multiMaterial,
      flatShading,
      morphInfluences: mesh.morphTargetInfluences,
      morphTargetsRelative: g.morphTargetsRelative,
      skinnedMesh: skinned,
    });
    if (!extracted) return null;

    const id = prev?.id ?? this.allocId();
    this.engine.geometry(
      id,
      extracted.positions,
      extracted.normals,
      extracted.uvs,
      extracted.indices,
      extracted.groups,
      extracted.colors,
    );
    if (prev) stats.updated++;
    return {
      id,
      posVersion: posV,
      normVersion: -1,
      uvVersion: -1,
      colVersion: -1,
      idxVersion: -1,
      drawStart: g.drawRange.start,
      drawCount: g.drawRange.count,
      deformSig: sig,
      triangleCount: (extracted.indices.length / 3) | 0,
    };
  }

  private getDefaultMaterial(): number {
    if (this.defaultMaterialId !== null) return this.defaultMaterialId;
    const id = this.allocId();
    this.engine.material(id, {
      name: "default",
      color: [1, 1, 1],
      opacity: 1,
      metalness: 0,
      roughness: 0.5,
      emissive: [0, 0, 0],
      emissiveIntensity: 1,
      doubleSided: false,
    });
    this.defaultMaterialId = id;
    return id;
  }

  private getUnlitWhiteMaterial(): number {
    if (this.unlitWhiteMaterialId !== null) return this.unlitWhiteMaterialId;
    const id = this.allocId();
    this.engine.material(id, {
      name: "unlit_default",
      color: [1, 1, 1],
      opacity: 1,
      metalness: 0,
      roughness: 1,
      emissive: [0, 0, 0],
      emissiveIntensity: 0,
      doubleSided: true,
      unlit: true,
    });
    this.unlitWhiteMaterialId = id;
    return id;
  }

  /** `moves`: the object is a mesh whose vertices a material's positionNode may move (`syncMaterial`). */
  private syncObjectMaterials(
    material: THREE.Material | THREE.Material[] | undefined,
    geometry: THREE.BufferGeometry,
    stats: SyncStats,
    moves = false,
    on?: NodeMaterialContext,
  ): number[] {
    if (!material) return [this.getDefaultMaterial()];
    const hasGeoColors = Boolean(geometry.getAttribute("color"));
    if (Array.isArray(material)) {
      if (material.length === 0) return [this.getDefaultMaterial()];
      const list = geometry.groups.length > 0 ? material : material.slice(0, 1);
      return list.map((m) => (m ? this.syncMaterial(m, hasGeoColors, stats, moves, on) : this.getDefaultMaterial()));
    }
    return [this.syncMaterial(material, hasGeoColors, stats, moves, on)];
  }

  /**
   * `moves`: the material is on a mesh whose vertices its positionNode may move (a plain mesh: not an instanced,
   * skinned or morphed one, nor points or lines). Elsewhere the material is sent without its vertex function.
   */
  private syncMaterial(mat: THREE.Material, geometryHasVertexColors: boolean, stats: SyncStats, moves = false, on?: NodeMaterialContext, builtin: BuiltinMaterialShader | null = null): number {
    const useVertexColors = Boolean(mat.vertexColors && geometryHasVertexColors);
    // A three.js node material (TSL): its surface slots as a material function (`on`: what the object it is on
    // gives it, the per-instance attributes of an instanced mesh, or quads that a particle function places). A
    // line's material is read by its properties, a node material too (`lineSystem`): a fat line's, and any material
    // on a thin line, which its function cuts to the line (`builtin.line`).
    const line = (mat as { isLineMaterial?: boolean }).isLineMaterial === true || (mat as { isLine2NodeMaterial?: boolean }).isLine2NodeMaterial === true || builtin?.line === true;
    const nodeShader = line ? null : this.nodeMaterialShader(mat, on);
    // (A function that reads the vertex colours of a material without `vertexColors`: its meshes carry them.)
    const carriesColors = !useVertexColors && geometryHasVertexColors && nodeShader?.vertexColors === true;
    const cacheKey = `${mat.uuid}:${useVertexColors ? 1 : 0}${moves ? ":moves" : ""}${carriesColors ? ":colors" : ""}${builtin ? `:${builtin.name}${builtin.variant ?? ""}` : ""}${on ? ":" + JSON.stringify(on) : ""}`;
    const existing = this.materials.get(cacheKey);

    const std = mat as THREE.MeshPhysicalMaterial;
    const phong = mat as THREE.MeshPhongMaterial;
    const basic = mat as THREE.MeshBasicMaterial;
    const nodeType = mat as { isMeshBasicNodeMaterial?: boolean; isPointsNodeMaterial?: boolean; isLineBasicNodeMaterial?: boolean; isSpriteNodeMaterial?: boolean };
    // A material that shows its colour, lit by nothing: three.js's unlit types, their node-material counterparts,
    // and a node material whose function writes the colour it shows (an outputNode, a fragmentNode).
    const isUnlit =
      basic.isMeshBasicMaterial === true ||
      (mat as THREE.SpriteMaterial).isSpriteMaterial === true ||
      (mat as THREE.PointsMaterial).isPointsMaterial === true ||
      (mat as THREE.LineBasicMaterial).isLineBasicMaterial === true ||
      nodeType.isMeshBasicNodeMaterial === true ||
      nodeType.isPointsNodeMaterial === true ||
      nodeType.isLineBasicNodeMaterial === true ||
      nodeType.isSpriteNodeMaterial === true ||
      line ||
      nodeShader?.shown === true;

    // Where a node says the emission or the colour shown, three.js does not use the material's own emissive colour
    // or colour and map: they are sent as 1, the unit the function's own value is in.
    const color: Vec3 = nodeShader?.shown ? [1, 1, 1] : std.color ? colorToVec3(std.color) : [1, 1, 1];
    const emissive: Vec3 = nodeShader?.emits ? [1, 1, 1] : std.emissive ? colorToVec3(std.emissive) : [0, 0, 0];
    const emissiveIntensity = nodeShader?.emits ? 1 : typeof std.emissiveIntensity === "number" ? std.emissiveIntensity : 1;

    let roughness = 0.5;
    let metalness = 0.0;
    if (typeof std.roughness === "number") {
      roughness = std.roughness;
      metalness = typeof std.metalness === "number" ? std.metalness : 0.0;
    } else if (phong.isMeshPhongMaterial) {
      const shininess = Math.max(0, phong.shininess ?? 30);
      roughness = Math.sqrt(2 / (shininess + 2));
      metalness = 0.0;
    } else if ((mat as THREE.MeshLambertMaterial).isMeshLambertMaterial || (mat as THREE.MeshToonMaterial).isMeshToonMaterial) {
      roughness = 1.0;
      metalness = 0.0;
    } else if ((mat as THREE.MeshNormalMaterial).isMeshNormalMaterial) {
      roughness = 0.4;
      metalness = 0.0;
    }

    const clearcoat = typeof std.clearcoat === "number" ? std.clearcoat : 0;
    const clearcoatRoughness = typeof std.clearcoatRoughness === "number" ? std.clearcoatRoughness : 0;
    const transmission = typeof std.transmission === "number" ? std.transmission : 0;
    const ior = typeof std.ior === "number" ? std.ior : 1.5;
    const specularIntensity = typeof std.specularIntensity === "number" ? std.specularIntensity : 1.0;
    const opacity = typeof mat.opacity === "number" ? mat.opacity : 1.0;
    // (A function of this layer's that says where the surface is: what does not blend is cut by it.)
    const cut = builtin?.cutout === true && mat.userData?.[MATERIAL_SHADER_KEY] === undefined;
    const alphaTest = cut && mat.transparent !== true ? 0.5 : typeof mat.alphaTest === "number" ? mat.alphaTest : 0;
    const doubleSided = mat.side === THREE.DoubleSide || mat.side === THREE.BackSide || isUnlit;
    const normalScale: Vec2 = std.normalScale ? [std.normalScale.x, std.normalScale.y] : [1, 1];

    // Synchronize referenced textures first (picks up dynamic CanvasTexture / DataTexture `.version` updates too)
    const mapId = nodeShader?.shown ? undefined : this.textures.syncTexture(std.map ?? null, true)?.id;
    const normalMapId = isUnlit ? undefined : this.textures.syncTexture(std.normalMap ?? null, false)?.id;
    const roughnessMapId = isUnlit ? undefined : this.textures.syncTexture(std.roughnessMap ?? null, false)?.id;
    const metalnessMapId = isUnlit ? undefined : this.textures.syncTexture(std.metalnessMap ?? null, false)?.id;
    const aoMapId = isUnlit ? undefined : this.textures.syncTexture(std.aoMap ?? null, false)?.id;
    const emissiveMapId = isUnlit ? undefined : this.textures.syncTexture(std.emissiveMap ?? null, true)?.id;
    const transmissionMapId =
      !isUnlit && std.isMeshPhysicalMaterial
        ? this.textures.syncTexture(std.transmissionMap ?? null, false)?.id
        : undefined;

    const mapKeys = `${mapId ?? ""}:${normalMapId ?? ""}:${roughnessMapId ?? ""}:${metalnessMapId ?? ""}:${aoMapId ?? ""}:${emissiveMapId ?? ""}:${transmissionMapId ?? ""}`;

    // Optional attached ThreeRT WGSL `MaterialFunction` (one attached by hand is the material's, before its nodes'),
    // else this layer's own for what the material is on (`builtin`: what shows a point's own colour on a
    // `THREE.Points` whose material shows its geometry's, what cuts a fat line's quads to its segments).
    const attachedShader = (mat.userData?.[MATERIAL_SHADER_KEY] as AttachedMaterialShader | undefined) ?? nodeShader?.shader ?? builtin ?? undefined;
    let shaderDesc: MaterialDesc["shader"] | undefined;
    let shaderKey = "";
    if (attachedShader) {
      this.ensureMaterialShader(attachedShader);
      const shaderTexIds = attachedShader.textures.map((t) => this.textures.syncTexture(t, false)?.id ?? null);
      shaderDesc = {
        id: attachedShader.name,
        params: [...attachedShader.params],
        textures: shaderTexIds,
      };
      shaderKey = `${attachedShader.name}:${attachedShader.params.join(",")}:${shaderTexIds.join(",")}`;
    }
    // A node material's positionNode: the vertex function that moves its meshes' vertices, and its parameters now.
    const vertexFn = moves ? (nodeShader?.vertex ?? null) : null;
    if (nodeShader?.vertex && !moves && !this.unmovedWarned.has(mat.uuid)) {
      this.unmovedWarned.add(mat.uuid);
      console.warn(`PathTracedRenderer: positionNode of the node material "${mat.name || mat.type}" moves the vertices of a plain mesh only: an instanced, skinned or morphed mesh, points and lines are drawn where their geometry is.`);
    }
    if (vertexFn) {
      this.ensureVertexShader(vertexFn);
      shaderKey += `|${vertexFn.name}:${vertexFn.params.join(",")}`;
    }

    const hot = this.matHotScratch;
    hot[0] = color[0];
    hot[1] = color[1];
    hot[2] = color[2];
    hot[3] = emissive[0];
    hot[4] = emissive[1];
    hot[5] = emissive[2];
    hot[6] = emissiveIntensity;
    hot[7] = roughness;
    hot[8] = metalness;
    hot[9] = opacity;
    hot[10] = clearcoat;
    hot[11] = clearcoatRoughness;
    hot[12] = transmission;
    hot[13] = ior;
    hot[14] = specularIntensity;
    hot[15] = (doubleSided ? 1 : 0) + (mat.transparent ? 2 : 0) + alphaTest * 10 + normalScale[0] * 100 + normalScale[1] * 1000;

    if (existing && existing.version === mat.version && existing.mapKeys === mapKeys && existing.shaderKey === shaderKey) {
      let sameHot = true;
      for (let i = 0; i < HOT_MATERIAL_FLOATS; i++) {
        if (existing.hot[i] !== hot[i]) {
          sameHot = false;
          break;
        }
      }
      if (sameHot) return existing.id;
    }

    const id = existing?.id ?? this.allocId();
    const desc: MaterialDesc = {
      name: mat.name || `mat_${id}`,
      color,
      opacity,
      metalness,
      roughness,
      emissive,
      emissiveIntensity,
      ...(mapId !== undefined ? { map: mapId } : {}),
      ...(normalMapId !== undefined ? { normalMap: normalMapId, normalScale } : {}),
      ...(roughnessMapId !== undefined ? { roughnessMap: roughnessMapId } : {}),
      ...(metalnessMapId !== undefined ? { metalnessMap: metalnessMapId } : {}),
      ...(aoMapId !== undefined ? { aoMap: aoMapId } : {}),
      ...(emissiveMapId !== undefined ? { emissiveMap: emissiveMapId } : {}),
      ...(specularIntensity !== 1.0 ? { specularIntensity } : {}),
      ...(clearcoat > 0 ? { clearcoat, clearcoatRoughness } : {}),
      ...(transmission > 0 ? { transmission, ior } : {}),
      ...(transmissionMapId !== undefined ? { transmissionMap: transmissionMapId } : {}),
      ...(transmission === 0 && ior !== 1.5 ? { ior } : {}),
      doubleSided,
      ...(alphaTest > 0 ? { alphaTest } : {}),
      ...(mat.transparent ? { transparent: true } : {}),
      ...(shaderDesc ? { shader: shaderDesc } : {}),
      ...(vertexFn ? { vertex: { id: vertexFn.name, params: vertexFn.params } } : {}),
      ...(isUnlit ? { unlit: true } : {}),
      ...(mat.toneMapped === false ? { toneMapped: false } : {}),
      ...(useVertexColors ? { vertexColors: true } : {}),
      ...(carriesColors ? { vertexColorData: true } : {}),
    };

    this.engine.material(id, desc);
    if (existing) {
      existing.version = mat.version;
      existing.hot.set(hot);
      existing.mapKeys = mapKeys;
      existing.shaderKey = shaderKey;
      stats.updated++;
    } else {
      const savedHot = new Float64Array(HOT_MATERIAL_FLOATS);
      savedHot.set(hot);
      this.materials.set(cacheKey, {
        id,
        version: mat.version,
        hot: savedHot,
        mapKeys,
        shaderKey,
        vertexColors: useVertexColors,
      });
    }
    return id;
  }

  /**
   * A three.js node material as it was compiled for what it is on (`on`), compiled once a `material.version`: with
   * a slot compiled (`compiled`, else null), and as it came of the compiler (`report`). Null for any other material
   * and without a compiler (`nodeMaterials`).
   */
  private nodeMaterialCompiled(mat: THREE.Material, on?: NodeMaterialContext): { compiled: CompiledNodeMaterial | null; report: CompiledNodeMaterial | null } | null {
    if (this.nodeMaterials === null || (mat as { isNodeMaterial?: boolean }).isNodeMaterial !== true) return null;
    const key = on ? `${mat.uuid}|${JSON.stringify(on)}` : mat.uuid;
    let bound = this.nodeShaders.get(key);
    if (!bound || bound.version !== mat.version) {
      let compiled: CompiledNodeMaterial | null = null;
      try {
        compiled = this.nodeMaterials(mat, on);
      } catch (err) {
        console.warn(`PathTracedRenderer: the node material "${mat.name || mat.type}" could not be compiled (${String((err as Error)?.message ?? err)}): its standard material is drawn.`);
      }
      for (const d of compiled?.dropped ?? []) {
        // (What a slot's nodes read and a hit does not have is the material's to stand in for: the warning names the way.)
        const way = d.alternative === true ? ` Where the path tracer is to have a node of its own in its place: rayTraced(raster, traced) of "@threert/three/nodes".` : "";
        // (A slot that says where quads are is their particle function's: without it they are placed as a plain sprite is.)
        const without = compiled?.particle && /^(position|scale|rotation|size)Node$/.test(d.slot) ? "the quads are placed without it" : "the standard material shows there";
        console.warn(`PathTracedRenderer: ${d.slot} of the node material "${mat.name || mat.type}" is not compiled (it needs ${d.needs.join("; ")}): ${without}.${way}`);
      }
      bound = { version: mat.version, compiled: compiled !== null && compiled.used.length > 0 ? compiled : null, report: compiled };
      this.nodeShaders.set(key, bound);
    }
    return bound;
  }

  /**
   * What a sprite's material is compiled for: a sprite node material, whose placement is its particle function's
   * (a points node material is one, with quads of a size in pixels).
   */
  private spriteContext(mat: THREE.Material): NodeMaterialContext | undefined {
    const t = mat as { isSpriteNodeMaterial?: boolean; isPointsNodeMaterial?: boolean };
    if (this.nodeMaterials === null || t.isSpriteNodeMaterial !== true) return undefined;
    return t.isPointsNodeMaterial === true ? ON_POINT_SPRITE : ON_SPRITE;
  }

  /**
   * The particle system an object is drawn as, where its material is a sprite node material that says where its
   * quads are: three.js draws `count` quads that face the view, each placed by the material's vertex stage, which
   * is here a particle function of the engine with the object's own parameters and its instances' attributes as
   * the particles' data. A sprite, a mesh or an instanced mesh (the geometry gives the quad its extent; an
   * instance's matrix is not read, as three.js's sprite vertex stage does not read it).
   *
   * Null for anything else, and for a sprite that is one quad placed as a plain sprite is (no placement slot, and
   * nothing its surface reads of the instance or the object): that one is a row of its material's system (sprites.ts).
   */
  private quadSystem(obj: THREE.Object3D, stats: SyncStats): QuadSystem | null {
    const sprite = (obj as THREE.Sprite).isSprite === true;
    if (!sprite && (obj as THREE.Mesh).isMesh !== true) return null;
    const m = (obj as THREE.Mesh).material;
    const mat = Array.isArray(m) ? m[0] : m;
    const onSprite = mat ? this.spriteContext(mat) : undefined;
    if (!mat || onSprite === undefined) return null;
    const geometry = (obj as THREE.Mesh).geometry;
    const instanced: Record<string, number> = {};
    if (!sprite) {
      for (const [name, a] of Object.entries(geometry.attributes)) {
        if ((a as THREE.InstancedBufferAttribute).isInstancedBufferAttribute === true) instanced[name] = a.itemSize;
      }
    }
    const on: NodeMaterialContext = sprite ? onSprite : { particles: { ...onSprite.particles!, center: false, rect: true }, ...(Object.keys(instanced).length > 0 ? { instanced } : {}) };
    const fn = this.nodeMaterialCompiled(mat, on)?.report?.particle ?? null;
    if (fn === null) return null;
    const count = drawnInstances(obj);
    if (sprite && count <= 1 && !fn.own) return null;
    if (count === 0) return { fn, count, params: [], material: -1 };
    const material = this.syncMaterial(mat, false, stats, false, on);
    this.ensureParticleFunction(fn);
    this.nodeFrame.material = mat;
    this.nodeFrame.object = obj;
    const params = fn.params(this.nodeFrame);
    this.nodeFrame.object = null;
    return { fn, count, params, material };
  }

  /**
   * The particle system a `THREE.Points` is drawn as: a quad each point that faces the view, of three.js's size (the
   * material's `size` in pixels, attenuated as its WebGL renderer has it). A particle is an entry of the geometry's
   * index, else a vertex: where it is, and its colour where the material shows the geometry's, are its rows of
   * data, sent again as the attributes change; which are drawn (`drawRange`) is the function's parameters. So
   * neither is a scene built again.
   *
   * A points node material's nodes are compiled as on a sprite (`quadSystem`), with every attribute of the geometry
   * a value of each point; any other material is read as a `PointsMaterial`.
   */
  private pointSystem(obj: THREE.Object3D, stats: SyncStats): QuadSystem | null {
    if ((obj as THREE.Points).isPoints !== true) return null;
    const points = obj as THREE.Points;
    const geometry = points.geometry;
    const mat = Array.isArray(points.material) ? points.material[0] : points.material;
    const drawn = pointsDrawn(geometry);
    let fn: CompiledParticleFunction | null = null;
    let on: NodeMaterialContext | undefined;
    if (mat && this.spriteContext(mat)?.particles?.points === true) {
      const attributes: Record<string, number> = {};
      for (const [name, a] of Object.entries(geometry.attributes)) {
        if (a.itemSize >= 1 && a.itemSize <= 4) attributes[name] = a.itemSize;
      }
      on = { particles: { center: false, rect: false, points: true, vertices: true }, instanced: attributes };
      // (A node material none of whose nodes is compiled is read as a `PointsMaterial`: its `size`, `color`, `map`.)
      const report = this.nodeMaterialCompiled(mat, on)?.report ?? null;
      fn = report !== null && report.used.length > 0 ? report.particle : null;
      if (fn === null) on = undefined;
    }
    // (The geometry's colours are the material's to show or not, as three.js has it.)
    const colors = fn === null && mat?.vertexColors === true && geometry.getAttribute("color") !== undefined;
    fn ??= POINTS[colors ? 1 : 0];
    const count = drawn.capacity;
    if (count === 0) return { fn, count, params: [], material: -1 };
    const material = mat ? this.syncMaterial(mat, false, stats, false, on, colors ? POINT_COLORS : null) : this.getUnlitWhiteMaterial();
    this.ensureParticleFunction(fn);
    this.nodeFrame.material = mat ?? null;
    this.nodeFrame.object = obj;
    const params = fn.params(this.nodeFrame);
    this.nodeFrame.object = null;
    return { fn, count, params, material, element: drawn.vertex, version: drawn.version };
  }

  /**
   * The particle system a line the view places is drawn as: a quad each segment, placed every frame where the
   * segment is on the screen and cut to its outline there by the material's function (lines.ts).
   *
   * A fat line (three.js's `LineSegments2`, `Line2`, `Wireframe`: a mesh of a `LineSegmentsGeometry`), one whose
   * width is in pixels and a dashed one of the world's units. A particle is a segment of the geometry: its ends,
   * their distances along the line and their colours are its rows of data, sent again as the attributes change; how
   * many are drawn (`instanceCount`), the width and the camera are the function's parameters, and the dashes the
   * material function's.
   *
   * A thin line (a `THREE.Line`, a `LineSegments`, a `LineLoop`), one pixel of the picture wide as three.js draws
   * it. A particle is a segment between two of the geometry's vertices, as the object's kind joins them: where they
   * are, their `lineDistance` and their `color` are its rows, and which are drawn (`drawRange`) the function's
   * parameters.
   *
   * So none of them is a scene built again. Null for any other object, and for a fat line of the world's units
   * without dashes (geometry: `syncTubeGeometry`).
   */
  private lineSystem(obj: THREE.Object3D, stats: SyncStats): QuadSystem | null {
    const thin = isThinLine(obj);
    if (!thin && !isFatLine(obj)) return null;
    const geometry = obj.geometry;
    const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
    this.warnLineNodes(mat);
    const style = thin ? thinLineStyle(mat, geometry, this.pixelRatio) : fatLineStyle(mat, geometry);
    // (A width in the world's units without dashes: tubes, `classifyObject`.)
    if (style.worldUnits && !style.dashed) return null;
    const fn = (thin ? THIN_LINES : LINES)[style.colors === "none" ? 0 : 1];
    const count = thin ? thinLineSegments(obj).capacity : fatLineSegments(geometry).capacity;
    if (count === 0) return { fn, count, params: [], material: -1 };
    const material = mat ? this.syncMaterial(mat, false, stats, false, undefined, lineShape(style, mat.transparent === true)) : this.getUnlitWhiteMaterial();
    this.ensureParticleFunction(fn);
    this.nodeFrame.material = mat ?? null;
    this.nodeFrame.object = obj;
    const params = fn.params(this.nodeFrame);
    this.nodeFrame.object = null;
    return { fn, count, params, material, version: `${geometry.id}` };
  }

  /** A line's node material is drawn by its properties: said once of one that has nodes of its own. */
  private warnLineNodes(mat: THREE.Material | undefined): void {
    const node = mat as { isLine2NodeMaterial?: boolean; isLineBasicNodeMaterial?: boolean; isLineDashedNodeMaterial?: boolean } | undefined;
    if (!mat || !node || this.lineNodesWarned.has(mat.uuid)) return;
    const fat = node.isLine2NodeMaterial === true;
    if (!fat && node.isLineBasicNodeMaterial !== true && node.isLineDashedNodeMaterial !== true) return;
    const set = LINE_NODE_SLOTS.filter((slot) => (mat as unknown as Record<string, unknown>)[slot] != null);
    if (set.length === 0) return;
    this.lineNodesWarned.add(mat.uuid);
    console.warn(`PathTracedRenderer: ${set.join(", ")} of the line material "${mat.name || mat.type}" ${set.length > 1 ? "are" : "is"} not compiled: a line is drawn by its material's properties (color, ${fat ? "linewidth, " : ""}the dashes, vertexColors, opacity).`);
  }

  /**
   * The geometry of a fat line whose width is in the world's units: a tube each segment drawn (lines.ts
   * `fatLineTubes`), made again when its segments, how many are drawn, its width, its colours' or the object's scale
   * change. Null where nothing of it is drawn.
   */
  private syncTubeGeometry(obj: THREE.Mesh, style: LineStyle, prev: BoundGeometry | null, stats: SyncStats): BoundGeometry | null {
    const tag = `tubes:${obj.geometry.id}:${fatLineVersion(obj.geometry)}:${fatLineSegments(obj.geometry).drawn}:${style.linewidth}:${style.colors}:${tubeScale(obj)}`;
    if (prev && prev.deformSig === tag) return prev;
    const extracted = fatLineTubes(obj, style);
    if (!extracted) return null;
    const id = prev?.id ?? this.allocId();
    this.engine.geometry(id, extracted.positions, extracted.normals, extracted.uvs, extracted.indices, extracted.groups, extracted.colors);
    if (prev) stats.updated++;
    return { id, posVersion: -1, normVersion: -1, uvVersion: -1, colVersion: -1, idxVersion: -1, drawStart: 0, drawCount: Infinity, deformSig: tag, triangleCount: (extracted.indices.length / 3) | 0 };
  }

  /** Registers a particle function with the engine once (its code is the body of `fn pf_<name>`: particles.wgsl). */
  private ensureParticleFunction(f: CompiledParticleFunction): void {
    const wgsl = `fn pf_${f.name}(i: PIn, p: array<vec4<f32>, 8>) -> POut {\n    var o = POut(i.pivot, vec3<f32>(0.0), vec3<f32>(0.0), false, vec4<f32>(0.0));\n${f.code}    return o;\n}\n`;
    const key = `particle:${f.name}`;
    if (this.shaderCode.get(key) === wgsl) return;
    this.shaderCode.set(key, wgsl);
    this.engine.particleFunction(f.name, wgsl, f.helpers);
  }

  /**
   * The material function of a three.js node material, with its parameters as its uniforms are this frame; null for
   * any other material, without a compiler (`nodeMaterials`), and where no slot could be compiled.
   */
  private nodeMaterialShader(mat: THREE.Material, on?: NodeMaterialContext): { shader: AttachedMaterialShader | null; emits: boolean; shown: boolean; vertexColors: boolean; vertex: { name: string; code: string; helpers: string; params: number[] } | null } | null {
    const c = this.nodeMaterialCompiled(mat, on)?.compiled ?? null;
    if (c === null) return null;
    this.nodeFrame.material = mat;
    const textures: (THREE.Texture | null)[] = new Array<THREE.Texture | null>(8).fill(null);
    for (let k = 0; k < Math.min(8, c.textures.length); k++) textures[k] = c.textures[k]!;
    return {
      // (A material with only a positionNode has no material function.)
      shader: c.surface ? { name: c.name, code: c.code, helpers: c.helpers, params: c.params(this.nodeFrame), textures } : null,
      emits: c.used.includes("emissiveNode"),
      shown: c.shown,
      vertexColors: c.vertexColors,
      vertex: c.vertex ? { name: c.vertex.name, code: c.vertex.code, helpers: c.vertex.helpers, params: c.vertex.params(this.nodeFrame) } : null,
    };
  }

  /**
   * What became of a node material when it was last compiled: the slots compiled (`used`), those left to the
   * standard material with what each needed (`dropped`), and what is close but not the same (`approximations`).
   * Null before the material has been drawn, for a material that is not a node material, and without a compiler.
   */
  getNodeMaterialReport(material: THREE.Material): Pick<CompiledNodeMaterial, "used" | "dropped" | "approximations"> | null {
    // (As it is on a plain mesh; else as on the first instanced mesh it was drawn on.)
    const r = (this.nodeShaders.get(material.uuid) ?? [...this.nodeShaders].find(([k]) => k.startsWith(material.uuid + "|"))?.[1])?.report;
    return r ? { used: [...r.used], dropped: r.dropped.map((d) => ({ ...d, needs: [...d.needs] })), approximations: [...r.approximations] } : null;
  }

  /** Registers a vertex function with the engine once (its code declared `fn vf_<name>`: the skinning pass's). */
  private ensureVertexShader(v: { name: string; code: string; helpers: string }): void {
    const wgsl = `fn vf_${v.name}(i: VertIn, mp: array<vec4<f32>, 8>) -> vec3<f32> {\n    var p = i.p;\n${v.code}\n    return p;\n}\n`;
    const key = `vertex:${v.name}`;
    if (this.shaderCode.get(key) === wgsl) return;
    this.shaderCode.set(key, wgsl);
    this.engine.shader(v.name, wgsl, v.helpers);
  }

  private ensureMaterialShader(s: AttachedMaterialShader): void {
    const wgsl = `fn mf_${s.name}(i: MatIn, m: Material, base: MatOut) -> MatOut {\n    var o = base;\n${s.code}\n    return o;\n}\n`;
    const prev = this.shaderCode.get(s.name);
    if (prev === wgsl) return;
    this.shaderCode.set(s.name, wgsl);
    this.engine.shader(s.name, wgsl, s.helpers);
  }

  private ensureVolumeFunction(v: ThreeRTVolume): void {
    const wgsl = `fn vf_${v.functionName}(i: VIn, p: array<vec4<f32>, 8>) -> VOut {\n    var o = VOut(0.0, vec3<f32>(1.0), vec3<f32>(0.0));\n${v.wgsl}\n    return o;\n}\n`;
    const prev = this.volumeCode.get(v.functionName);
    if (prev === wgsl) return;
    this.volumeCode.set(v.functionName, wgsl);
    this.engine.volumeFunction(v.functionName, wgsl, v.helpers);
  }

  private extractLightDesc(obj: THREE.Object3D): LightDesc | null {
    if (!(obj as THREE.Light).isLight) return null;
    if ((obj as THREE.AmbientLight).isAmbientLight || (obj as THREE.HemisphereLight).isHemisphereLight) {
      // Handled at the scene environment level (`buildEnvironmentDesc`).
      return null;
    }
    const l = obj as THREE.Light;
    const ud = l.userData ?? {};
    const common = {
      color: colorToVec3(l.color),
      castShadow: l.castShadow !== false,
      ...(typeof ud.volumetricScattering === "number" ? { volumetricScattering: ud.volumetricScattering } : {}),
      ...(typeof ud.specularScale === "number" ? { specularScale: ud.specularScale } : {}),
    };

    if ((l as THREE.DirectionalLight).isDirectionalLight) {
      const angularDiameter = typeof ud.angularDiameter === "number" ? ud.angularDiameter : 0.5357;
      return { ...common, type: "directional", intensity: l.intensity, angularDiameter };
    }
    if ((l as THREE.PointLight).isPointLight) {
      const pl = l as THREE.PointLight;
      const radius = typeof ud.radius === "number" ? ud.radius : 0.02;
      return { ...common, type: "point", intensity: pl.intensity, radius, range: pl.distance || 0 };
    }
    if ((l as THREE.SpotLight).isSpotLight) {
      const sl = l as THREE.SpotLight;
      const radius = typeof ud.radius === "number" ? ud.radius : 0.02;
      return {
        ...common,
        type: "spot",
        intensity: sl.intensity,
        radius,
        range: sl.distance || 0,
        angle: sl.angle,
        penumbra: sl.penumbra,
      };
    }
    if ((l as THREE.RectAreaLight).isRectAreaLight) {
      const rl = l as THREE.RectAreaLight;
      const visible = typeof ud.visible === "boolean" ? ud.visible : true;
      return {
        ...common,
        type: "rect",
        intensity: rl.intensity,
        width: rl.width,
        height: rl.height,
        ...(typeof ud.range === "number" ? { range: ud.range } : {}),
        ...(typeof ud.barnDoorAngle === "number" ? { barnDoorAngle: ud.barnDoorAngle } : {}),
        visible,
      };
    }
    return null;
  }

  private extractCameraDesc(cam: THREE.Camera): CameraDesc {
    let fov = 50;
    let near = 0.1;
    let far = 2000;
    if ((cam as THREE.PerspectiveCamera).isPerspectiveCamera) {
      const pc = cam as THREE.PerspectiveCamera;
      fov = pc.fov;
      near = pc.near;
      far = pc.far;
    } else if ((cam as THREE.OrthographicCamera).isOrthographicCamera) {
      const oc = cam as THREE.OrthographicCamera;
      near = Math.max(0.01, oc.near);
      far = Math.max(near + 1, oc.far);
      fov = 15;
    }

    const udExp = cam.userData?.exposure as ExposureDesc | undefined;
    let exposure: ExposureDesc;
    if (udExp) {
      exposure = udExp;
    } else if (this.exposureMode === "auto" || (!this.explicitExposureMode && this.hasActiveAtmosphere)) {
      const bias = Math.log2(Math.max(1e-4, this.exposureScale()));
      exposure = { mode: "auto", compensation: bias, minEv100: -6, maxEv100: 15 };
    } else {
      // Three.js `toneMappingExposure` scales linear radiance by `toneMappingExposure`;
      // ThreeRT manual `ev100` scales linear radiance by `2^(-ev100)` -> `ev100 = -log2(toneMappingExposure)`.
      const ev100 = -Math.log2(Math.max(1e-4, this.exposureScale()));
      exposure = { mode: "manual", ev100 };
    }

    const udDof = cam.userData?.dof as CameraDesc["dof"] | undefined;
    return {
      fov,
      near: Math.max(1e-4, near),
      far: Math.max(near + 1e-2, far),
      exposure,
      ...(udDof ? { dof: { ...udDof } } : {}),
    };
  }

  private buildEnvironmentDesc(
    scene: THREE.Scene,
    atmosphereNode: ThreeRTSkyAtmosphere | null,
    _stats: SyncStats,
  ): EnvironmentDesc {
    let sky: SkyDesc | null = null;
    const envTex = unwrapEquirectTexture(scene.environment);
    const bgIsTexture = scene.background instanceof THREE.Texture;
    const bgTex = bgIsTexture ? unwrapEquirectTexture(scene.background as THREE.Texture) : null;

    // 1. Explicit `ThreeRTSkyAtmosphere` node
    if (atmosphereNode) {
      const sunId = atmosphereNode.sun ? (this.nodes.get(atmosphereNode.sun)?.id ?? null) : null;
      sky = {
        type: "atmosphere",
        sun: sunId,
        groundAlbedo: colorToVec3(atmosphereNode.groundAlbedo),
        rayleighScale: atmosphereNode.rayleighScale,
        mieScale: atmosphereNode.mieScale,
        mieAnisotropy: atmosphereNode.mieAnisotropy,
        skyLightIntensity: atmosphereNode.skyLightIntensity,
        ...(atmosphereNode.dynamic ? { dynamic: true } : {}),
        ...(atmosphereNode.glow ? { glow: atmosphereNode.glow } : {}),
        ...(atmosphereNode.horizonGlow ? { horizonGlow: atmosphereNode.horizonGlow } : {}),
        ...(atmosphereNode.aerial !== undefined ? { aerial: atmosphereNode.aerial } : {}),
        ...(atmosphereNode.altitude !== undefined ? { altitude: atmosphereNode.altitude } : {}),
      };
    }

    // 2. `scene.environment` HDRI / `PMREMGenerator` texture (or `scene.background` equirect texture)
    if (!sky && (envTex || bgTex)) {
      const srcTex = envTex ?? bgTex!;
      const synced = this.textures.syncTexture(srcTex, false);
      if (synced) {
        const envIntensity = envTex ? (scene.environmentIntensity ?? 1.0) : 0.0;
        const bgIntensity = bgTex ? (scene.backgroundIntensity ?? 1.0) : envIntensity;
        const rot = envTex
          ? (scene.environmentRotation?.y ?? 0)
          : (scene.backgroundRotation?.y ?? 0);
        if (envTex) {
          sky = {
            type: "hdri",
            texture: synced.id,
            intensity: envIntensity,
            rotation: rot,
            skyLightIntensity: 1.0,
          };
        } else {
          // Only `scene.background` is an equirect texture (`scene.environment` is null): show it, lighting nothing.
          sky = {
            type: "hdri",
            texture: synced.id,
            intensity: bgIntensity,
            rotation: rot,
            skyLightIntensity: 0.0,
          };
        }
      }
    }

    // 3. `AmbientLight` & `HemisphereLight` -> physical sky dome (`irradiance / Math.PI`)
    const amb = [0, 0, 0];
    const hemiSky = [0, 0, 0];
    const hemiGround = [0, 0, 0];
    let hasAmb = false;
    let hasHemi = false;

    scene.traverseVisible((o) => {
      if ((o as THREE.AmbientLight).isAmbientLight) {
        const a = o as THREE.AmbientLight;
        amb[0]! += a.color.r * a.intensity;
        amb[1]! += a.color.g * a.intensity;
        amb[2]! += a.color.b * a.intensity;
        hasAmb = true;
      } else if ((o as THREE.HemisphereLight).isHemisphereLight) {
        const h = o as THREE.HemisphereLight;
        hemiSky[0]! += h.color.r * h.intensity;
        hemiSky[1]! += h.color.g * h.intensity;
        hemiSky[2]! += h.color.b * h.intensity;
        hemiGround[0]! += h.groundColor.r * h.intensity;
        hemiGround[1]! += h.groundColor.g * h.intensity;
        hemiGround[2]! += h.groundColor.b * h.intensity;
        hasHemi = true;
      }
    });

    if (!sky) {
      if (hasHemi) {
        const zenith: Vec3 = [hemiSky[0]! + amb[0]!, hemiSky[1]! + amb[1]!, hemiSky[2]! + amb[2]!];
        const ground: Vec3 = [hemiGround[0]! + amb[0]!, hemiGround[1]! + amb[1]!, hemiGround[2]! + amb[2]!];
        const horizon: Vec3 = [
          (zenith[0] + ground[0]) * 0.5,
          (zenith[1] + ground[1]) * 0.5,
          (zenith[2] + ground[2]) * 0.5,
        ];
        sky = {
          type: "gradient",
          zenith,
          horizon,
          ground,
          intensity: 1 / Math.PI,
          skyLightIntensity: 1.0,
        };
      } else if (hasAmb) {
        sky = {
          type: "color",
          color: [amb[0]!, amb[1]!, amb[2]!],
          intensity: 1 / Math.PI,
          skyLightIntensity: 1.0,
        };
      } else {
        sky = { type: "color", color: [0, 0, 0], intensity: 0, skyLightIntensity: 1.0 };
      }
    }

    // 4. Camera-visible `background`
    // - If `scene.background` is a `THREE.Color`, camera rays that miss show that linear RGB colour.
    // - If `scene.background` is an equirect texture (and matches `sky`), leave `background` undefined so camera rays see the HDRI sky.
    // - If `scene.background` is null and `sky` is NOT meant to be seen directly (i.e. not `ThreeRTSkyAtmosphere` and no `bgTex`),
    //   use `clearColor` so `AmbientLight` / `HemisphereLight` / `scene.environment`-only studio setups show a clean dark backdrop, just like Three.js!
    let background: Vec3 | undefined;
    if (scene.background instanceof THREE.Color) {
      const bgScale = scene.backgroundIntensity ?? 1.0;
      background = [scene.background.r * bgScale, scene.background.g * bgScale, scene.background.b * bgScale];
    } else if (!bgIsTexture && !atmosphereNode) {
      background = [this.clearColor.r, this.clearColor.g, this.clearColor.b];
    }

    const envDesc: EnvironmentDesc = {
      sky,
      ...(background ? { background } : {}),
    };

    // 5. `scene.fog` (`THREE.Fog` & `THREE.FogExp2`)
    if (scene.fog) {
      if ((scene.fog as THREE.FogExp2).isFogExp2) {
        const f = scene.fog as THREE.FogExp2;
        envDesc.fog = {
          type: "exponentialHeight",
          density: f.density,
          heightFalloff: 0,
          color: colorToVec3(f.color),
          intensity: 1.0,
        };
      } else if ((scene.fog as THREE.Fog).isFog) {
        const f = scene.fog as THREE.Fog;
        const span = Math.max(1e-2, f.far - f.near);
        // 95% extinction (`-ln(0.05) ~= 2.9957`) across `[near, far]`, starting at `near`.
        envDesc.fog = {
          type: "exponentialHeight",
          density: 2.99573227 / span,
          heightFalloff: 0,
          startDistance: Math.max(0, f.near),
          color: colorToVec3(f.color),
          intensity: 1.0,
        };
      }
    }

    const ud = scene.userData ?? {};
    if (typeof ud.wetness === "number" && ud.wetness > 0) envDesc.wetness = ud.wetness;
    if (typeof ud.rain === "number" && ud.rain > 0) envDesc.rain = ud.rain;
    if (typeof ud.cloudCover === "number" && ud.cloudCover > 0) envDesc.cloudCover = Math.min(1, ud.cloudCover);

    return envDesc;
  }
}

/** @deprecated The former name of `PathTracedRenderer`, kept so that code written for it still runs. */
export const ThreeRTRenderer = PathTracedRenderer;
/** @deprecated The former name of `PathTracedRenderer`, kept so that code written for it still runs. */
export type ThreeRTRenderer = PathTracedRenderer;
/** @deprecated An earlier name of `PathTracedRenderer`. */
export const PathTracingRenderer = PathTracedRenderer;
/** @deprecated An earlier name of `PathTracedRenderer`. */
export type PathTracingRenderer = PathTracedRenderer;
