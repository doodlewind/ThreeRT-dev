// Shared Three.js r188 native scene-graph renderer for ThreeRT console backends.
// Translates authentic Three.js Scene/Camera/Mesh/InstancedMesh/Points/Line/Light/Material graphs
// into zero-copy TypedArray calls over globalThis.__rsx3d (PS3 RSX NV40) or globalThis.__gxm3d (PS Vita GXM).
import * as THREE from "three";
import {
  getNativeBridge,
  type ConsoleBloomConfig,
  type ConsoleComputeStats,
  type ConsoleMirrorConfig,
  type ConsoleNativeStats,
  type ConsoleSceneCamera,
  type ConsoleSceneInfo,
  type ConsoleSkyConfig,
  type RSXBloomConfig,
  type RSXMirrorConfig,
  type RSXSkyConfig,
  type Rsx3dNativeStats,
  type Rsx3dSceneCamera,
  type Rsx3dSceneInfo,
  type RsxSpuStats,
  type ThreeNativeBridge,
} from "./bridge.ts";

export type {
  ConsoleBloomConfig,
  ConsoleComputeStats,
  ConsoleMirrorConfig,
  ConsoleNativeStats,
  ConsoleSceneCamera,
  ConsoleSceneInfo,
  ConsoleSkyConfig,
  RSXBloomConfig,
  RSXMirrorConfig,
  RSXSkyConfig,
  Rsx3dNativeStats,
  Rsx3dSceneCamera,
  Rsx3dSceneInfo,
  RsxSpuStats,
  ThreeNativeBridge,
};

const FLAG_DOUBLE_SIDED = 1 << 0;
const FLAG_BACK_SIDE    = 1 << 1;
const FLAG_TRANSPARENT  = 1 << 2;
const FLAG_ADDITIVE     = 1 << 3;
const FLAG_WIREFRAME    = 1 << 4;
const FLAG_DEPTH_WRITE  = 1 << 5;
const FLAG_DEPTH_TEST   = 1 << 6;
const FLAG_REFLECTABLE  = 1 << 7;
const FLAG_UNLIT        = 1 << 8;
const FLAG_NORMAL_VIS   = 1 << 9;
const FLAG_POINT_SPRITE = 1 << 10;
const FLAG_EARTH        = 1 << 11;
const FLAG_ATMO         = 1 << 12;
const FLAG_LINE_LOOP    = 1 << 13;
/* VideoCore IV reads these; the other backends leave them alone. */
const FLAG_UNCULLED     = 1 << 14;
const FLAG_CASTS        = 1 << 15;
const FLAG_RECEIVES     = 1 << 16;

const PRIM_TRIANGLES  = 0;
const PRIM_POINTS     = 1;
const PRIM_LINES      = 2;
const PRIM_LINE_STRIP = 3;

interface CachedGeometry {
  id: number;
  posVersion: number;
  colVersion: number;
  vertCount: number;
  scratch: Float32Array | null;
  external?: boolean;
}

interface CachedTexture {
  id: number;
  version: number;
}

interface RenderItem {
  object: THREE.Object3D;
  material: THREE.Material;
  distSq: number;
  transparent: boolean;
}

/** What an app's node material gives to one draw. */
export interface ConsoleNodeBinding {
  readonly digest: string;
  readonly values: Float32Array;
  readonly textures: readonly { readonly texture: THREE.Texture; readonly normal: boolean }[];
  /** Whether the nodes give this result: `color`, `opacity`, `normal`... */
  has(result: string): boolean;
  /** The nodes move vertices. */
  readonly moves: boolean;
}
/** Node materials, for a backend that has programs for them. */
export interface ConsoleNodeMaterials {
  begin(scene: THREE.Scene, camera: THREE.Camera): void;
  bind(material: THREE.Material, object: THREE.Object3D): ConsoleNodeBinding | null;
}

export class ConsoleRenderer {
  public toneMappingExposure = 1.0;
  public autoClear = true;
  public wireframeOverride = false;
  public envMapIntensityScale = 1.0;
  public mirrorEnabled = true;
  public bloomEnabled = true;
  /** Set by an app that uses `NodeMaterial`s of its own. */
  public nodeMaterials: ConsoleNodeMaterials | null = null;

  public readonly info = {
    render: { calls: 0, triangles: 0, points: 0, lines: 0 },
    memory: { geometries: 0, textures: 0 },
  };

  private readonly native: ThreeNativeBridge | null;
  private clearColor = new THREE.Color(0x080c16);
  private clearAlpha = 1.0;
  private skyConfig: ConsoleSkyConfig | null = null;
  private mirrorConfig: ConsoleMirrorConfig | null = null;
  private bloomConfig: ConsoleBloomConfig | null = null;

  private readonly geoCache = new Map<string, CachedGeometry>();
  private readonly texCache = new Map<string, CachedTexture>();

  /* Scratch buffers & Three.js math objects reused every frame (zero GC churn). */
  private readonly viewProj = new THREE.Matrix4();
  private readonly shadowProj = new THREE.Matrix4();
  private readonly camPos = new THREE.Vector3();
  private readonly camRight = new THREE.Vector3();
  private readonly camUp = new THREE.Vector3();
  private readonly camFwd = new THREE.Vector3();
  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpCol = new THREE.Color();

