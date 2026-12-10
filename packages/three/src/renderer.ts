// `ThreeRTRenderer` (`PathTracingRenderer`): drop-in native hardware path-tracing renderer layer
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
  extractLineGeometry,
  extractMeshGeometry,
  extractPointsGeometry,
} from "./geometry.ts";
import { TextureSync, unwrapEquirectTexture } from "./textures.ts";
import type {
  CameraDesc,
  EnvironmentDesc,
  ExposureDesc,
  LightDesc,
  MaterialDesc,
  ObjectDesc,
  PathEngine,
  PickHit,
  PresetName,
  RenderingRequest,
  RenderingStatus,
  SettingsDesc,
  SkyDesc,
  SyncStats,
  ThreeRTRendererParameters,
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
  ownGeo: BoundGeometry | null;
  epoch: number;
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
      "ThreeRTRenderer: globalThis.__engine is not installed. Run inside ThreeRT's path runtime (`threert-path`), load `renderer/web` wasm, or pass `{ engine }` explicitly.",
    );
  }
  return g.__engine;
}

export class ThreeRTRenderer {
  readonly isThreeRTRenderer = true as const;
  readonly domElement: HTMLCanvasElement | OffscreenCanvas;

  autoClear = true;
  autoClearColor = true;
  autoClearDepth = true;
  autoClearStencil = true;
  sortObjects = true;

  toneMapping: THREE.ToneMapping = THREE.ACESFilmicToneMapping;
  toneMappingExposure = 1.0;
  outputColorSpace: THREE.ColorSpace = THREE.SRGBColorSpace;
  exposureMode: "manual" | "auto";
  preset: PresetName;
  presetOverrides: Record<string, unknown> | undefined;
  pointSizeScale: number;
  lineThickness: number;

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
  private readonly byName = new Map<string, THREE.Object3D>();
  private readonly nameFloor = new Map<string, number>();
  private readonly sharedGeos = new Map<string, BoundGeometry>();
  private readonly materials = new Map<string, BoundMaterial>();
  private readonly shaderCode = new Map<string, string>();
  private readonly volumeCode = new Map<string, string>();
  private defaultMaterialId: number | null = null;
  private unlitWhiteMaterialId: number | null = null;
  private readonly explicitExposureMode: boolean;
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