  private readonly camBuf = new Float32Array(32);
  private readonly lightBuf = new Float32Array(36);
  private readonly skyBuf = new Float32Array(15);
  private readonly meshBuf = new Float32Array(30);
  /** The material, then the mesh's own place, which only VideoCore IV reads. */
  private readonly instBuf = new Float32Array(30);
  private readonly unlitBuf = new Float32Array(22);
  private readonly mirrorBuf = new Float32Array(28);
  private readonly shadowBuf = new Float32Array(17);
  private readonly bindBuf = new Float32Array(32);
  private readonly nodeTexBuf = new Float32Array(16);

  private readonly opaqueList: RenderItem[] = [];
  private readonly transparentList: RenderItem[] = [];
  private readonly unlitList: RenderItem[] = [];

  constructor() {
    this.native = getNativeBridge();
  }

  public get isHardwareRSX(): boolean {
    return this.native !== null;
  }

  public get isHardwareGXM(): boolean {
    return typeof globalThis.__gxm3d !== "undefined";
  }

  public get isHardwarePICA(): boolean {
    return typeof globalThis.__pica3d !== "undefined";
  }

  public get isHardwareVC4(): boolean {
    return typeof globalThis.__v3d3d !== "undefined";
  }

  public getRightStick(): [number, number] {
    const arr = this.native?.getRightStick?.();
    if (!arr || arr.length < 2) return [0, 0];
    return [arr[0]!, arr[1]!];
  }

  public pollControl(): string | null {
    return this.native?.getControl?.() ?? null;
  }

  public nowMs(): number {
    return this.native ? this.native.nowMs() : Date.now();
  }

  public setClearColor(color: THREE.ColorRepresentation, alpha = 1.0): void {
    this.clearColor.set(color);
    this.clearAlpha = alpha;
  }

  public setSky(config: RSXSkyConfig | null): void {
    this.skyConfig = config;
  }

  public setMirror(config: RSXMirrorConfig | null): void {
    this.mirrorConfig = config;
  }

  public setBloom(config: RSXBloomConfig | null): void {
    this.bloomConfig = config;
  }

  /** Allocate an RSX VRAM dynamic geometry driven directly by the 6 Cell SPUs (zero JS copy). */
  public createSpuGeometry(geometry: THREE.BufferGeometry, maxVerts: number): number {
    if (!this.native) return 0;
    const existing = this.geoCache.get(geometry.uuid);
    if (existing) return existing.id;
    const id = this.native.createDynamicGeometry(maxVerts);
    if (id > 0) {
      this.geoCache.set(geometry.uuid, {
        id,
        posVersion: -1,
        colVersion: -1,
        vertCount: maxVerts,
        scratch: null,
        external: true,
      });
    }
    return id;
  }

  public spuMarchingCubes(
    geoId: number,
    gridN: number,
    boundsHalf: number,
    isoLevel: number,
    time: number,
    colorMode: number,
    balls: Float32Array,
  ): number {
    return this.native
      ? this.native.spuMarchingCubes(geoId, gridN, boundsHalf, isoLevel, time, colorMode, balls)
      : 0;
  }

  public spuInitParticles(count: number, innerR: number, outerR: number): boolean {
    return this.native ? this.native.spuInitParticles(count, innerR, outerR) : false;
  }

  public spuStepParticles(
    geoId: number,
    count: number,
    time: number,
    curlAmp: number,
    swirlSpeed: number,
  ): number {
    return this.native
      ? this.native.spuStepParticles(geoId, count, time, curlAmp, swirlSpeed)
      : 0;
  }

  public getSpuStats(): RsxSpuStats {
    if (!this.native) {
      return { activeSpus: 0, lastMs: 0, lastVerts: 0, totalDispatches: 0 };
    }
    return this.native.getSpuStats();
  }

  public loadScene(path: string): boolean {
    return this.native ? this.native.loadScene(path) : false;
  }

  public unloadScene(): void {
    this.native?.unloadScene();
  }

  public setSceneOpts(
    drawScene: boolean,
    giEnabled: boolean,
    frustumCull: boolean,
    exposureScale = 1.0,
    emissiveScale = 1.0,
    render720p = true,
  ): void {
    this.native?.setSceneOpts(drawScene, giEnabled, frustumCull, exposureScale, emissiveScale, render720p);
  }

  public getSceneInfo(): Rsx3dSceneInfo {
    if (!this.native) {
      return {
        loaded: false, numTextures: 0, numBatches: 0, numVerts: 0, numIndices: 0,
        vramBytes: 0, loadMs: 0, exposure: 1, bloomThreshold: 0.6, bloomIntensity: 0.6,
        bloomEnabled: true, cameras: [],
      };
    }
    return this.native.getSceneInfo();
  }

  public getNativeStats(): Rsx3dNativeStats {
    if (!this.native) {
      return {
        drawCalls: 0, triangles: 0, points: 0, lines: 0,
        geometries: 0, textures: 0, vramBytes: 0,
        tvWidth: 1920, tvHeight: 1080, renderMs: 0,
      };
    }
    return this.native.getStats();
  }

  public disposeGeometry(geometry: THREE.BufferGeometry): void {
    const entry = this.geoCache.get(geometry.uuid);
    if (entry) {
      this.native?.disposeGeometry(entry.id);
      this.geoCache.delete(geometry.uuid);
    }
  }

  public disposeTexture(texture: THREE.Texture): void {
    const entry = this.texCache.get(texture.uuid);
    if (entry) {
      this.native?.disposeTexture(entry.id);
      this.texCache.delete(texture.uuid);
    }
  }

  public dispose(): void {
    if (this.native) {
      for (const entry of this.geoCache.values()) this.native.disposeGeometry(entry.id);
      for (const entry of this.texCache.values()) this.native.disposeTexture(entry.id);
    }
    this.geoCache.clear();
    this.texCache.clear();
  }

  private packGeometry(geometry: THREE.BufferGeometry, dst: Float32Array): void {
    const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
    let norm = geometry.getAttribute("normal") as THREE.BufferAttribute | undefined;
    if (!norm && pos.count >= 3) {
      geometry.computeVertexNormals();
      norm = geometry.getAttribute("normal") as THREE.BufferAttribute | undefined;
    }
    const uv = geometry.getAttribute("uv") as THREE.BufferAttribute | undefined;
    const col = geometry.getAttribute("color") as THREE.BufferAttribute | undefined;
    const tan = geometry.getAttribute("tangent") as THREE.BufferAttribute | undefined;

    const count = pos.count;
    const posArr = pos.array;
    const normArr = norm ? norm.array : null;
    const uvArr = uv ? uv.array : null;
    const colArr = col ? col.array : null;
    const colSize = col ? col.itemSize : 0;
    const tanArr = tan ? tan.array : null;
    const tanSize = tan ? tan.itemSize : 0;

    for (let i = 0; i < count; i++) {
      const o = i * 16;
      const p3 = i * 3;
      dst[o + 0] = posArr[p3]!;
      dst[o + 1] = posArr[p3 + 1]!;
      dst[o + 2] = posArr[p3 + 2]!;

      if (normArr) {
        dst[o + 3] = normArr[p3]!;
        dst[o + 4] = normArr[p3 + 1]!;
        dst[o + 5] = normArr[p3 + 2]!;
      } else {
        dst[o + 3] = 0;
        dst[o + 4] = 1;
        dst[o + 5] = 0;
      }

      if (uvArr) {
        const u2 = i * 2;
        dst[o + 6] = uvArr[u2]!;
        dst[o + 7] = uvArr[u2 + 1]!;
      } else {
        dst[o + 6] = 0;
        dst[o + 7] = 0;
      }

      if (colArr) {
        const cOff = i * colSize;
        dst[o + 8] = colArr[cOff]!;
        dst[o + 9] = colArr[cOff + 1]!;
        dst[o + 10] = colArr[cOff + 2]!;
        dst[o + 11] = colSize >= 4 ? colArr[cOff + 3]! : 1.0;
      } else {
        dst[o + 8] = 1;
        dst[o + 9] = 1;
        dst[o + 10] = 1;
        dst[o + 11] = 1;
      }

      if (tanArr && tanSize >= 3) {
        const tOff = i * tanSize;
        dst[o + 12] = tanArr[tOff]!;
        dst[o + 13] = tanArr[tOff + 1]!;
        dst[o + 14] = tanArr[tOff + 2]!;
        dst[o + 15] = tanSize >= 4 ? tanArr[tOff + 3]! : 1.0;
      } else {
        dst[o + 12] = 1;
        dst[o + 13] = 0;
        dst[o + 14] = 0;
        dst[o + 15] = 1;
      }
    }
  }

  /** A skinned mesh has a geometry of its own, which its bones move. */
  private ensureSkin(mesh: THREE.SkinnedMesh): number {
    const native = this.native;
    const { skinIndex, skinWeight, position } = mesh.geometry.attributes as Record<string, THREE.BufferAttribute | undefined>;
    if (!native?.setSkin || !native.setBones || !skinIndex || !skinWeight || !position || !mesh.skeleton) return this.ensureGeometry(mesh.geometry);
    let id = this.geoCache.get(mesh.uuid)?.id;
    if (id === undefined) {
      const interleaved = new Float32Array(position.count * 16);
      this.packGeometry(mesh.geometry, interleaved);
      const index = mesh.geometry.getIndex();
      id = native.createGeometry(interleaved, position.count, index ? new Uint32Array(index.array) : null);
      const joints = new Uint16Array(position.count * 4), weights = new Float32Array(position.count * 4);
      for (let i = 0; i < position.count; i++) for (let k = 0; k < 4; k++) {
        joints[i * 4 + k] = skinIndex.getComponent(i, k);
        weights[i * 4 + k] = skinWeight.getComponent(i, k);
      }
      native.setSkin(id, joints, weights);
      this.geoCache.set(mesh.uuid, { id, posVersion: 0, colVersion: 0, vertCount: position.count, scratch: null, external: true });
    }
    mesh.skeleton.update();
    this.bindBuf.set(mesh.bindMatrix.elements, 0);
    this.bindBuf.set(mesh.bindMatrixInverse.elements, 16);
    if (mesh.skeleton.boneMatrices) native.setBones(id, mesh.skeleton.boneMatrices as Float32Array, this.bindBuf);
    return id;
  }