  constructor(parameters: ThreeRTRendererParameters = {}) {
    this.engine = parameters.engine ?? resolveDefaultEngine();
    this.alpha = parameters.alpha ?? false;
    this.clearAlpha = this.alpha ? 0.0 : 1.0;
    this.preset = parameters.preset ?? "cinematic";
    this.presetOverrides = parameters.presetOverrides;
    this.explicitExposureMode = parameters.exposureMode !== undefined;
    this.exposureMode = parameters.exposureMode ?? "manual";
    this.pointSizeScale = parameters.pointSizeScale ?? 0.025;
    this.lineThickness = parameters.lineThickness ?? 0.006;

    const g = globalThis as { innerWidth?: number; innerHeight?: number; devicePixelRatio?: number };
    if (typeof g.innerWidth === "number" && g.innerWidth > 0) this.width = g.innerWidth;
    if (typeof g.innerHeight === "number" && g.innerHeight > 0) this.height = g.innerHeight;
    if (typeof g.devicePixelRatio === "number" && g.devicePixelRatio > 0) this.pixelRatio = g.devicePixelRatio;

    this.domElement = parameters.canvas ?? createFallbackCanvas(this.width, this.height);
    this.textures = new TextureSync(this.engine, () => this.allocId());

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
    let atmosphereNode: ThreeRTSkyAtmosphere | null = null;
    scene.traverseVisible((o) => {
      if (!atmosphereNode && o instanceof ThreeRTSkyAtmosphere) atmosphereNode = o;
    });
    this.hasActiveAtmosphere = atmosphereNode !== null;

    const visit = (obj: THREE.Object3D, parentId: number | null, inheritedVisible: boolean) => {
      const effectiveVisible = inheritedVisible && obj.visible;
      const bound = this.bindNode(obj, parentId, effectiveVisible, stats);
      bound.epoch = epoch;
      if (effectiveVisible && bound.ownGeo) {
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
    const settings: SettingsDesc = {
      name: scene.name || "three_scene",
      preset: this.preset,
      ...(this.presetOverrides ? { overrides: this.presetOverrides } : {}),
      width: dw,
      height: dh,
      time: (typeof performance !== "undefined" ? performance.now() : Date.now()) * 0.001,
      camera: camBound.id,
    };
    const settingsKey = `${settings.name}:${settings.preset}:${dw}x${dh}:${settings.camera}:${JSON.stringify(this.presetOverrides ?? null)}`;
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
    this.byName.clear();
    this.nameFloor.clear();
    this.sharedGeos.clear();
    this.materials.clear();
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
    const { desc, kindKey, ownGeo, lightKey, cameraKey } = this.classifyObject(obj, parentId, b, stats);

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
      b.hasMatrixSent = false;
      b.visible = true;
      b.power = 1;
      b.customKey = "0,0,0,0";
      b.lightKey = desc.kind === "light" ? lightKey : "";
      b.cameraKey = desc.kind === "camera" ? cameraKey : "";
      b.instCount = -1;
      b.instMatVersion = -1;
      b.instColVersion = -1;
      b.instCustomVersion = -1;
      if (isNew) stats.created++;
      else stats.updated++;
    } else {
      b.ownGeo = ownGeo;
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

    // `InstancedMesh` matrices & colors
    if ((obj as THREE.InstancedMesh).isInstancedMesh) {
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

  private syncInstancedMesh(im: THREE.InstancedMesh, b: BoundNode, stats: SyncStats): void {
    const capacity = im.instanceMatrix.count;
    const count = Math.max(0, Math.min(capacity, im.count | 0));
    const matChanged = im.instanceMatrix.version !== b.instMatVersion;
    const colChanged = im.instanceColor ? im.instanceColor.version !== b.instColVersion : false;
    const udCustom = im.userData?.instanceCustomData as { version?: number; array?: Float32Array } | undefined;
    const customChanged = udCustom?.array ? (udCustom.version ?? 0) !== b.instCustomVersion : false;

    if (!matChanged && !colChanged && !customChanged && count === b.instCount) return;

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
    const cust =
      customChanged && udCustom?.array && udCustom.array.length === capacity * 4
        ? udCustom.array
        : null;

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
  ): { desc: ObjectDesc; kindKey: string; ownGeo: BoundGeometry | null; lightKey: string; cameraKey: string } {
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

    // 2. `THREE.InstancedMesh`
    if ((obj as THREE.InstancedMesh).isInstancedMesh) {
      const im = obj as THREE.InstancedMesh;
      const mats = this.syncObjectMaterials(im.material, im.geometry, stats);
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

    // 3. `THREE.Mesh` & `THREE.SkinnedMesh`
    if ((obj as THREE.Mesh).isMesh) {
      const mesh = obj as THREE.Mesh;
      const mats = this.syncObjectMaterials(mesh.material, mesh.geometry, stats);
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

    // 4. `THREE.Points`
    if ((obj as THREE.Points).isPoints) {
      const pts = obj as THREE.Points;
      const pMat = (Array.isArray(pts.material) ? pts.material[0] : pts.material) as THREE.PointsMaterial | undefined;
      const halfSize = Math.max(1e-4, ((pMat?.size ?? 0.05) * this.pointSizeScale) * 0.5);
      const matId = pMat ? this.syncMaterial(pMat, Boolean(pts.geometry.getAttribute("color")), stats) : this.getUnlitWhiteMaterial();
      const ownGeo = this.syncPointsOrLineGeometry(
        pts.geometry,
        `pts:${halfSize.toFixed(5)}`,
        existing?.ownGeo ?? null,
        () => extractPointsGeometry(pts.geometry, halfSize),
        stats,
      );
      if (ownGeo) {
        const desc: ObjectDesc = {
          ...base,
          castShadow: obj.castShadow === true,
          kind: "mesh",
          geometry: ownGeo.id,
          material: matId,
          ...(ownGeo.posVersion >= 0 && this.isDynamicGeometry(pts.geometry) ? { dynamicGeometry: true } : {}),
        };
        const kindKey = `points:${ownGeo.id}:${matId}:${desc.castShadow}`;
        return { desc, kindKey, ownGeo, lightKey: "", cameraKey: "" };
      }
    }

    // 5. `THREE.Line` / `THREE.LineSegments` / `THREE.LineLoop`
    if ((obj as THREE.Line).isLine) {
      const line = obj as THREE.Line;
      const lMat = (Array.isArray(line.material) ? line.material[0] : line.material) as THREE.LineBasicMaterial | undefined;
      const halfWidth = Math.max(1e-4, this.lineThickness * (lMat?.linewidth ?? 1) * 0.5);
      const matId = lMat ? this.syncMaterial(lMat, Boolean(line.geometry.getAttribute("color")), stats) : this.getUnlitWhiteMaterial();
      const ownGeo = this.syncPointsOrLineGeometry(
        line.geometry,
        `line:${halfWidth.toFixed(5)}:${(line as THREE.LineSegments).isLineSegments ? "seg" : (line as THREE.LineLoop).isLineLoop ? "loop" : "strip"}`,
        existing?.ownGeo ?? null,
        () => extractLineGeometry(line, halfWidth),
        stats,
      );
      if (ownGeo) {
        const desc: ObjectDesc = {
          ...base,
          castShadow: obj.castShadow === true,
          kind: "mesh",
          geometry: ownGeo.id,
          material: matId,
          ...(this.isDynamicGeometry(line.geometry) ? { dynamicGeometry: true } : {}),
        };
        const kindKey = `line:${ownGeo.id}:${matId}:${desc.castShadow}`;
        return { desc, kindKey, ownGeo, lightKey: "", cameraKey: "" };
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

  private syncPointsOrLineGeometry(
    g: THREE.BufferGeometry,
    tag: string,
    prev: BoundGeometry | null,
    build: () => ReturnType<typeof extractPointsGeometry>,
    stats: SyncStats,
  ): BoundGeometry | null {
    const pos = g.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (!pos || pos.count === 0) return null;
    const col = g.getAttribute("color") as THREE.BufferAttribute | undefined;
    const idx = g.getIndex();
    const posV = pos.version;
    const colV = col?.version ?? -1;
    const idxV = idx?.version ?? -1;

    if (
      prev &&
      prev.deformSig === tag &&
      prev.posVersion === posV &&
      prev.colVersion === colV &&
      prev.idxVersion === idxV
    ) {
      return prev;
    }

    const extracted = build();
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
      colVersion: colV,
      idxVersion: idxV,
      drawStart: g.drawRange.start,
      drawCount: g.drawRange.count,
      deformSig: tag,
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

  private syncObjectMaterials(
    material: THREE.Material | THREE.Material[] | undefined,
    geometry: THREE.BufferGeometry,
    stats: SyncStats,
  ): number[] {
    if (!material) return [this.getDefaultMaterial()];
    const hasGeoColors = Boolean(geometry.getAttribute("color"));
    if (Array.isArray(material)) {
      if (material.length === 0) return [this.getDefaultMaterial()];
      const list = geometry.groups.length > 0 ? material : material.slice(0, 1);
      return list.map((m) => (m ? this.syncMaterial(m, hasGeoColors, stats) : this.getDefaultMaterial()));
    }
    return [this.syncMaterial(material, hasGeoColors, stats)];
  }

  private syncMaterial(mat: THREE.Material, geometryHasVertexColors: boolean, stats: SyncStats): number {
    const useVertexColors = Boolean(mat.vertexColors && geometryHasVertexColors);
    const cacheKey = `${mat.uuid}:${useVertexColors ? 1 : 0}`;
    const existing = this.materials.get(cacheKey);

    const std = mat as THREE.MeshPhysicalMaterial;
    const phong = mat as THREE.MeshPhongMaterial;
    const basic = mat as THREE.MeshBasicMaterial;
    const isUnlit =
      basic.isMeshBasicMaterial === true ||
      (mat as THREE.PointsMaterial).isPointsMaterial === true ||
      (mat as THREE.LineBasicMaterial).isLineBasicMaterial === true;

    const color: Vec3 = std.color ? colorToVec3(std.color) : [1, 1, 1];
    const emissive: Vec3 = std.emissive ? colorToVec3(std.emissive) : [0, 0, 0];
    const emissiveIntensity = typeof std.emissiveIntensity === "number" ? std.emissiveIntensity : 1;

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
    const alphaTest = typeof mat.alphaTest === "number" ? mat.alphaTest : 0;
    const doubleSided = mat.side === THREE.DoubleSide || mat.side === THREE.BackSide || isUnlit;
    const normalScale: Vec2 = std.normalScale ? [std.normalScale.x, std.normalScale.y] : [1, 1];

    // Synchronize referenced textures first (picks up dynamic CanvasTexture / DataTexture `.version` updates too)
    const mapId = this.textures.syncTexture(std.map ?? null, true)?.id;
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

    // Optional attached ThreeRT WGSL `MaterialFunction`
    const attachedShader = mat.userData?.[MATERIAL_SHADER_KEY] as AttachedMaterialShader | undefined;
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
      ...(isUnlit ? { unlit: true } : {}),
      ...(useVertexColors ? { vertexColors: true } : {}),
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
      const bias = Math.log2(Math.max(1e-4, this.toneMappingExposure));
      exposure = { mode: "auto", compensation: bias, minEv100: -6, maxEv100: 15 };
    } else {
      // Three.js `toneMappingExposure` scales linear radiance by `toneMappingExposure`;
      // ThreeRT manual `ev100` scales linear radiance by `2^(-ev100)` -> `ev100 = -log2(toneMappingExposure)`.
      const ev100 = -Math.log2(Math.max(1e-4, this.toneMappingExposure));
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

export { ThreeRTRenderer as PathTracingRenderer };