  private ensureGeometry(geometry: THREE.BufferGeometry): number {
    if (!this.native) return 0;
    const cached = this.geoCache.get(geometry.uuid);
    if (cached?.external) return cached.id;

    const pos = geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (!pos || pos.count === 0) return 0;
    const col = geometry.getAttribute("color") as THREE.BufferAttribute | undefined;
    const posVer = pos.version;
    const colVer = col ? col.version : 0;

    if (cached) {
      if (cached.posVersion !== posVer || cached.colVersion !== colVer) {
        const buf =
          cached.scratch && cached.scratch.length >= pos.count * 16
            ? cached.scratch
            : new Float32Array(pos.count * 16);
        this.packGeometry(geometry, buf);
        this.native.updateGeometry(cached.id, buf, pos.count);
        cached.posVersion = posVer;
        cached.colVersion = colVer;
        cached.vertCount = pos.count;
        cached.scratch = buf;
      }
      return cached.id;
    }

    const interleaved = new Float32Array(pos.count * 16);
    this.packGeometry(geometry, interleaved);

    let indices: Uint16Array | Uint32Array | null = null;
    const idxAttr = geometry.getIndex();
    if (idxAttr && idxAttr.count > 0) {
      if (idxAttr.array instanceof Uint16Array || idxAttr.array instanceof Uint32Array) {
        indices = idxAttr.array;
      } else {
        indices = new Uint32Array(idxAttr.array);
      }
    }

    const id = this.native.createGeometry(interleaved, pos.count, indices);
    if (id > 0) {
      this.geoCache.set(geometry.uuid, {
        id,
        posVersion: posVer,
        colVersion: colVer,
        vertCount: pos.count,
        scratch: null,
      });
    }
    return id;
  }

  private ensureTexture(texture: THREE.Texture | null | undefined): number {
    if (!this.native || !texture) return 0;
    const cached = this.texCache.get(texture.uuid);
    if (cached && cached.version === texture.version) return cached.id;

    const img = texture.image as
      | { data?: Uint8Array | Uint8ClampedArray; width?: number; height?: number }
      | undefined;
    if (!img || !img.data || !img.width || !img.height) return 0;

    const rgba =
      img.data instanceof Uint8Array
        ? img.data
        : new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);

    if (cached) {
      this.native.disposeTexture(cached.id);
    }

    const repeat =
      texture.wrapS === THREE.RepeatWrapping || texture.wrapT === THREE.RepeatWrapping;
    const linear = texture.magFilter !== THREE.NearestFilter;
    const id = this.native.createTexture(rgba, img.width, img.height, repeat, linear);
    if (id > 0) {
      this.texCache.set(texture.uuid, { id, version: texture.version });
    }
    return id;
  }

  private extractMaterialParams(
    material: THREE.Material,
    object: THREE.Object3D,
    outColor: Float32Array,
    outOffset: number,
    nodes: ConsoleNodeBinding | null = null,
  ): { texId: number; mrTexId: number; emTexId: number; nrmTexId: number; flags: number } {
    const m = material as THREE.MeshPhysicalMaterial &
      THREE.MeshPhongMaterial &
      THREE.MeshBasicMaterial &
      THREE.MeshNormalMaterial;

    let r = 1, g = 1, b = 1;
    const whole = nodes?.has("fragment") ?? false;
    const colored = whole || (nodes?.has("color") ?? false);
    if (m.color && !colored) {
      r = m.color.r;
      g = m.color.g;
      b = m.color.b;
    }
    const opacity = typeof m.opacity === "number" ? m.opacity : 1.0;

    let er = 0, eg = 0, eb = 0;
    if (m.emissive && !whole && !nodes?.has("emissive")) {
      const ei = typeof m.emissiveIntensity === "number" ? m.emissiveIntensity : 1.0;
      er = m.emissive.r * ei;
      eg = m.emissive.g * ei;
      eb = m.emissive.b * ei;
    }

    let roughness = 0.5;
    let metalness = 0.0;
    let envInt = 1.0;
    let unlit = false;
    let normalVis = false;

    /* A node material is of the same kind under another name. */
    const kind = material as unknown as Record<string, unknown>;
    const is = (name: string): boolean => kind[`isMesh${name}Material`] === true || kind[`isMesh${name}NodeMaterial`] === true;
    if (is("Normal")) {
      normalVis = true;
    } else if (is("Basic") || whole) {
      unlit = true;
    } else if (is("Standard")) {
      roughness = typeof m.roughness === "number" ? m.roughness : 0.5;
      metalness = typeof m.metalness === "number" ? m.metalness : 0.0;
      envInt = typeof m.envMapIntensity === "number" ? m.envMapIntensity : 1.0;
      if (is("Physical") && m.clearcoat) {
        roughness = Math.max(0.06, roughness * (1.0 - m.clearcoat * 0.45));
        envInt *= 1.0 + m.clearcoat * 0.45;
      }
    } else if (is("Phong")) {
      const shine = typeof m.shininess === "number" ? m.shininess : 30;
      roughness = Math.max(0.08, Math.min(0.92, Math.sqrt(2.0 / (shine + 2.0))));
      metalness = 0.15;
      envInt = 0.65;
    } else if (is("Lambert")) {
      roughness = 0.92;
      metalness = 0.0;
      envInt = 0.15;
    }

    envInt *= this.envMapIntensityScale;

    let texId = 0;
    let mrTexId = 0;
    let emTexId = 0;
    let nrmTexId = 0;
    let repX = 1, repY = 1, offX = 0, offY = 0;
    if (m.map && !colored) {
      texId = this.ensureTexture(m.map);
      repX = m.map.repeat.x;
      repY = m.map.repeat.y;
      offX = m.map.offset.x;
      offY = m.map.offset.y;
    }
    const mrMap = m.metalnessMap || m.roughnessMap;
    if (mrMap && !whole && !(nodes?.has("roughness") && nodes.has("metalness"))) mrTexId = this.ensureTexture(mrMap);
    if (m.emissiveMap && !whole && !nodes?.has("emissive")) emTexId = this.ensureTexture(m.emissiveMap);
    if (m.normalMap && !whole && !nodes?.has("normal")) nrmTexId = this.ensureTexture(m.normalMap);

    outColor[outOffset + 0] = r;
    outColor[outOffset + 1] = g;
    outColor[outOffset + 2] = b;
    outColor[outOffset + 3] = whole || nodes?.has("opacity") ? 1 : opacity;
    outColor[outOffset + 4] = er;
    outColor[outOffset + 5] = eg;
    outColor[outOffset + 6] = eb;
    outColor[outOffset + 7] = roughness;
    outColor[outOffset + 8] = metalness;
    outColor[outOffset + 9] = envInt;
    outColor[outOffset + 10] = repX;
    outColor[outOffset + 11] = repY;
    outColor[outOffset + 12] = offX;
    outColor[outOffset + 13] = offY;

    let flags = 0;
    if (material.side === THREE.DoubleSide) flags |= FLAG_DOUBLE_SIDED;
    else if (material.side === THREE.BackSide) flags |= FLAG_BACK_SIDE;
    if (material.transparent || opacity < 0.999) flags |= FLAG_TRANSPARENT;
    if (material.blending === THREE.AdditiveBlending) flags |= FLAG_ADDITIVE;
    if (m.wireframe || this.wireframeOverride) flags |= FLAG_WIREFRAME;
    if (material.depthWrite) flags |= FLAG_DEPTH_WRITE;
    if (material.depthTest) flags |= FLAG_DEPTH_TEST;
    if (object.userData?.rsxReflectable !== false) flags |= FLAG_REFLECTABLE;
    if (unlit) flags |= FLAG_UNLIT;
    if (normalVis) flags |= FLAG_NORMAL_VIS;
    if (this.isHardwareVC4) {
      if (nodes?.moves || !object.frustumCulled) flags |= FLAG_UNCULLED;
      if (object.castShadow) flags |= FLAG_CASTS;
      if (object.receiveShadow) flags |= FLAG_RECEIVES;
    }
    if (object.userData?.rsxShader === "earth") flags |= FLAG_EARTH;
    else if (object.userData?.rsxShader === "atmo") flags |= FLAG_ATMO;

    return { texId, mrTexId, emTexId, nrmTexId, flags };
  }

  public render(scene: THREE.Scene, camera: THREE.Camera): void {
    const native = this.native;
    if (!native) return;

    scene.updateMatrixWorld(false);
    camera.updateMatrixWorld(false);
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();

    /* 1. Clear color (respects scene.background if it's a THREE.Color). */
    let cr = this.clearColor.r;
    let cg = this.clearColor.g;
    let cb = this.clearColor.b;
    if (scene.background instanceof THREE.Color) {
      cr = scene.background.r;
      cg = scene.background.g;
      cb = scene.background.b;
    }
    native.beginFrame(cr, cg, cb, this.clearAlpha);

    /* 2. Camera ViewProjection + basis vectors for sky dome & Fresnel/IBL. */
    this.viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.camPos.setFromMatrixPosition(camera.matrixWorld);
    camera.matrixWorld.extractBasis(this.camRight, this.camUp, this.tmpVec);
    this.camFwd.copy(this.tmpVec).negate().normalize();
    this.camRight.normalize();
    this.camUp.normalize();

    let tanHalfFov = Math.tan(THREE.MathUtils.degToRad(50) * 0.5);
    let aspect = 16 / 9;
    if ((camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
      const pc = camera as THREE.PerspectiveCamera;
      tanHalfFov = Math.tan(THREE.MathUtils.degToRad(pc.fov) * 0.5);
      aspect = pc.aspect;
    }

    this.camBuf.set(this.viewProj.elements, 0);
    this.camBuf[16] = this.camPos.x;
    this.camBuf[17] = this.camPos.y;
    this.camBuf[18] = this.camPos.z;
    this.camBuf[19] = this.camRight.x;
    this.camBuf[20] = this.camRight.y;
    this.camBuf[21] = this.camRight.z;
    this.camBuf[22] = this.camUp.x;
    this.camBuf[23] = this.camUp.y;
    this.camBuf[24] = this.camUp.z;
    this.camBuf[25] = this.camFwd.x;
    this.camBuf[26] = this.camFwd.y;
    this.camBuf[27] = this.camFwd.z;
    this.camBuf[28] = tanHalfFov;
    this.camBuf[29] = aspect;
    this.camBuf[30] = this.toneMappingExposure;
    native.setCamera(this.camBuf);

    this.nodeMaterials?.begin(scene, camera);

    /* 3. Extract lights, meshes, instanced meshes, points & lines from scene graph. */
    let dirDirX = 0.55, dirDirY = 0.72, dirDirZ = 0.42;
    let dirColR = 0, dirColG = 0, dirColB = 0;
    let bestDirScore = -1;
    let sun = null as THREE.DirectionalLight | null;
    let ptCount = 0;
    let hemiSkyR = 0.08, hemiSkyG = 0.10, hemiSkyB = 0.14;
    let hemiGndR = 0.04, hemiGndG = 0.04, hemiGndB = 0.06;

    this.lightBuf.fill(0);
    this.opaqueList.length = 0;
    this.transparentList.length = 0;
    this.unlitList.length = 0;

    const mirrorMesh =
      this.mirrorEnabled && this.mirrorConfig?.enabled ? this.mirrorConfig.mesh : null;

    scene.traverse((obj) => {
      if (!obj.visible) return;
      if (obj === mirrorMesh) return;

      if ((obj as THREE.DirectionalLight).isDirectionalLight) {
        const dl = obj as THREE.DirectionalLight;
        const score = dl.intensity * (dl.color.r + dl.color.g + dl.color.b);
        if (score > bestDirScore) {
          bestDirScore = score;
          sun = dl;
          this.tmpVec.setFromMatrixPosition(dl.matrixWorld);
          if (dl.target) {
            dl.target.updateMatrixWorld(false);
            const tx = dl.target.matrixWorld.elements[12]!;
            const ty = dl.target.matrixWorld.elements[13]!;
            const tz = dl.target.matrixWorld.elements[14]!;
            this.tmpVec.x -= tx;
            this.tmpVec.y -= ty;
            this.tmpVec.z -= tz;
          }
          if (this.tmpVec.lengthSq() > 1e-6) this.tmpVec.normalize();
          else this.tmpVec.set(0.55, 0.72, 0.42);
          dirDirX = this.tmpVec.x;
          dirDirY = this.tmpVec.y;
          dirDirZ = this.tmpVec.z;
          dirColR = dl.color.r * dl.intensity;
          dirColG = dl.color.g * dl.intensity;
          dirColB = dl.color.b * dl.intensity;
        }
        return;
      }

      if ((obj as THREE.PointLight).isPointLight && ptCount < 3) {
        const pl = obj as THREE.PointLight;
        this.tmpVec.setFromMatrixPosition(pl.matrixWorld);
        const dist = pl.distance > 0 ? pl.distance : 18.0;
        const invRangeSq = 1.0 / Math.max(0.25, (dist * 0.35) * (dist * 0.35));
        const base = 6 + ptCount * 8;
        this.lightBuf[base + 0] = this.tmpVec.x;
        this.lightBuf[base + 1] = this.tmpVec.y;
        this.lightBuf[base + 2] = this.tmpVec.z;
        this.lightBuf[base + 3] = invRangeSq;
        this.lightBuf[base + 4] = pl.color.r * pl.intensity;
        this.lightBuf[base + 5] = pl.color.g * pl.intensity;
        this.lightBuf[base + 6] = pl.color.b * pl.intensity;
        this.lightBuf[base + 7] = 0;
        ptCount++;
        return;
      }

      if ((obj as THREE.HemisphereLight).isHemisphereLight) {
        const hl = obj as THREE.HemisphereLight;
        hemiSkyR += hl.color.r * hl.intensity;
        hemiSkyG += hl.color.g * hl.intensity;
        hemiSkyB += hl.color.b * hl.intensity;
        hemiGndR += hl.groundColor.r * hl.intensity;
        hemiGndG += hl.groundColor.g * hl.intensity;
        hemiGndB += hl.groundColor.b * hl.intensity;
        return;
      }

      if ((obj as THREE.AmbientLight).isAmbientLight) {
        const al = obj as THREE.AmbientLight;
        hemiSkyR += al.color.r * al.intensity;
        hemiSkyG += al.color.g * al.intensity;
        hemiSkyB += al.color.b * al.intensity;
        hemiGndR += al.color.r * al.intensity;
        hemiGndG += al.color.g * al.intensity;
        hemiGndB += al.color.b * al.intensity;
        return;
      }

      if ((obj as THREE.Points).isPoints || (obj as THREE.Line).isLine) {
        const rawMat = (obj as THREE.Points).material;
        const mat = Array.isArray(rawMat) ? rawMat[0] : rawMat;
        if (mat && mat.visible) {
          this.unlitList.push({ object: obj, material: mat, distSq: 0, transparent: true });
        }
        return;
      }

      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        const mat = Array.isArray(mesh.material) ? mesh.material[0]! : mesh.material;
        if (!mat || !mat.visible) return;
        const isTrans =
          mat.transparent ||
          (typeof mat.opacity === "number" && mat.opacity < 0.999) ||
          mat.blending === THREE.AdditiveBlending;
        this.tmpVec.setFromMatrixPosition(mesh.matrixWorld);
        const distSq = this.tmpVec.distanceToSquared(this.camPos);
        const item: RenderItem = { object: mesh, material: mat, distSq, transparent: isTrans };
        if (isTrans) this.transparentList.push(item);
        else this.opaqueList.push(item);
      }
    });

    this.lightBuf[0] = dirDirX;
    this.lightBuf[1] = dirDirY;
    this.lightBuf[2] = dirDirZ;
    this.lightBuf[3] = dirColR;
    this.lightBuf[4] = dirColG;
    this.lightBuf[5] = dirColB;
    this.lightBuf[30] = hemiSkyR;
    this.lightBuf[31] = hemiSkyG;
    this.lightBuf[32] = hemiSkyB;
    this.lightBuf[33] = hemiGndR;
    this.lightBuf[34] = hemiGndG;
    this.lightBuf[35] = hemiGndB;
    native.setLights(this.lightBuf);
    if (native.setShadow) {
      if (sun?.castShadow) {
        const { shadow } = sun, view = shadow.camera as THREE.OrthographicCamera;
        shadow.updateMatrices(sun);
        this.shadowProj.multiplyMatrices(view.projectionMatrix, view.matrixWorldInverse);
        this.shadowBuf.set(this.shadowProj.elements, 0);
        this.shadowBuf[16] = (view.right - view.left) / view.zoom;
        native.setShadow(this.shadowBuf);
      } else {
        native.setShadow();
      }
    }

    /* 4. Atmospheric Sky Dome & Fog & Environment Map. */
    if (this.skyConfig && this.skyConfig.enabled) {
      this.tmpCol.set(this.skyConfig.zenith);
      this.skyBuf[0] = this.tmpCol.r; this.skyBuf[1] = this.tmpCol.g; this.skyBuf[2] = this.tmpCol.b;
      this.tmpCol.set(this.skyConfig.horizon);
      this.skyBuf[3] = this.tmpCol.r; this.skyBuf[4] = this.tmpCol.g; this.skyBuf[5] = this.tmpCol.b;
      this.tmpCol.set(this.skyConfig.ground);
      this.skyBuf[6] = this.tmpCol.r; this.skyBuf[7] = this.tmpCol.g; this.skyBuf[8] = this.tmpCol.b;
      if (this.skyConfig.sunDirection) {
        this.tmpVec.copy(this.skyConfig.sunDirection).normalize();
        this.skyBuf[9] = this.tmpVec.x; this.skyBuf[10] = this.tmpVec.y; this.skyBuf[11] = this.tmpVec.z;
      } else {
        this.skyBuf[9] = dirDirX; this.skyBuf[10] = dirDirY; this.skyBuf[11] = dirDirZ;
      }
      this.tmpCol.set(this.skyConfig.sunColor ?? 0xfff0d4);
      this.skyBuf[12] = this.tmpCol.r; this.skyBuf[13] = this.tmpCol.g; this.skyBuf[14] = this.tmpCol.b;
      native.setSky(true, this.skyBuf);
    } else {
      native.setSky(false);
    }

    if (scene.fog) {
      if ((scene.fog as THREE.FogExp2).isFogExp2) {
        const f = scene.fog as THREE.FogExp2;
        native.setFog(f.color.r, f.color.g, f.color.b, f.density * f.density);
      } else if ((scene.fog as THREE.Fog).isFog) {
        const f = scene.fog as THREE.Fog;
        const span = Math.max(1.0, f.far);
        native.setFog(f.color.r, f.color.g, f.color.b, 1.5 / (span * span));
      }
    } else {
      native.setFog(cr, cg, cb, 0);
    }

    const envId = scene.environment ? this.ensureTexture(scene.environment) : 0;
    native.setEnvironment(envId);

    const bloomOn = this.bloomEnabled && !!this.bloomConfig?.enabled;
    native.setBloom(
      bloomOn,
      this.bloomConfig ? this.bloomConfig.threshold : 0.58,
      this.bloomConfig ? this.bloomConfig.intensity : 0.55,
    );

    /* 5. Optional Hardware-Stenciled Planar Mirror Floor. */
    if (mirrorMesh && this.mirrorConfig) {
      const mGeoId = this.ensureGeometry(mirrorMesh.geometry);
      const mMat = Array.isArray(mirrorMesh.material)
        ? mirrorMesh.material[0]!
        : mirrorMesh.material;
      if (mGeoId > 0 && mMat) {
        const { texId } = this.extractMaterialParams(mMat, mirrorMesh, this.instBuf, 0);
        this.mirrorBuf.set(mirrorMesh.matrixWorld.elements, 0);
        this.mirrorBuf[16] = this.instBuf[0]!;
        this.mirrorBuf[17] = this.instBuf[1]!;
        this.mirrorBuf[18] = this.instBuf[2]!;
        this.mirrorBuf[19] = this.instBuf[3]!;
        this.mirrorBuf[20] = this.instBuf[7]!;  // roughness
        this.mirrorBuf[21] = this.instBuf[8]!;  // metalness
        this.mirrorBuf[22] = this.instBuf[9]!;  // envInt
        this.mirrorBuf[23] = 0;
        this.mirrorBuf[24] = this.instBuf[10]!;
        this.mirrorBuf[25] = this.instBuf[11]!;
        this.mirrorBuf[26] = this.instBuf[12]!;
        this.mirrorBuf[27] = this.instBuf[13]!;
        native.setMirror(
          true,
          this.mirrorConfig.planeY,
          this.mirrorConfig.reflectivity,
          mGeoId,
          texId,
          this.mirrorBuf,
        );
      } else {
        native.setMirror(false);
      }
    } else {
      native.setMirror(false);
    }

    /* 6. Submit opaque meshes (front-to-back for Early-Z on RSX!). */
    this.opaqueList.sort((a, b) => a.distSq - b.distSq);
    for (let i = 0; i < this.opaqueList.length; i++) {
      this.submitMeshItem(this.opaqueList[i]!);
    }

    /* 7. Submit transparent / additive meshes (renderOrder, then back-to-front!). */
    this.transparentList.sort(
      (a, b) => (a.object.renderOrder - b.object.renderOrder) || (b.distSq - a.distSq),
    );
    for (let i = 0; i < this.transparentList.length; i++) {
      this.submitMeshItem(this.transparentList[i]!);
    }

    /* 8. Submit Points & Lines. */
    for (let i = 0; i < this.unlitList.length; i++) {
      this.submitUnlitItem(this.unlitList[i]!);
    }

    native.endFrame();

    const st = native.getStats();
    this.info.render.calls = st.drawCalls;
    this.info.render.triangles = st.triangles;
    this.info.render.points = st.points;
    this.info.render.lines = st.lines;
    this.info.memory.geometries = st.geometries;
    this.info.memory.textures = st.textures;
  }

  private submitMeshItem(item: RenderItem): void {
    const native = this.native!;
    const mesh = item.object as THREE.Mesh;
    const geoId = (mesh as THREE.SkinnedMesh).isSkinnedMesh ? this.ensureSkin(mesh as THREE.SkinnedMesh) : this.ensureGeometry(mesh.geometry);
    if (geoId === 0) return;
    const nodes = this.bindNodes(item.material, mesh);

    if ((mesh as THREE.InstancedMesh).isInstancedMesh) {
      const im = mesh as THREE.InstancedMesh;
      if (im.count <= 0) return;
      const { texId, flags } = this.extractMaterialParams(item.material, im, this.instBuf, 0, nodes);
      const mats = im.instanceMatrix.array as Float32Array;
      const cols = im.instanceColor ? (im.instanceColor.array as Float32Array) : null;
      this.instBuf.set(im.matrixWorld.elements, 14);
      native.drawInstanced(geoId, texId, mats, cols, im.count, this.instBuf, flags);
      return;
    }

    this.meshBuf.set(mesh.matrixWorld.elements, 0);
    const { texId, mrTexId, emTexId, nrmTexId, flags } = this.extractMaterialParams(
      item.material,
      mesh,
      this.meshBuf,
      16,
      nodes,
    );
    native.drawMesh(geoId, texId, this.meshBuf, flags, mrTexId, emTexId, nrmTexId);
  }

  /** Tells the backend what the item's node material reads, if it is one. */
  private bindNodes(material: THREE.Material, object: THREE.Object3D): ConsoleNodeBinding | null {
    const native = this.native!;
    const nodes = native.setNodes ? (this.nodeMaterials?.bind(material, object) ?? null) : null;
    if (!nodes) return null;
    nodes.textures.forEach(({ texture, normal }, n) => {
      this.nodeTexBuf[n * 2] = this.ensureTexture(texture);
      this.nodeTexBuf[n * 2 + 1] = normal ? 1 : 0;
    });
    native.setNodes!(nodes.digest, nodes.values, this.nodeTexBuf.subarray(0, nodes.textures.length * 2));
    return nodes;
  }

  private submitUnlitItem(item: RenderItem): void {
    const native = this.native!;
    const obj = item.object as THREE.Points | THREE.Line;
    const geoId = this.ensureGeometry(obj.geometry);
    if (geoId === 0) return;
    const nodes = this.bindNodes(item.material, obj);

    const mat = item.material as THREE.PointsMaterial & THREE.LineBasicMaterial;
    let r = 1, g = 1, b = 1;
    if (mat.color && !nodes?.has("color") && !nodes?.has("fragment")) {
      r = mat.color.r;
      g = mat.color.g;
      b = mat.color.b;
    }
    const opacity = typeof mat.opacity === "number" && !nodes?.has("opacity") ? mat.opacity : 1.0;

    let prim = PRIM_POINTS;
    let pointSize = 4.0;
    let attenScale = 0.0;
    let flags = FLAG_DEPTH_TEST | FLAG_DOUBLE_SIDED;
    if (mat.depthWrite) flags |= FLAG_DEPTH_WRITE;
    if (nodes?.moves) flags |= FLAG_UNCULLED;
    if (mat.blending === THREE.AdditiveBlending) flags |= FLAG_ADDITIVE;
    else if (mat.transparent || opacity < 0.999) flags |= FLAG_TRANSPARENT;

    if ((obj as THREE.Points).isPoints) {
      prim = PRIM_POINTS;
      flags |= FLAG_POINT_SPRITE;
      const sz = typeof mat.size === "number" ? mat.size : 4.0;
      if (mat.sizeAttenuation !== false) {
        pointSize = Math.max(1.5, sz * 1.4);
        attenScale = sz * 28.0;
      } else {
        pointSize = sz;
        attenScale = 0.0;
      }
    } else if ((obj as THREE.LineSegments).isLineSegments) {
      prim = PRIM_LINES;
    } else {
      prim = PRIM_LINE_STRIP;
      if ((obj as THREE.LineLoop).isLineLoop) flags |= FLAG_LINE_LOOP;
    }

    this.unlitBuf.set(obj.matrixWorld.elements, 0);
    this.unlitBuf[16] = r;
    this.unlitBuf[17] = g;
    this.unlitBuf[18] = b;
    this.unlitBuf[19] = opacity;
    this.unlitBuf[20] = pointSize;
    this.unlitBuf[21] = attenScale;

    native.drawUnlit(geoId, prim, this.unlitBuf, flags);
  }
}

export { ConsoleRenderer as RSXRenderer };
