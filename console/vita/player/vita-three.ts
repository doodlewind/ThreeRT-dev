// Full Three.js r187 WebGLRenderer + WebGPURenderer + RenderPipeline hardware GXM replacement
// for PlayStation Vita (`globalThis.__gxm3d`).
//
// Zero game-name checks in this module: all scene adaptations are driven by standard Three.js
// scene-graph features (`Mesh`, `InstancedMesh`, `BatchedMesh`, `SkinnedMesh`, `Sprite`,
// `Points`, `Line`, `SkyMesh`, `NodeMaterial`, `DataArrayTexture`, `geometry.groups`) plus
// optional data-only `VitaSceneTuning` policies supplied from `console/vita/tuning/profiles.ts`.

import { beginTslEvalFrame, extractTslMaterial, type ExtractedTslInfo } from "./tsl-eval.ts";
import type { VitaSceneTuning } from "../tuning/profiles.ts";

const FLAG_DOUBLE_SIDED = 1 << 0;
const FLAG_BACK_SIDE    = 1 << 1;
const FLAG_TRANSPARENT  = 1 << 2;
const FLAG_ADDITIVE     = 1 << 3;
const FLAG_DEPTH_WRITE  = 1 << 5;
const FLAG_DEPTH_TEST   = 1 << 6;
const FLAG_REFLECTABLE  = 1 << 7;
const FLAG_UNLIT        = 1 << 8;
const FLAG_NORMAL_VIS   = 1 << 9;
const FLAG_POINT_SPRITE = 1 << 10;
const FLAG_WORLD_XZ_UV  = 1 << 13;
const FLAG_ALPHA_TEST   = 1 << 14;
const FLAG_PROC_FACADE  = 1 << 15;
const FLAG_PROC_ROAD    = 1 << 16;
const FLAG_PROC_OCEAN   = 1 << 17;
const FLAG_NO_CULL      = 1 << 18;

const PRIM_POINTS     = 1;
const PRIM_LINES      = 2;
const PRIM_LINE_STRIP = 3;

interface AtlasGrid {
  cols: number;
  rows: number;
  depth: number;
}

interface SharedVbo {
  id: number;
  refs: number;
  vertCount: number;
  allowClusters: boolean;
  colArr: any;
  uvArr: any;
  idxArr: any;
}

interface CachedGeo {
  id: number;
  posVer: number;
  colVer: number;
  uvVer: number;
  vertCount: number;
  skinned: boolean;
  atlasDepth: number;
  shared?: SharedVbo;
  disposeHooked?: boolean;
}

interface CachedTex {
  id: number;
  ver: number;
  pendingReqId: number;
  atlas?: AtlasGrid;
  disposeHooked?: boolean;
}

interface CachedInstPool {
  poolId: number;
  matVer: number;
  colVer: number;
  count: number;
}

interface DrawEntry {
  object: any;
  material: any;
  tsl: ExtractedTslInfo | null;
  groupStart: number;
  groupCount: number;
  distSq: number;
}

function mat4Mul(out: Float32Array, a: ArrayLike<number>, b: ArrayLike<number>, bOff = 0): void {
  const a00 = a[0]!, a01 = a[4]!, a02 = a[8]!,  a03 = a[12]!;
  const a10 = a[1]!, a11 = a[5]!, a12 = a[9]!,  a13 = a[13]!;
  const a20 = a[2]!, a21 = a[6]!, a22 = a[10]!, a23 = a[14]!;
  const a30 = a[3]!, a31 = a[7]!, a32 = a[11]!, a33 = a[15]!;

  for (let c = 0; c < 4; c++) {
    const bi = bOff + c * 4;
    const b0 = b[bi]!, b1 = b[bi + 1]!, b2 = b[bi + 2]!, b3 = b[bi + 3]!;
    out[c * 4 + 0] = a00 * b0 + a01 * b1 + a02 * b2 + a03 * b3;
    out[c * 4 + 1] = a10 * b0 + a11 * b1 + a12 * b2 + a13 * b3;
    out[c * 4 + 2] = a20 * b0 + a21 * b1 + a22 * b2 + a23 * b3;
    out[c * 4 + 3] = a30 * b0 + a31 * b1 + a32 * b2 + a33 * b3;
  }
}

function mat4Invert(out: Float32Array | number[], m: ArrayLike<number>): boolean {
  const n11 = m[0]!, n21 = m[1]!, n31 = m[2]!, n41 = m[3]!;
  const n12 = m[4]!, n22 = m[5]!, n32 = m[6]!, n42 = m[7]!;
  const n13 = m[8]!, n23 = m[9]!, n33 = m[10]!, n43 = m[11]!;
  const n14 = m[12]!, n24 = m[13]!, n34 = m[14]!, n44 = m[15]!;

  const t11 = n23 * n34 * n42 - n24 * n33 * n42 + n24 * n32 * n43 - n22 * n34 * n43 - n23 * n32 * n44 + n22 * n33 * n44;
  const t12 = n14 * n33 * n42 - n13 * n34 * n42 - n14 * n32 * n43 + n12 * n34 * n43 + n13 * n32 * n44 - n12 * n33 * n44;
  const t13 = n13 * n24 * n42 - n14 * n23 * n42 + n14 * n22 * n43 - n12 * n24 * n43 - n13 * n22 * n44 + n12 * n23 * n44;
  const t14 = n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34 - n12 * n23 * n34;

  const det = n11 * t11 + n21 * t12 + n31 * t13 + n41 * t14;
  if (Math.abs(det) < 1e-12) return false;
  const detInv = 1 / det;

  out[0] = t11 * detInv;
  out[1] = (n24 * n33 * n41 - n23 * n34 * n41 - n24 * n31 * n43 + n21 * n34 * n43 + n23 * n31 * n44 - n21 * n33 * n44) * detInv;
  out[2] = (n22 * n34 * n41 - n24 * n32 * n41 + n24 * n31 * n42 - n21 * n34 * n42 - n22 * n31 * n44 + n21 * n32 * n44) * detInv;
  out[3] = (n23 * n32 * n41 - n22 * n33 * n41 - n23 * n31 * n42 + n21 * n33 * n42 + n22 * n31 * n43 - n21 * n32 * n43) * detInv;

  out[4] = t12 * detInv;
  out[5] = (n13 * n34 * n41 - n14 * n33 * n41 + n14 * n31 * n43 - n11 * n34 * n43 - n13 * n31 * n44 + n11 * n33 * n44) * detInv;
  out[6] = (n14 * n32 * n41 - n12 * n34 * n41 - n14 * n31 * n42 + n11 * n34 * n42 + n12 * n31 * n44 - n11 * n32 * n44) * detInv;
  out[7] = (n12 * n33 * n41 - n13 * n32 * n41 + n13 * n31 * n42 - n11 * n33 * n42 - n12 * n31 * n43 + n11 * n32 * n43) * detInv;

  out[8] = t13 * detInv;
  out[9] = (n14 * n23 * n41 - n13 * n24 * n41 - n14 * n21 * n43 + n11 * n24 * n43 + n13 * n21 * n44 - n11 * n23 * n44) * detInv;
  out[10] = (n12 * n24 * n41 - n14 * n22 * n41 + n14 * n21 * n42 - n11 * n24 * n42 - n12 * n21 * n44 + n11 * n22 * n44) * detInv;
  out[11] = (n13 * n22 * n41 - n12 * n23 * n41 - n13 * n21 * n42 + n11 * n23 * n42 + n12 * n21 * n43 - n11 * n22 * n43) * detInv;

  out[12] = t14 * detInv;
  out[13] = (n13 * n24 * n31 - n14 * n23 * n31 + n14 * n21 * n33 - n11 * n24 * n33 - n13 * n21 * n34 + n11 * n23 * n34) * detInv;
  out[14] = (n14 * n22 * n31 - n12 * n24 * n31 - n14 * n21 * n32 + n11 * n24 * n32 + n12 * n21 * n34 - n11 * n22 * n34) * detInv;
  out[15] = (n12 * n23 * n31 - n13 * n22 * n31 + n13 * n21 * n32 - n11 * n23 * n32 - n12 * n21 * n33 + n11 * n22 * n33) * detInv;
  return true;
}

export interface VitaRuntimeHooks {
  onAnimationLoop: (cb: ((timeMs: number) => void) | null) => void;
  getMaxTextureDim: () => number;
  getTuning: () => VitaSceneTuning | undefined;
  isBloomAllowed: () => boolean;
}

const pendingAsyncTextures = new Map<
  number,
  (res: { texId: number; width: number; height: number }) => void
>();

export function drainCompletedTextures(): void {
  const gxm = (globalThis as any).__gxm3d;
  if (!gxm?.pollTextures || pendingAsyncTextures.size === 0) return;
  const done = gxm.pollTextures(8) as Array<{
    id: number;
    texId?: number;
    width?: number;
    height?: number;
    error?: string;
  }>;
  for (let i = 0; i < done.length; i++) {
    const item = done[i]!;
    const cb = pendingAsyncTextures.get(item.id);
    if (!cb) continue;
    pendingAsyncTextures.delete(item.id);
    cb({
      texId: item.texId ?? 0,
      width: item.width ?? 1,
      height: item.height ?? 1,
    });
  }
}

export function clearPendingTextures(): void {
  pendingAsyncTextures.clear();
}

export function registerPendingTexture(
  reqId: number,
  cb: (res: { texId: number; width: number; height: number }) => void,
): void {
  pendingAsyncTextures.set(reqId, cb);
}

let teardownActiveHooks: (() => void) | null = null;

export function resetVitaThreeHooks(): void {
  clearPendingTextures();
  if (teardownActiveHooks) {
    const fn = teardownActiveHooks;
    teardownActiveHooks = null;
    try {
      fn();
    } catch {}
  }
  const g = globalThis as any;
  g.__threeRTGraph = undefined;
  g.__threeRTCreateRenderer = undefined;
  g.__threeRTCreatePMREM = undefined;
  g.__threeRTMeshopt = undefined;
  g.__threeRTComputeNormals = undefined;
  g.__threeRTComputeBBox = undefined;
  g.__threeRTComputeBSphere = undefined;
}

export function installVitaThreeHooks(hooks: VitaRuntimeHooks) {
  resetVitaThreeHooks();
  const g = globalThis as any;
  const gxm = g.__gxm3d;

  let activeRenderer: VitaThreeRenderer | null = null;
  const passRegistry = new WeakSet<object>();
  let latestColorPass: any = null;
  teardownActiveHooks = () => {
    try {
      activeRenderer?.dispose?.();
    } catch {}
    activeRenderer = null;
    latestColorPass = null;
  };

  // 1. Native ARMv7 Rust `EXT_meshopt_compression` decoder hook
  g.__threeRTMeshopt = {
    supported: true,
    ready: Promise.resolve(),
    decodeGltfBuffer(
      target: Uint8Array,
      count: number,
      size: number,
      source: Uint8Array,
      mode: string,
      filter?: string,
    ) {
      if (!gxm?.meshoptDecode?.(target, count, size, source, mode, filter ?? "NONE")) {
        throw new Error(`Vita native meshoptDecode failed (${mode}/${filter ?? "NONE"})`);
      }
    },
    decodeGltfBufferAsync(
      count: number,
      size: number,
      source: Uint8Array,
      mode: string,
      filter?: string,
    ) {
      const out = new Uint8Array(count * size);
      if (!gxm?.meshoptDecode?.(out, count, size, source, mode, filter ?? "NONE")) {
        return Promise.reject(new Error(`Vita native meshoptDecodeAsync failed (${mode})`));
      }
      return Promise.resolve(out);
    },
  };

  // 1b. Native ARMv7 Cortex-A9 `BufferGeometry` accelerators (`computeVertexNormals`,
  // `computeBoundingBox`, `computeBoundingSphere`, and O(1) `computeBoundsTree` BVH substitute)
  let cachedBox3Ctor: any = null;
  let cachedSphereCtor: any = null;
  let cachedAttrCtor: any = null;

  const classifyGeoAttrStatic = (attr: any): { arr: any; kind: number } | null => {
    if (!attr) return null;
    const a = attr.isInterleavedBufferAttribute ? attr.data?.array ?? null : attr.array ?? null;
    if (!a) return null;
    let base = -1;
    if (a instanceof Float32Array) base = 0;
    else if (a instanceof Uint8Array || a instanceof Uint8ClampedArray) base = attr.normalized ? 1 : 5;
    else if (a instanceof Int8Array) base = attr.normalized ? 2 : -1;
    else if (a instanceof Uint16Array) base = attr.normalized ? 3 : 6;
    else if (a instanceof Int16Array) base = attr.normalized ? 4 : 7;
    if (base < 0) return null;
    if (attr.isInterleavedBufferAttribute) {
      const stride = attr.data?.stride ?? attr.itemSize ?? 0;
      const offset = attr.offset ?? 0;
      if (stride <= 0 || stride > 65535 || offset < 0 || offset > 255) return null;
      if (stride === attr.itemSize && offset === 0) return { arr: a, kind: base };
      return { arr: a, kind: ((stride & 0xffff) << 16) | ((offset & 0xff) << 8) | base };
    }
    return { arr: a, kind: base };
  };

  const fastBvhTree = {
    raycastObject3D(mesh: any, raycaster: any, intersects: any[]) {
      const geo = mesh?.geometry;
      if (!geo || !raycaster?.ray) return;
      if (!geo.boundingSphere) geo.computeBoundingSphere?.();
      const bs = geo.boundingSphere;
      if (!bs) return;
      const mw = mesh.matrixWorld?.elements;
      if (!mw) return;
      const sx = Math.hypot(mw[0]!, mw[1]!, mw[2]!);
      const sy = Math.hypot(mw[4]!, mw[5]!, mw[6]!);
      const sz = Math.hypot(mw[8]!, mw[9]!, mw[10]!);
      const scale = Math.max(sx, sy, sz) || 1;
      const cx = mw[0]! * bs.center.x + mw[4]! * bs.center.y + mw[8]! * bs.center.z + mw[12]!;
      const cy = mw[1]! * bs.center.x + mw[5]! * bs.center.y + mw[9]! * bs.center.z + mw[13]!;
      const cz = mw[2]! * bs.center.x + mw[6]! * bs.center.y + mw[10]! * bs.center.z + mw[14]!;
      const r = bs.radius * scale;
      const ro = raycaster.ray.origin;
      const rd = raycaster.ray.direction;
      const ocx = cx - ro.x, ocy = cy - ro.y, ocz = cz - ro.z;
      const tProj = ocx * rd.x + ocy * rd.y + ocz * rd.z;
      if (tProj < 0) return;
      const d2 = ocx * ocx + ocy * ocy + ocz * ocz - tProj * tProj;
      if (d2 > r * r) return;
      const dist = Math.max(0, tProj - Math.sqrt(Math.max(0, r * r - d2)));
      if (dist < (raycaster.near ?? 0) || dist > (raycaster.far ?? Infinity)) return;
      const pt = ro.clone ? ro.clone() : { x: 0, y: 0, z: 0 };
      pt.x = ro.x + rd.x * dist;
      pt.y = ro.y + rd.y * dist;
      pt.z = ro.z + rd.z * dist;
      const nrm = ro.clone ? ro.clone() : { x: 0, y: 0, z: 1, clone() { return { x: this.x, y: this.y, z: this.z }; } };
      nrm.x = 0;
      nrm.y = 0;
      nrm.z = 1;
      intersects.push({
        distance: dist,
        point: pt,
        object: mesh,
        face: { a: 0, b: 1, c: 2, normal: nrm, materialIndex: 0 },
        faceIndex: 0,
      });
    },
  };

  const upgradeGeoPrototype = (geo: any) => {
    const proto = geo && Object.getPrototypeOf(geo);
    if (!proto || proto.__vitaFastProto) return;
    proto.__vitaFastProto = true;
    const wrapBvh = (origFn: any) => {
      if (typeof origFn !== "function" || origFn.__vitaWrapped) return origFn;
      const wrapped: any = function (this: any, opts?: any) {
        const triCount = this.index
          ? (this.index.count ?? 0) / 3
          : (this.attributes?.position?.count ?? 0) / 3;
        if (triCount > 256) {
          this.boundsTree = fastBvhTree;
          return fastBvhTree;
        }
        return origFn.call(this, opts);
      };
      wrapped.__vitaWrapped = true;
      return wrapped;
    };
    let curBvh = proto.computeBoundsTree ? wrapBvh(proto.computeBoundsTree) : undefined;
    try {
      Object.defineProperty(proto, "computeBoundsTree", {
        configurable: true,
        enumerable: false,
        get() {
          return curBvh;
        },
        set(fn: any) {
          curBvh = wrapBvh(fn);
        },
      });
    } catch {}
  };

  const computeNativeBounds10 = (geo: any): Float32Array | null => {
    if (!gxm?.computeBounds) return null;
    const pos = geo?.attributes?.position;
    if (!pos || pos.count < 128 || pos.itemSize !== 3) return null;
    const info = classifyGeoAttrStatic(pos);
    if (!info) return null;
    const ab = gxm.computeBounds(pos.count, info.arr, info.kind) as ArrayBuffer | null;
    return ab ? new Float32Array(ab) : null;
  };

  g.__threeRTComputeNormals = (geo: any): boolean => {
    upgradeGeoPrototype(geo);
    if (!gxm?.computeVertexNormals) return false;
    const pos = geo?.attributes?.position;
    if (!pos || pos.count < 64 || pos.itemSize !== 3) return false;
    if (!pos.isInterleavedBufferAttribute && pos.constructor) {
      let ctor = pos.constructor;
      const parentCtor = ctor?.prototype ? Object.getPrototypeOf(ctor.prototype)?.constructor : null;
      if (parentCtor && parentCtor !== Object && parentCtor.prototype?.isBufferAttribute) {
        ctor = parentCtor;
      }
      cachedAttrCtor ??= ctor;
    }
    const info = classifyGeoAttrStatic(pos);
    if (!info) return false;
    const idxArr = geo.index?.array ?? null;
    const ab = gxm.computeVertexNormals(pos.count, info.arr, info.kind, idxArr) as ArrayBuffer | null;
    if (!ab) return false;
    const isQuant = pos.count > 4096;
    const arr = isQuant ? new Int8Array(ab) : new Float32Array(ab);
    const Ctor = cachedAttrCtor ?? (!geo.index?.isInterleavedBufferAttribute ? geo.index?.constructor : null);
    let normAttr: any;
    if (Ctor) {
      normAttr = new Ctor(arr, 3, isQuant);
    } else {
      normAttr = {
        isBufferAttribute: true,
        array: arr,
        itemSize: 3,
        count: pos.count,
        normalized: isQuant,
        version: 0,
        needsUpdate: false,
        getX(i: number) { return isQuant ? Math.max(-1, (arr[i * 3]! as number) / 127) : arr[i * 3]!; },
        getY(i: number) { return isQuant ? Math.max(-1, (arr[i * 3 + 1]! as number) / 127) : arr[i * 3 + 1]!; },
        getZ(i: number) { return isQuant ? Math.max(-1, (arr[i * 3 + 2]! as number) / 127) : arr[i * 3 + 2]!; },
        clone() { return { ...this, array: arr.slice() }; },
      };
    }
    geo.setAttribute("normal", normAttr);
    return true;
  };

  g.__threeRTComputeBBox = (geo: any): boolean => {
    upgradeGeoPrototype(geo);
    if (geo?.boundingBox?.constructor) cachedBox3Ctor ??= geo.boundingBox.constructor;
    if (!geo?.boundingBox && !cachedBox3Ctor) return false;
    const b = computeNativeBounds10(geo);
    if (!b) return false;
    if (!geo.boundingBox) geo.boundingBox = new cachedBox3Ctor();
    geo.boundingBox.min.set(b[0]!, b[1]!, b[2]!);
    geo.boundingBox.max.set(b[3]!, b[4]!, b[5]!);
    if (geo.boundingSphere || cachedSphereCtor) {
      if (!geo.boundingSphere) geo.boundingSphere = new cachedSphereCtor();
      geo.boundingSphere.center.set(b[6]!, b[7]!, b[8]!);
      geo.boundingSphere.radius = b[9]!;
    }
    return true;
  };

  g.__threeRTComputeBSphere = (geo: any): boolean => {
    upgradeGeoPrototype(geo);
    if (geo?.boundingSphere?.constructor) cachedSphereCtor ??= geo.boundingSphere.constructor;
    if (!geo?.boundingSphere && !cachedSphereCtor) return false;
    const b = computeNativeBounds10(geo);
    if (!b) return false;
    if (!geo.boundingSphere) geo.boundingSphere = new cachedSphereCtor();
    geo.boundingSphere.center.set(b[6]!, b[7]!, b[8]!);
    geo.boundingSphere.radius = b[9]!;
    if (geo.boundingBox || cachedBox3Ctor) {
      if (!geo.boundingBox) geo.boundingBox = new cachedBox3Ctor();
      geo.boundingBox.min.set(b[0]!, b[1]!, b[2]!);
      geo.boundingBox.max.set(b[3]!, b[4]!, b[5]!);
    }
    return true;
  };

  // 2. Zero-overhead `PMREMGenerator` replacement (IBL uses GXM's equirectangular environment LUT)
  g.__threeRTCreatePMREM = class VitaPMREMGenerator {
    public _renderer: any;
    constructor(renderer: any) {
      this._renderer = renderer;
    }
    private makeTarget() {
      const tex = {
        isTexture: true,
        isPMREMTexture: true,
        uuid: "pmrem-" + Math.random().toString(36).slice(2),
        image: { width: 32, height: 16 },
        dispose() {},
        addEventListener() {},
        removeEventListener() {},
      };
      return {
        isRenderTarget: true,
        width: 32,
        height: 16,
        texture: tex,
        dispose() {},
        addEventListener() {},
        removeEventListener() {},
      };
    }
    fromScene() { return this.makeTarget(); }
    fromEquirectangular() { return this.makeTarget(); }
    fromCubemap() { return this.makeTarget(); }
    compileEquirectangularShader() {}
    compileCubemapShader() {}
    dispose() {}
  };

  // 3. `RenderPipeline` (`PostProcessing`) & `PassNode` hook
  g.__threeRTGraph = (instance: any) => {
    if (!instance || typeof instance !== "object") return;
    if (instance.isPassNode) {
      passRegistry.add(instance);
      if (instance.scene && instance.camera && (!instance.scope || instance.scope === "color")) {
        latestColorPass = instance;
      }
      instance.compileAsync = async () => {};
      return;
    }
    if (instance.isRenderPipeline) {
      let resolvedPass: any = null;
      let checkedOutput: any = null;
      let graphBloom: { threshold: number; strength: number } | null = null;

      const inspectGraph = () => {
        if (instance.outputNode === checkedOutput && resolvedPass) return;
        checkedOutput = instance.outputNode;
        resolvedPass = null;
        graphBloom = null;
        const stack = [checkedOutput];
        const seen = new Set<any>();
        while (stack.length > 0 && seen.size < 512) {
          const n = stack.pop();
          if (!n || typeof n !== "object" || seen.has(n)) continue;
          seen.add(n);
          if (n.isPassNode && n.scene && n.camera) {
            resolvedPass = n;
          } else if (n.passNode?.isPassNode && n.passNode.scene && n.passNode.camera) {
            resolvedPass = n.passNode;
          }
          if (n.strength?.value !== undefined && n.threshold?.value !== undefined) {
            graphBloom = {
              strength: Number(n.strength.value) || 0.45,
              threshold: Number(n.threshold.value) || 0.6,
            };
          }
          if (typeof n.getChildren === "function") {
            try {
              for (const c of n.getChildren()) stack.push(c);
            } catch {}
          } else {
            for (const k of ["node", "aNode", "bNode", "cNode", "inputNode", "passNode"]) {
              if (n[k]) stack.push(n[k]);
            }
          }
        }
        if (!resolvedPass && latestColorPass) {
          resolvedPass = latestColorPass;
        }
      };

      instance.render = () => {
        inspectGraph();
        const pass = resolvedPass ?? latestColorPass;
        const r = instance.renderer ?? activeRenderer;
        if (r && pass?.scene && pass?.camera) {
          if (graphBloom && r.setGraphBloom) {
            r.setGraphBloom(graphBloom.threshold, graphBloom.strength);
          }
          r.render(pass.scene, pass.camera);
        }
      };
      instance.renderAsync = async () => {
        instance.render();
      };
    }
  };

  // 4. `VitaThreeRenderer` class implementing WebGLRenderer + WebGPURenderer
  class VitaThreeRenderer {
    public readonly isWebGPURenderer = true;
    public readonly isWebGLRenderer = true;
    public initialized = true;
    public _initialized = true;
    public readonly domElement: any;
    public autoClear = true;
    public autoClearColor = true;
    public autoClearDepth = true;
    public autoClearStencil = true;
    public sortObjects = true;
    public toneMapping = 4;
    public toneMappingExposure = 1.0;
    public outputColorSpace = "srgb";
    public localClippingEnabled = false;
    public clippingPlanes: any[] = [];
    public coordinateSystem = 2000;
    public reversedDepthBuffer = false;
    public logarithmicDepthBuffer = false;
    public contextNode: any = null;
    public overrideNodes: any = null;

    public readonly backend = {
      isWebGPUBackend: true,
      isWebGLBackend: false,
      getMaxAnisotropy: () => 4,
    };

    public readonly library = {
      addLight() {},
      fromMaterial: (m: any) => m,
    };

    public readonly shadowMap = {
      enabled: false,
      type: 1,
      autoUpdate: false,
      needsUpdate: false,
    };

    public readonly xr = {
      enabled: false,
      isPresenting: false,
      addEventListener() {},
      removeEventListener() {},
    };

    public readonly capabilities = {
      isWebGL2: true,
      getMaxAnisotropy: () => 4,
      getMaxPrecision: () => "highp",
      precision: "highp",
      maxTextureSize: 2048,
      maxTextures: 16,
      maxVertexTextures: 4,
      maxCubemapSize: 512,
      floatFragmentTextures: true,
      vertexTextures: true,
      logarithmicDepthBuffer: false,
    };

    public readonly extensions = {
      get: () => ({}),
      has: () => true,
    };

    private readonly propMap = new WeakMap<object, Record<string, any>>();
    public readonly properties = {
      get: (obj: object) => {
        let p = this.propMap.get(obj);
        if (!p) {
          p = {};
          this.propMap.set(obj, p);
        }
        return p;
      },
      remove: (obj: object) => this.propMap.delete(obj),
      dispose: () => {},
    };

    public readonly state = {
      reset() {},
      buffers: {
        depth: { getReversed: () => false, setTest() {}, setMask() {} },
        color: { setMask() {} },
        stencil: { setTest() {} },
      },
    };

    public readonly info = {
      autoReset: true,
      render: { frame: 0, calls: 0, drawCalls: 0, triangles: 0, points: 0, lines: 0 },
      memory: { geometries: 0, textures: 0, programs: 16 },
      programs: [] as any[],
      reset() {
        this.render.calls = 0;
        this.render.drawCalls = 0;
        this.render.triangles = 0;
        this.render.points = 0;
        this.render.lines = 0;
      },
    };

    private logicalW = 960;
    private logicalH = 544;
    private pixelRatio = 1;
    private clearR = 0.03;
    private clearG = 0.05;
    private clearB = 0.09;
    private clearA = 1.0;
    private currentRT: any = null;
    private currentCubeFace = 0;
    private currentMipLevel = 0;
    private currentMRT: any = null;
    private outputRT: any = null;
    private graphBloom: { threshold: number; strength: number } | null = null;

    private readonly geoCache = new Map<string, CachedGeo>();
    private readonly sharedVbos = new WeakMap<object, SharedVbo[]>();
    private readonly texCache = new Map<string, CachedTex>();
    private readonly instPoolCache = new Map<string, CachedInstPool>();
    private readonly frozenStatic = new WeakSet<object>();
    private spriteQuadGeoId = 0;
    private startTimeSec = Date.now() * 0.001;
    private sceneFrames = 0;

    // Zero-GC reusable scratch arrays
    private readonly viewInverse = new Float32Array(16);
    private readonly viewProj = new Float32Array(16);
    private readonly camBuf = new Float32Array(32);
    private readonly lightBuf = new Float32Array(36);
    private readonly skyBuf = new Float32Array(15);
    private readonly meshBuf = new Float32Array(30);
    private readonly instBuf = new Float32Array(14);
    private readonly unlitBuf = new Float32Array(22);
    private readonly batchedMat = new Float32Array(16);
    private readonly spriteMat = new Float32Array(16);
    private readonly tslRgb = new Float32Array(3);

    private readonly opaqueList: DrawEntry[] = [];
    private readonly transList: DrawEntry[] = [];
    private readonly unlitList: DrawEntry[] = [];
    private readonly drawPool: DrawEntry[] = [];
    private drawPoolUsed = 0;
    private curRenderGen = 0;
    private readonly matOut = { texId: 0, mrTexId: 0, emTexId: 0, nrmTexId: 0, flags: 0 };

    private procByMeshName = new Map<string, number>();
    private omitSet: Set<string> | null = null;
    private oceanScale: number | null = null;
    private appliedTuningRef: VitaSceneTuning | undefined;
    private cachedFogNode: any = null;
    private cachedFogColorNode: any = null;
    private cachedFogDensityNode: any = null;
    private cachedFogFallbackDensity = 0.0018;

    constructor(options: any = {}) {
      const doc = (globalThis as any).document;
      this.domElement =
        options.canvas ??
        (doc?.createElement ? doc.createElement("canvas") : { style: {} });
      this.domElement.width = 960;
      this.domElement.height = 544;
      if (this.domElement.style) {
        this.domElement.style.width = "960px";
        this.domElement.style.height = "544px";
      }
      activeRenderer = this;
    }

    hasInitialized() { return true; }
    async init() { return this; }
    compile() { return new Set(); }
    async compileAsync() {}
    getMaxAnisotropy() { return 4; }

    setGraphBloom(threshold: number, strength: number) {
      this.graphBloom = { threshold, strength };
    }

    setSize(w: number, h: number, updateStyle = true) {
      this.logicalW = Math.max(1, Math.floor(w || 960));
      this.logicalH = Math.max(1, Math.floor(h || 544));
      this.domElement.width = Math.round(this.logicalW * this.pixelRatio);
      this.domElement.height = Math.round(this.logicalH * this.pixelRatio);
      if (updateStyle && this.domElement.style) {
        this.domElement.style.width = `${this.logicalW}px`;
        this.domElement.style.height = `${this.logicalH}px`;
      }
    }

    getSize(target: any) {
      if (target?.set) return target.set(this.logicalW, this.logicalH);
      return { x: this.logicalW, y: this.logicalH, width: this.logicalW, height: this.logicalH };
    }

    setPixelRatio(r: number) {
      this.pixelRatio = Number.isFinite(r) && r > 0 ? Math.min(2, r) : 1;
    }

    getPixelRatio() { return this.pixelRatio; }

    getDrawingBufferSize(target: any) {
      const w = Math.round(this.logicalW * this.pixelRatio);
      const h = Math.round(this.logicalH * this.pixelRatio);
      if (target?.set) return target.set(w, h);
      return { x: w, y: h, width: w, height: h };
    }

    setDrawingBufferSize(w: number, h: number, r = 1) {
      this.pixelRatio = r;
      this.setSize(w, h, false);
    }

    setViewport() {}
    getViewport(t: any) { return t?.set ? t.set(0, 0, this.logicalW, this.logicalH) : t; }
    setScissor() {}
    getScissor(t: any) { return t?.set ? t.set(0, 0, this.logicalW, this.logicalH) : t; }
    setScissorTest() {}

    setClearColor(color: any, alpha = 1) {
      if (typeof color === "number") {
        this.clearR = ((color >> 16) & 255) / 255;
        this.clearG = ((color >> 8) & 255) / 255;
        this.clearB = (color & 255) / 255;
      } else if (color && typeof color.r === "number") {
        this.clearR = color.r;
        this.clearG = color.g;
        this.clearB = color.b;
      }
      this.clearA = alpha;
    }

    getClearColor(target?: any) {
      if (target?.setRGB) return target.setRGB(this.clearR, this.clearG, this.clearB);
      return { r: this.clearR, g: this.clearG, b: this.clearB };
    }

    getClearAlpha() { return this.clearA; }
    clear() {}
    clearColor() {}
    clearDepth() {}
    clearStencil() {}

    setRenderTarget(rt: any, face = 0, mip = 0) {
      this.currentRT = rt ?? null;
      this.currentCubeFace = face;
      this.currentMipLevel = mip;
    }
    getRenderTarget() { return this.currentRT; }
    getActiveCubeFace() { return this.currentCubeFace; }
    getActiveMipmapLevel() { return this.currentMipLevel; }
    setMRT(mrt: any) { this.currentMRT = mrt; return this; }
    getMRT() { return this.currentMRT; }
    setOutputRenderTarget(rt: any) { this.outputRT = rt; }
    getOutputRenderTarget() { return this.outputRT; }

    readRenderTargetPixels(_rt: any, _x: number, _y: number, w: number, h: number, out: any) {
      if (out && typeof out.length === "number") {
        const n = Math.min(out.length, Math.max(0, w * h * 4));
        for (let i = 0; i < n; i += 4) {
          out[i] = 128;
          out[i + 1] = 140;
          out[i + 2] = 165;
          out[i + 3] = 255;
        }
      }
    }

    async readRenderTargetPixelsAsync(_rt: any, _x: number, _y: number, w: number, h: number) {
      const out = new Uint8Array(Math.max(4, w * h * 4));
      this.readRenderTargetPixels(_rt, _x, _y, w, h, out);
      return out;
    }

    setAnimationLoop(cb: ((timeMs: number) => void) | null) {
      hooks.onAnimationLoop(cb);
    }

    getContext() {
      return {
        canvas: this.domElement,
        drawingBufferWidth: 960,
        drawingBufferHeight: 544,
        getExtension: () => ({}),
        getParameter: () => 2048,
      };
    }

    addEventListener() {}
    removeEventListener() {}

    dispose() {
      hooks.onAnimationLoop(null);
      this.geoCache.clear();
      this.texCache.clear();
      this.instPoolCache.clear();
      this.spriteQuadGeoId = 0;
    }

    async renderAsync(scene: any, camera: any) {
      this.render(scene, camera);
    }

    private allocDrawEntry(
      object: any,
      material: any,
      tsl: ExtractedTslInfo | null,
      groupStart: number,
      groupCount: number,
      distSq: number,
    ): DrawEntry {
      const idx = this.drawPoolUsed++;
      let e = this.drawPool[idx];
      if (!e) {
        e = { object, material, tsl, groupStart, groupCount, distSq };
        this.drawPool.push(e);
      } else {
        e.object = object;
        e.material = material;
        e.tsl = tsl;
        e.groupStart = groupStart;
        e.groupCount = groupCount;
        e.distSq = distSq;
      }
      return e;
    }

    private syncTuning(tuning: VitaSceneTuning | undefined, elapsedSec: number) {
      if (tuning !== this.appliedTuningRef) {
        this.appliedTuningRef = tuning;
        this.procByMeshName.clear();
        this.oceanScale = null;
        this.omitSet = tuning?.drawLimits.omitDecorations?.length
          ? new Set(tuning.drawLimits.omitDecorations)
          : null;
        if (tuning?.proceduralSurfaces) {
          for (const binding of tuning.proceduralSurfaces) {
            const flag =
              binding.kind === "facade"
                ? FLAG_PROC_FACADE
                : binding.kind === "road"
                  ? FLAG_PROC_ROAD
                  : FLAG_PROC_OCEAN;
            const mode = binding.kind === "facade" ? 1 : binding.kind === "road" ? 2 : 3;
            if (binding.kind === "ocean") {
              this.oceanScale = binding.paramsA[0];
            }
            const b = binding.paramsB ?? [1, 0, 0, 0];
            gxm?.setProcParams?.(
              mode,
              binding.paramsA[0],
              binding.paramsA[1],
              binding.paramsA[2],
              b[0],
              b[1],
              b[2],
              b[3],
            );
            for (const name of binding.objects) {
              this.procByMeshName.set(name, flag);
            }
          }
        }
      }
      if (this.oceanScale !== null) {
        gxm?.setProcParams?.(3, this.oceanScale, elapsedSec, 0, 0, 0, 0, 0);
      }
    }

    render(scene: any, camera: any): void {
      if (!gxm || !scene || !camera) return;
      // Skip auxiliary offscreen render-target passes (shadow maps, dynamic cubemaps, probes)
      if (this.currentRT !== null) return;

      drainCompletedTextures();

      const tuning = hooks.getTuning();
      const elapsedSec = Date.now() * 0.001 - this.startTimeSec;
      this.syncTuning(tuning, elapsedSec);

      if (this.info.autoReset) this.info.reset();
      this.info.render.frame++;
      this.sceneFrames++;

      scene.updateMatrixWorld?.(false);
      camera.updateMatrixWorld?.(false);

      // Freeze static world groups after initial scene settle (and re-check every 32 frames for async GLBs)
      if ((this.sceneFrames === 3 || (this.sceneFrames & 31) === 0) && tuning?.staticGroups?.length) {
        const freezeNames = new Set(tuning.staticGroups);
        const noopMatrixWorld = () => {};
        scene.traverse?.((o: any) => {
          if (o?.name && freezeNames.has(o.name) && !this.frozenStatic.has(o)) {
            this.frozenStatic.add(o);
            o.updateMatrixWorld?.(true);
            o.matrixAutoUpdate = false;
            o.matrixWorldAutoUpdate = false;
            o.updateMatrixWorld = noopMatrixWorld;
          }
        });
      }

      const camWorld = camera.matrixWorld?.elements;
      const proj = camera.projectionMatrix?.elements;
      if (!camWorld || !proj) return;

      if (camera.matrixWorldInverse?.elements) {
        mat4Invert(camera.matrixWorldInverse.elements, camWorld);
        this.viewInverse.set(camera.matrixWorldInverse.elements);
      } else {
        mat4Invert(this.viewInverse, camWorld);
      }
      mat4Mul(this.viewProj, proj, this.viewInverse);

      // 1. Background / Clear Color
      let cr = this.clearR;
      let cg = this.clearG;
      let cb = this.clearB;
      if (scene.background && typeof scene.background.r === "number") {
        cr = scene.background.r;
        cg = scene.background.g;
        cb = scene.background.b;
      }
      gxm.beginFrame(cr, cg, cb, this.clearA);
      const curEvalGen = beginTslEvalFrame();
      this.curRenderGen = curEvalGen;

      // 2. Camera basis & FOV
      const camX = camWorld[12]!, camY = camWorld[13]!, camZ = camWorld[14]!;
      let rx = camWorld[0]!, ry = camWorld[1]!, rz = camWorld[2]!;
      let ux = camWorld[4]!, uy = camWorld[5]!, uz = camWorld[6]!;
      let fx = -camWorld[8]!, fy = -camWorld[9]!, fz = -camWorld[10]!;
      const rLen = Math.hypot(rx, ry, rz) || 1;
      const uLen = Math.hypot(ux, uy, uz) || 1;
      const fLen = Math.hypot(fx, fy, fz) || 1;
      rx /= rLen; ry /= rLen; rz /= rLen;
      ux /= uLen; uy /= uLen; uz /= uLen;
      fx /= fLen; fy /= fLen; fz /= fLen;

      const fovDeg = typeof camera.fov === "number" ? camera.fov : 55;
      const tanHalfFov = proj[5] && Math.abs(proj[5]) > 1e-4 ? 1 / proj[5] : Math.tan((fovDeg * Math.PI) / 360);
      const aspect = typeof camera.aspect === "number" && camera.aspect > 0.1 ? camera.aspect : 960 / 544;

      this.camBuf.set(this.viewProj, 0);
      this.camBuf[16] = camX;
      this.camBuf[17] = camY;
      this.camBuf[18] = camZ;
      this.camBuf[19] = rx;
      this.camBuf[20] = ry;
      this.camBuf[21] = rz;
      this.camBuf[22] = ux;
      this.camBuf[23] = uy;
      this.camBuf[24] = uz;
      this.camBuf[25] = fx;
      this.camBuf[26] = fy;
      this.camBuf[27] = fz;
      this.camBuf[28] = tanHalfFov;
      this.camBuf[29] = aspect;
      this.camBuf[30] = Math.max(0.25, Math.min(2.5, this.toneMappingExposure || 1.0));
      gxm.setCamera(this.camBuf);

      // 3. Traverse Visible Scene Graph (respecting parent visibility, camera.layers, and omitDecorations!)
      const omitSet = this.omitSet;
      const camMask = camera.layers ? (camera.layers.mask | 0) : -1;

      let dirX = 0.45, dirY = 0.78, dirZ = 0.42;
      let dirR = 0, dirG = 0, dirB = 0;
      let bestDirScore = -1;
      let ptCount = 0;
      let hemiSkyR = 0.11, hemiSkyG = 0.13, hemiSkyB = 0.18;
      let hemiGndR = 0.05, hemiGndG = 0.05, hemiGndB = 0.07;
      let skyMeshFound: any = null;

      this.lightBuf.fill(0);
      this.opaqueList.length = 0;
      this.transList.length = 0;
      this.unlitList.length = 0;
      this.drawPoolUsed = 0;

      const visit = (obj: any) => {
        if (!obj || obj.visible === false) return;
        if (obj.name && omitSet?.has(obj.name)) return;

        // Check SkyMesh before layer filtering
        if (obj.isSkyMesh || (obj.name === "sky" && obj.sunPosition?.value)) {
          skyMeshFound = obj;
          return;
        }

        const layerMatch = ((obj.layers ? obj.layers.mask : 1) & camMask) !== 0;
        if (layerMatch) {
          if (obj.isMesh) {
            this.collectMeshDraws(obj, camX, camY, camZ);
          } else if (obj.isSprite) {
            const mat = obj.material;
            if (mat && mat.visible !== false) {
              const mw = obj.matrixWorld.elements;
              const dx = mw[12]! - camX, dy = mw[13]! - camY, dz = mw[14]! - camZ;
              this.transList.push(
                this.allocDrawEntry(obj, mat, extractTslMaterial(mat), 0, -1, dx * dx + dy * dy + dz * dz),
              );
            }
          } else if (obj.isPoints || obj.isLine || obj.isLineSegments) {
            const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
            if (mat && mat.visible !== false) {
              this.unlitList.push(this.allocDrawEntry(obj, mat, null, 0, -1, 0));
            }
          } else if (obj.isDirectionalLight) {
            const intensity = typeof obj.intensity === "number" ? obj.intensity : 1;
            const col = obj.color ?? { r: 1, g: 1, b: 1 };
            const score = intensity * (col.r + col.g + col.b);
            if (score > bestDirScore && intensity > 0) {
              bestDirScore = score;
              const mw = obj.matrixWorld.elements;
              let dx = mw[12]!, dy = mw[13]!, dz = mw[14]!;
              if (obj.target?.matrixWorld?.elements) {
                obj.target.updateMatrixWorld?.(false);
                const tw = obj.target.matrixWorld.elements;
                dx -= tw[12]!;
                dy -= tw[13]!;
                dz -= tw[14]!;
              }
              const len = Math.hypot(dx, dy, dz);
              if (len > 1e-5) {
                dirX = dx / len; dirY = dy / len; dirZ = dz / len;
              }
              const effI = intensity > 5 ? 2.4 + Math.log2(intensity) * 0.35 : intensity;
              dirR = col.r * effI;
              dirG = col.g * effI;
              dirB = col.b * effI;
            }
          } else if ((obj.isPointLight || obj.isSpotLight) && ptCount < 3 && obj.intensity > 0) {
            const mw = obj.matrixWorld.elements;
            const dist = obj.distance > 0 ? obj.distance : 22;
            const invRangeSq = 1 / Math.max(0.5, dist * 0.4 * (dist * 0.4));
            const effI = obj.intensity > 6 ? 2.5 + Math.log2(obj.intensity) * 0.4 : obj.intensity;
            const base = 6 + ptCount * 8;
            this.lightBuf[base + 0] = mw[12]!;
            this.lightBuf[base + 1] = mw[13]!;
            this.lightBuf[base + 2] = mw[14]!;
            this.lightBuf[base + 3] = invRangeSq;
            this.lightBuf[base + 4] = (obj.color?.r ?? 1) * effI;
            this.lightBuf[base + 5] = (obj.color?.g ?? 1) * effI;
            this.lightBuf[base + 6] = (obj.color?.b ?? 1) * effI;
            ptCount++;
          } else if (obj.isHemisphereLight) {
            const effI = Math.min(2.2, obj.intensity ?? 1);
            hemiSkyR += (obj.color?.r ?? 0.6) * effI;
            hemiSkyG += (obj.color?.g ?? 0.7) * effI;
            hemiSkyB += (obj.color?.b ?? 0.9) * effI;
            hemiGndR += (obj.groundColor?.r ?? 0.2) * effI;
            hemiGndG += (obj.groundColor?.g ?? 0.2) * effI;
            hemiGndB += (obj.groundColor?.b ?? 0.25) * effI;
          } else if ((obj.isAmbientLight || obj.isLightProbe) && !obj.isLightProbeGrid) {
            const effI = Math.min(1.8, (obj.intensity ?? 1) * 0.65);
            const r = obj.color?.r ?? 0.5;
            const gCol = obj.color?.g ?? 0.55;
            const b = obj.color?.b ?? 0.65;
            hemiSkyR += r * effI;
            hemiSkyG += gCol * effI;
            hemiSkyB += b * effI;
            hemiGndR += r * effI * 0.7;
            hemiGndG += gCol * effI * 0.7;
            hemiGndB += b * effI * 0.7;
          }
        }

        const children = obj.children;
        if (children) {
          for (let i = 0; i < children.length; i++) {
            visit(children[i]);
          }
        }
      };

      visit(scene);

      // Fallback directional light if scene only uses IBL/sky
      if (bestDirScore < 0) {
        dirR = 0.95; dirG = 0.92; dirB = 0.88;
      }

      // Boost ambient hemisphere floor slightly when sky dome is present (replaces LightProbeGrid/PMREM irradiance)
      if (skyMeshFound) {
        const sunY = skyMeshFound.sunPosition?.value?.y ?? dirY;
        const dayK = Math.max(0.18, Math.min(1.0, sunY * 1.4 + 0.38));
        hemiSkyR = Math.max(hemiSkyR, 0.34 * dayK + 0.08);
        hemiSkyG = Math.max(hemiSkyG, 0.36 * dayK + 0.09);
        hemiSkyB = Math.max(hemiSkyB, 0.48 * dayK + 0.14);
        hemiGndR = Math.max(hemiGndR, 0.16 * dayK + 0.05);
        hemiGndG = Math.max(hemiGndG, 0.15 * dayK + 0.05);
        hemiGndB = Math.max(hemiGndB, 0.18 * dayK + 0.07);
      }

      this.lightBuf[0] = dirX;
      this.lightBuf[1] = dirY;
      this.lightBuf[2] = dirZ;
      this.lightBuf[3] = dirR;
      this.lightBuf[4] = dirG;
      this.lightBuf[5] = dirB;
      this.lightBuf[30] = hemiSkyR;
      this.lightBuf[31] = hemiSkyG;
      this.lightBuf[32] = hemiSkyB;
      this.lightBuf[33] = hemiGndR;
      this.lightBuf[34] = hemiGndG;
      this.lightBuf[35] = hemiGndB;
      gxm.setLights(this.lightBuf);

      // 4. Atmospheric Sky Dome
      if (skyMeshFound) {
        const sp = skyMeshFound.sunPosition?.value;
        let sx = dirX, sy = dirY, sz = dirZ;
        if (sp && typeof sp.x === "number") {
          const sl = Math.hypot(sp.x, sp.y, sp.z);
          if (sl > 1e-5) {
            sx = sp.x / sl; sy = sp.y / sl; sz = sp.z / sl;
          }
        }
        // Smooth atmospheric sunset <-> midday palette from sun elevation `sy`
        const elev = Math.max(-0.2, Math.min(1.0, sy));
        const sunsetT = Math.max(0, Math.min(1, (0.35 - elev) / 0.42));
        const nightT = Math.max(0, Math.min(1, (-0.02 - elev) / 0.18));

        const zenR = (0.14 + sunsetT * 0.10) * (1 - nightT * 0.82);
        const zenG = (0.34 - sunsetT * 0.18) * (1 - nightT * 0.82);
        const zenB = (0.76 - sunsetT * 0.30) * (1 - nightT * 0.72);

        const horR = (0.58 + sunsetT * 0.38) * (1 - nightT * 0.78);
        const horG = (0.72 - sunsetT * 0.24) * (1 - nightT * 0.80);
        const horB = (0.88 - sunsetT * 0.42) * (1 - nightT * 0.68);

        this.skyBuf[0] = zenR; this.skyBuf[1] = zenG; this.skyBuf[2] = zenB;
        this.skyBuf[3] = horR; this.skyBuf[4] = horG; this.skyBuf[5] = horB;
        this.skyBuf[6] = horR * 0.28; this.skyBuf[7] = horG * 0.26; this.skyBuf[8] = horB * 0.32;
        this.skyBuf[9] = sx; this.skyBuf[10] = sy; this.skyBuf[11] = sz;
        this.skyBuf[12] = 1.0;
        this.skyBuf[13] = 0.88 - sunsetT * 0.28;
        this.skyBuf[14] = 0.74 - sunsetT * 0.42;
        gxm.setSky(true, this.skyBuf);
      } else {
        gxm.setSky(false);
      }

      // 5. Fog (`FogExp2`, `Fog`, or TSL `scene.fogNode`)
      this.applySceneFog(scene, cr, cg, cb);

      // 6. Quarter-res HDR Bloom
      const bloomAllowed = hooks.isBloomAllowed();
      const tb = tuning?.bloom;
      if (bloomAllowed && tb) {
        gxm.setBloom(tb.enabled, tb.threshold, tb.intensity);
      } else if (bloomAllowed && this.graphBloom) {
        gxm.setBloom(true, this.graphBloom.threshold, Math.min(0.65, this.graphBloom.strength));
      } else {
        gxm.setBloom(false, 0.65, 0.0);
      }

      // 7. Submit Opaque Meshes (SGX543 TBDR sorts by shader/texture in native Rust — zero JS sort overhead!)
      for (let i = 0; i < this.opaqueList.length; i++) {
        this.submitDrawEntry(this.opaqueList[i]!, camX, camY, camZ, rx, ry, rz, ux, uy, uz);
      }

      // 8. Submit Transparent / Additive Meshes & Sprites (sorted by renderOrder, then back-to-front)
      if (this.transList.length > 1) {
        this.transList.sort(
          (a, b) =>
            ((a.object.renderOrder || 0) - (b.object.renderOrder || 0)) ||
            (b.distSq - a.distSq),
        );
      }
      for (let i = 0; i < this.transList.length; i++) {
        this.submitDrawEntry(this.transList[i]!, camX, camY, camZ, rx, ry, rz, ux, uy, uz);
      }

      // 9. Submit Points & Lines
      for (let i = 0; i < this.unlitList.length; i++) {
        this.submitUnlitEntry(this.unlitList[i]!);
      }

      gxm.endFrame();

      const st = gxm.getStats();
      this.info.render.calls = st.drawCalls;
      this.info.render.drawCalls = st.drawCalls;
      this.info.render.triangles = st.triangles;
      this.info.render.points = st.points;
      this.info.render.lines = st.lines;
      this.info.memory.geometries = st.geometries;
      this.info.memory.textures = st.textures;
    }

    private applySceneFog(scene: any, cr: number, cg: number, cb: number) {
      if (scene.fog) {
        const fc = scene.fog.color ?? { r: cr, g: cg, b: cb };
        if (scene.fog.isFogExp2) {
          const d = scene.fog.density ?? 0.002;
          gxm.setFog(fc.r, fc.g, fc.b, d);
          return;
        }
        if (scene.fog.isFog) {
          const far = Math.max(10, scene.fog.far ?? 300);
          gxm.setFog(fc.r, fc.g, fc.b, 1.35 / far);
          return;
        }
      }
      if (scene.fogNode) {
        if (scene.fogNode !== this.cachedFogNode) {
          this.cachedFogNode = scene.fogNode;
          this.cachedFogColorNode = null;
          this.cachedFogDensityNode = null;
          this.cachedFogFallbackDensity = 0.0018;
          const stack = [scene.fogNode];
          const seen = new Set<any>();
          while (stack.length > 0 && seen.size < 48) {
            const n = stack.pop();
            if (!n || typeof n !== "object" || seen.has(n)) continue;
            seen.add(n);
            const v = n.value;
            if (v && typeof v === "object" && typeof v.r === "number") {
              this.cachedFogColorNode = n;
            } else if (typeof v === "number" && v > 0.0001 && v < 0.05) {
              if (!this.cachedFogDensityNode || v < this.cachedFogFallbackDensity) {
                this.cachedFogDensityNode = n;
                this.cachedFogFallbackDensity = v;
              }
            }
            if (typeof n.getChildren === "function") {
              try { for (const c of n.getChildren()) stack.push(c); } catch {}
            } else {
              for (const k of ["node", "aNode", "bNode", "cNode"]) if (n[k]) stack.push(n[k]);
            }
          }
        }
        const cv = this.cachedFogColorNode?.value;
        const fr = cv && typeof cv.r === "number" ? Math.min(1, Math.max(0, cv.r)) : cr;
        const fg = cv && typeof cv.g === "number" ? Math.min(1, Math.max(0, cv.g)) : cg;
        const fb = cv && typeof cv.b === "number" ? Math.min(1, Math.max(0, cv.b)) : cb;
        const dv = this.cachedFogDensityNode?.value;
        const density =
          typeof dv === "number" && dv > 0.00005 && dv < 0.08
            ? dv
            : this.cachedFogFallbackDensity;
        gxm.setFog(fr, fg, fb, density);
        return;
      }
      gxm.setFog(cr, cg, cb, 0);
    }

    private collectMeshDraws(mesh: any, camX: number, camY: number, camZ: number) {
      const geo = mesh.geometry;
      if (!geo?.attributes?.position) return;

      const rawMat = mesh.material;
      if (!rawMat) return;

      const mw = mesh.matrixWorld.elements;
      const dx = mw[12]! - camX, dy = mw[13]! - camY, dz = mw[14]! - camZ;
      const distSq = dx * dx + dy * dy + dz * dz;

      if (Array.isArray(rawMat) && geo.groups?.length > 0) {
        for (let gi = 0; gi < geo.groups.length; gi++) {
          const grp = geo.groups[gi]!;
          const mat = rawMat[grp.materialIndex ?? 0];
          if (!mat || mat.visible === false || grp.count <= 0) continue;
          this.pushMeshEntry(mesh, mat, grp.start, grp.count, distSq);
        }
        return;
      }

      const mat = Array.isArray(rawMat) ? rawMat[0] : rawMat;
      if (!mat || mat.visible === false) return;
      this.pushMeshEntry(mesh, mat, 0, -1, distSq);
    }

    private pushMeshEntry(
      mesh: any,
      mat: any,
      groupStart: number,
      groupCount: number,
      distSq: number,
    ) {
      if (mat.colorWrite === false && mat.depthWrite === false) return;
      // Skip multi-shell fur extrusion layers that depend on per-pixel TSL `maskNode` discard
      if (mesh.userData?.coatLayer || (mat.maskNode && mat.positionNode)) return;
      // Skip dense back-facing volumetric light-cone raymarch meshes (keep actual light sources & glows)
      if (
        mat.transparent &&
        mat.blending === 2 &&
        mat.side === 1 &&
        !mat.depthWrite &&
        !mat.depthTest
      ) {
        return;
      }

      const tsl = extractTslMaterial(mat);
      if (tsl?.skipShellMask) return;

      let opacity = typeof mat.opacity === "number" ? mat.opacity : 1.0;
      if (tsl) {
        if (tsl.constOpacity !== null) {
          opacity *= Math.max(0, Math.min(1, tsl.constOpacity));
        } else if (tsl.evalOpacity) {
          const op = tsl.evalOpacity();
          if (op !== null) opacity *= Math.max(0, Math.min(1, op));
        }
      }

      const isTrans =
        mat.transparent === true ||
        opacity < 0.995 ||
        mat.blending === 2;

      const entry = this.allocDrawEntry(mesh, mat, tsl, groupStart, groupCount, distSq);
      if (isTrans) this.transList.push(entry);
      else this.opaqueList.push(entry);
    }

    private ensureSpriteQuad(): number {
      if (this.spriteQuadGeoId > 0) return this.spriteQuadGeoId;
      const v = new Float32Array(4 * 16);
      const corners = [
        [-0.5, -0.5, 0, 1],
        [0.5, -0.5, 1, 1],
        [0.5, 0.5, 1, 0],
        [-0.5, 0.5, 0, 0],
      ];
      for (let i = 0; i < 4; i++) {
        const b = i * 16;
        v[b + 0] = corners[i]![0]!;
        v[b + 1] = corners[i]![1]!;
        v[b + 2] = 0;
        v[b + 5] = 1;
        v[b + 6] = corners[i]![2]!;
        v[b + 7] = corners[i]![3]!;
        v[b + 8] = 1;
        v[b + 9] = 1;
        v[b + 10] = 1;
        v[b + 11] = 1;
        v[b + 12] = 1;
        v[b + 15] = 1;
      }
      const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
      this.spriteQuadGeoId = gxm.createGeometry(v, 4, idx, false);
      return this.spriteQuadGeoId;
    }

    private submitDrawEntry(
      entry: DrawEntry,
      _camX: number,
      _camY: number,
      _camZ: number,
      rx: number,
      ry: number,
      rz: number,
      ux: number,
      uy: number,
      uz: number,
    ) {
      const obj = entry.object;
      const mat = entry.material;
      const tsl = entry.tsl;

      // 1. Billboard `THREE.Sprite`
      if (obj.isSprite) {
        const qId = this.ensureSpriteQuad();
        if (qId <= 0) return;
        const mw = obj.matrixWorld.elements;
        const sx = Math.hypot(mw[0]!, mw[1]!, mw[2]!) || 1;
        const sy = Math.hypot(mw[4]!, mw[5]!, mw[6]!) || 1;
        const rot = typeof mat.rotation === "number" ? mat.rotation : 0;
        const c = Math.cos(rot), s = Math.sin(rot);
        const axX = (rx * c + ux * s) * sx;
        const axY = (ry * c + uy * s) * sx;
        const axZ = (rz * c + uz * s) * sx;
        const ayX = (-rx * s + ux * c) * sy;
        const ayY = (-ry * s + uy * c) * sy;
        const ayZ = (-rz * s + uz * c) * sy;

        const sm = this.spriteMat;
        sm[0] = axX; sm[1] = axY; sm[2] = axZ; sm[3] = 0;
        sm[4] = ayX; sm[5] = ayY; sm[6] = ayZ; sm[7] = 0;
        sm[8] = 0;   sm[9] = 0;   sm[10] = 1;  sm[11] = 0;
        sm[12] = mw[12]!; sm[13] = mw[13]!; sm[14] = mw[14]!; sm[15] = 1;

        this.meshBuf.set(sm, 0);
        const { texId, flags } = this.extractMaterial(mat, obj, this.meshBuf, 16, tsl);
        gxm.drawMesh(
          qId,
          texId,
          this.meshBuf,
          flags | FLAG_UNLIT | FLAG_DOUBLE_SIDED | FLAG_NO_CULL,
          0,
          0,
          0,
        );
        return;
      }

      // Check if material uses a DataArrayTexture (e.g. Canvas2D neon sign array)
      const primaryTex = mat.map ?? tsl?.map ?? null;
      let arrayAtlas: AtlasGrid | undefined;
      if (primaryTex?.isDataArrayTexture) {
        this.ensureTexture(primaryTex);
        arrayAtlas = this.texCache.get(primaryTex.uuid)?.atlas;
      }

      // 2. `THREE.BatchedMesh`
      if (obj.isBatchedMesh) {
        const geoId = this.ensureGeometry(obj.geometry, obj, mat, false, arrayAtlas);
        if (geoId <= 0) return;
        const instInfo = obj._instanceInfo as any[] | undefined;
        const geoInfo = obj._geometryInfo as any[] | undefined;
        const matData = obj._matricesTexture?.image?.data as Float32Array | undefined;
        if (!instInfo || !geoInfo || !matData) return;

        const { texId, mrTexId, emTexId, nrmTexId, flags } = this.extractMaterial(
          mat,
          obj,
          this.meshBuf,
          16,
          tsl,
        );
        const parentEl = obj.matrixWorld.elements;
        for (let i = 0; i < instInfo.length; i++) {
          const ii = instInfo[i];
          if (!ii || !ii.active || !ii.visible) continue;
          const gi = geoInfo[ii.geometryIndex];
          if (!gi || gi.count <= 0) continue;
          mat4Mul(this.batchedMat, parentEl, matData, i * 16);
          this.meshBuf.set(this.batchedMat, 0);
          gxm.drawMeshRange(
            geoId,
            gi.start ?? 0,
            gi.count,
            texId,
            this.meshBuf,
            flags,
            mrTexId,
            emTexId,
            nrmTexId,
          );
        }
        return;
      }

      // 3. `THREE.InstancedMesh` (retained native InstancePool + parent matrixWorld transform!)
      if (obj.isInstancedMesh) {
        const count = obj.count ?? 0;
        if (count <= 0 || !obj.instanceMatrix?.array) return;
        const geoId = this.ensureGeometry(obj.geometry, obj, mat, false, arrayAtlas);
        if (geoId <= 0) return;
        const { texId, flags } = this.extractMaterial(mat, obj, this.instBuf, 0, tsl);
        const poolId = this.ensureInstancePool(
          obj.uuid,
          obj.instanceMatrix,
          obj.instanceColor,
          count,
        );
        if (poolId > 0) {
          gxm.drawInstancePool(
            poolId,
            geoId,
            texId,
            count,
            this.instBuf,
            flags,
            obj.matrixWorld.elements,
          );
        }
        return;
      }

      // 4. `InstancedBufferGeometry` with `iPos` (`[x, y, z, scale]`, e.g. arena crowd)
      if (obj.geometry?.isInstancedBufferGeometry && obj.geometry.attributes?.iPos) {
        const iPos = obj.geometry.attributes.iPos;
        const count = Math.min(obj.geometry.instanceCount ?? iPos.count, iPos.count);
        if (count <= 0) return;
        const geoId = this.ensureGeometry(obj.geometry, obj, mat, false, arrayAtlas);
        if (geoId <= 0) return;
        const poolId = this.ensureIPosPool(obj.geometry.uuid, iPos, count);
        if (poolId > 0) {
          const { texId, flags } = this.extractMaterial(mat, obj, this.instBuf, 0, tsl);
          gxm.drawInstancePool(
            poolId,
            geoId,
            texId,
            count,
            this.instBuf,
            flags,
            obj.matrixWorld.elements,
          );
        }
        return;
      }

      // 5. `THREE.SkinnedMesh` (native ARMv7 retained skeletal skinning!)
      if (obj.isSkinnedMesh && obj.skeleton) {
        obj.skeleton.update?.();
        const geoId = this.ensureSkinnedGeometry(obj.geometry, mat);
        if (geoId <= 0) return;
        if (obj.skeleton.boneMatrices && obj.bindMatrix && obj.bindMatrixInverse) {
          gxm.updateSkinnedGeometry(
            geoId,
            obj.skeleton.boneMatrices,
            obj.bindMatrix.elements,
            obj.bindMatrixInverse.elements,
          );
        }
        this.meshBuf.set(obj.matrixWorld.elements, 0);
        const { texId, mrTexId, emTexId, nrmTexId, flags } = this.extractMaterial(
          mat,
          obj,
          this.meshBuf,
          16,
          tsl,
        );
        gxm.drawMesh(geoId, texId, this.meshBuf, flags, mrTexId, emTexId, nrmTexId);
        return;
      }

      // 6. Standard `THREE.Mesh` (with automatic spatial clustering for large static world meshes!)
      const hasSubRange = entry.groupCount > 0;
      const allowClusters = !hasSubRange && !(obj.geometry.groups?.length > 1);
      const geoId = this.ensureGeometry(obj.geometry, obj, mat, allowClusters, arrayAtlas);
      if (geoId <= 0) return;

      this.meshBuf.set(obj.matrixWorld.elements, 0);
      const { texId, mrTexId, emTexId, nrmTexId, flags } = this.extractMaterial(
        mat,
        obj,
        this.meshBuf,
        16,
        tsl,
      );

      if (hasSubRange) {
        gxm.drawMeshRange(
          geoId,
          entry.groupStart,
          entry.groupCount,
          texId,
          this.meshBuf,
          flags,
          mrTexId,
          emTexId,
          nrmTexId,
        );
      } else {
        gxm.drawMesh(geoId, texId, this.meshBuf, flags, mrTexId, emTexId, nrmTexId);
      }
    }

    private submitUnlitEntry(entry: DrawEntry) {
      const obj = entry.object;
      const mat = entry.material;
      const geoId = this.ensureGeometry(obj.geometry, obj, mat, false);
      if (geoId <= 0) return;

      let r = 1, gCol = 1, b = 1;
      if (mat.color && typeof mat.color.r === "number") {
        r = mat.color.r;
        gCol = mat.color.g;
        b = mat.color.b;
      }
      const opacity = typeof mat.opacity === "number" ? mat.opacity : 1;
      let prim = PRIM_POINTS;
      let pointSize = 3.0;
      const useVertCol = !!(mat.vertexColors || obj.geometry?.attributes?.color);
      let flags = FLAG_DEPTH_TEST | FLAG_DOUBLE_SIDED;
      if (mat.depthWrite) flags |= FLAG_DEPTH_WRITE;
      if (mat.blending === 2) flags |= FLAG_ADDITIVE;
      else if (mat.transparent || opacity < 0.995) flags |= FLAG_TRANSPARENT;

      if (obj.isPoints) {
        prim = PRIM_POINTS;
        flags |= FLAG_POINT_SPRITE;
        pointSize = Math.max(1.5, Math.min(12, typeof mat.size === "number" ? mat.size * 1.4 : 3));
      } else if (obj.isLineSegments) {
        prim = PRIM_LINES;
      } else {
        prim = PRIM_LINE_STRIP;
      }

      this.unlitBuf.set(obj.matrixWorld.elements, 0);
      this.unlitBuf[16] = r;
      this.unlitBuf[17] = gCol;
      this.unlitBuf[18] = b;
      this.unlitBuf[19] = opacity;
      this.unlitBuf[20] = pointSize;
      this.unlitBuf[21] = useVertCol ? 1.0 : 0.0;

      gxm.drawUnlit(geoId, prim, this.unlitBuf, flags);
    }

    private extractMaterial(
      mat: any,
      obj: any,
      out: Float32Array,
      off: number,
      preTsl?: ExtractedTslInfo | null,
    ): { texId: number; mrTexId: number; emTexId: number; nrmTexId: number; flags: number } {
      let mc = mat.__vitaMatCache;
      if (mc && mc.gen === this.curRenderGen) {
        out.set(mc.floats, off);
        const procFlag = obj.name ? (this.procByMeshName.get(obj.name) ?? 0) : 0;
        const mo = this.matOut;
        mo.texId = mc.texId;
        mo.mrTexId = mc.mrTexId;
        mo.emTexId = mc.emTexId;
        mo.nrmTexId = mc.nrmTexId;
        mo.flags = mc.baseFlags | procFlag;
        return mo;
      }

      const tsl = preTsl !== undefined ? preTsl : extractTslMaterial(mat);

      let r = mat.color?.r ?? 1;
      let gCol = mat.color?.g ?? 1;
      let b = mat.color?.b ?? 1;
      if (tsl) {
        if (tsl.constColor) {
          r *= tsl.constColor[0]!;
          gCol *= tsl.constColor[1]!;
          b *= tsl.constColor[2]!;
        } else if (tsl.evalColor && tsl.evalColor(this.tslRgb)) {
          r *= this.tslRgb[0]!;
          gCol *= this.tslRgb[1]!;
          b *= this.tslRgb[2]!;
        }
      }

      let opacity = typeof mat.opacity === "number" ? mat.opacity : 1;
      if (tsl) {
        if (tsl.constOpacity !== null) {
          opacity *= Math.max(0, Math.min(1, tsl.constOpacity));
        } else if (tsl.evalOpacity) {
          const op = tsl.evalOpacity();
          if (op !== null) opacity *= Math.max(0, Math.min(1, op));
        }
      }

      let er = 0, eg = 0, eb = 0;
      const ei = typeof mat.emissiveIntensity === "number" ? mat.emissiveIntensity : 1;
      if (mat.emissive && typeof mat.emissive.r === "number") {
        er = mat.emissive.r * ei;
        eg = mat.emissive.g * ei;
        eb = mat.emissive.b * ei;
      }
      if (tsl) {
        if (tsl.constEmissive) {
          er += tsl.constEmissive[0]!;
          eg += tsl.constEmissive[1]!;
          eb += tsl.constEmissive[2]!;
        } else if (tsl.evalEmissive && tsl.evalEmissive(this.tslRgb)) {
          er += this.tslRgb[0]!;
          eg += this.tslRgb[1]!;
          eb += this.tslRgb[2]!;
        }
      }

      let roughness = typeof mat.roughness === "number" ? mat.roughness : 0.55;
      let metalness = typeof mat.metalness === "number" ? mat.metalness : 0.0;
      let envInt = typeof mat.envMapIntensity === "number" ? mat.envMapIntensity : 0.85;

      if (tsl) {
        if (tsl.constRoughness !== null) {
          roughness = Math.max(0.04, Math.min(1, tsl.constRoughness));
        } else if (tsl.evalRoughness) {
          const rv = tsl.evalRoughness();
          if (rv !== null) roughness = Math.max(0.04, Math.min(1, rv));
        }
        if (tsl.constMetalness !== null) {
          metalness = Math.max(0, Math.min(1, tsl.constMetalness));
        } else if (tsl.evalMetalness) {
          const mv = tsl.evalMetalness();
          if (mv !== null) metalness = Math.max(0, Math.min(1, mv));
        }
      }

      const isBasic =
        !!(mat.isMeshBasicMaterial || mat.isMeshBasicNodeMaterial || mat.isSpriteMaterial || mat.isSpriteNodeMaterial);
      const isNormal = !!mat.isMeshNormalMaterial;
      if (mat.isMeshPhysicalMaterial || mat.isMeshPhysicalNodeMaterial) {
        const cc = typeof mat.clearcoat === "number" ? mat.clearcoat : 0;
        if (cc > 0) {
          roughness = Math.max(0.06, roughness * (1 - cc * 0.4));
          envInt *= 1 + cc * 0.4;
        }
      } else if (mat.isMeshLambertMaterial || mat.isMeshLambertNodeMaterial) {
        roughness = 0.9;
        metalness = 0;
        envInt = 0.15;
      }

      // For unlit basic materials with HDR colors > 1.0 (e.g. headlight/taillight/neon glows),
      // fold overflow into emissive so quarter-res HDR Bloom picks them up cleanly!
      if (isBasic && (r > 1.05 || gCol > 1.05 || b > 1.05)) {
        const peak = Math.max(r, gCol, b);
        er += (r - r / peak) * 0.55;
        eg += (gCol - gCol / peak) * 0.55;
        eb += (b - b / peak) * 0.55;
        r = Math.min(1.5, r);
        gCol = Math.min(1.5, gCol);
        b = Math.min(1.5, b);
      }

      const mapTex = mat.map ?? tsl?.map ?? null;
      const mrTex = mat.metalnessMap ?? mat.roughnessMap ?? tsl?.roughnessMap ?? null;
      const emTex = mat.emissiveMap ?? tsl?.emissiveMap ?? null;
      const nrmTex = mat.normalMap ?? tsl?.normalMap ?? null;

      let texId = 0, mrTexId = 0, emTexId = 0, nrmTexId = 0;
      let repX = 1, repY = 1, offX = 0, offY = 0;

      if (mapTex) {
        texId = this.ensureTexture(mapTex);
        if (mapTex.repeat) {
          repX = mapTex.repeat.x ?? 1;
          repY = mapTex.repeat.y ?? 1;
        }
        if (mapTex.offset) {
          offX = mapTex.offset.x ?? 0;
          offY = mapTex.offset.y ?? 0;
        }
      }
      if (tsl?.worldXzUv) {
        repX = tsl.uvScaleX;
        repY = tsl.uvScaleY;
      }
      if (mrTex && !isBasic) mrTexId = this.ensureTexture(mrTex);
      if (emTex) emTexId = this.ensureTexture(emTex);
      if (nrmTex && !isBasic) nrmTexId = this.ensureTexture(nrmTex);

      out[off + 0] = r;
      out[off + 1] = gCol;
      out[off + 2] = b;
      out[off + 3] = opacity;
      out[off + 4] = er;
      out[off + 5] = eg;
      out[off + 6] = eb;
      out[off + 7] = roughness;
      out[off + 8] = metalness;
      out[off + 9] = envInt;
      out[off + 10] = repX;
      out[off + 11] = repY;
      out[off + 12] = offX;
      out[off + 13] = offY;

      let flags = 0;
      if (mat.side === 2) flags |= FLAG_DOUBLE_SIDED;
      else if (mat.side === 1) flags |= FLAG_BACK_SIDE;
      if (mat.transparent === true || opacity < 0.995) flags |= FLAG_TRANSPARENT;
      if (mat.blending === 2) flags |= FLAG_ADDITIVE;
      if (mat.depthWrite !== false) flags |= FLAG_DEPTH_WRITE;
      if (mat.depthTest !== false) flags |= FLAG_DEPTH_TEST;
      if (isBasic) flags |= FLAG_UNLIT;
      if (isNormal) flags |= FLAG_NORMAL_VIS;
      if (tsl?.worldXzUv) flags |= FLAG_WORLD_XZ_UV;
      if ((typeof mat.alphaTest === "number" && mat.alphaTest > 0.01) && (flags & (FLAG_TRANSPARENT | FLAG_ADDITIVE)) === 0) {
        flags |= FLAG_ALPHA_TEST;
      }

      const baseFlags = flags;
      if (!mc) {
        mc = {
          gen: this.curRenderGen,
          floats: new Float32Array(14),
          texId,
          mrTexId,
          emTexId,
          nrmTexId,
          baseFlags,
        };
        mat.__vitaMatCache = mc;
      } else {
        mc.gen = this.curRenderGen;
        mc.texId = texId;
        mc.mrTexId = mrTexId;
        mc.emTexId = emTexId;
        mc.nrmTexId = nrmTexId;
        mc.baseFlags = baseFlags;
      }
      const mf = mc.floats;
      for (let k = 0; k < 14; k++) mf[k] = out[off + k]!;

      const procFlag = obj.name ? this.procByMeshName.get(obj.name) : undefined;
      if (procFlag) {
        flags |= procFlag;
      }

      const mo = this.matOut;
      mo.texId = texId;
      mo.mrTexId = mrTexId;
      mo.emTexId = emTexId;
      mo.nrmTexId = nrmTexId;
      mo.flags = flags;
      return mo;
    }

    private ensureInstancePool(
      uuid: string,
      instMatAttr: any,
      instColAttr: any,
      count: number,
    ): number {
      const matVer = instMatAttr.version ?? 0;
      const colVer = instColAttr?.version ?? -1;
      const cached = this.instPoolCache.get(uuid);
      if (cached && cached.matVer === matVer && cached.colVer === colVer && cached.count >= count) {
        return cached.poolId;
      }
      const mats = instMatAttr.array as Float32Array;
      const cols = instColAttr?.array instanceof Float32Array ? instColAttr.array : null;
      const poolId = gxm.upsertInstancePool(cached?.poolId ?? 0, mats, cols, count);
      if (poolId > 0) {
        this.instPoolCache.set(uuid, { poolId, matVer, colVer, count });
      }
      return poolId;
    }

    private ensureIPosPool(uuid: string, iPosAttr: any, count: number): number {
      const ver = iPosAttr.version ?? 0;
      const cached = this.instPoolCache.get(uuid);
      if (cached && cached.matVer === ver && cached.count === count) {
        return cached.poolId;
      }
      const mats = new Float32Array(count * 16);
      const arr = iPosAttr.array;
      const stride = iPosAttr.itemSize || 4;
      for (let i = 0; i < count; i++) {
        const b = i * 16;
        const si = i * stride;
        const x = arr[si] ?? 0;
        const y = arr[si + 1] ?? 0;
        const z = arr[si + 2] ?? 0;
        const s = stride >= 4 ? (arr[si + 3] ?? 1) : 1;
        mats[b + 0] = s;
        mats[b + 5] = s;
        mats[b + 10] = s;
        mats[b + 12] = x;
        mats[b + 13] = y;
        mats[b + 14] = z;
        mats[b + 15] = 1;
      }
      const poolId = gxm.upsertInstancePool(cached?.poolId ?? 0, mats, null, count);
      if (poolId > 0) {
        this.instPoolCache.set(uuid, { poolId, matVer: ver, colVer: 0, count });
      }
      return poolId;
    }

    private packInterleavedVertices(
      geo: any,
      mat: any,
      arrayAtlas?: AtlasGrid,
    ): { verts: Float32Array; vcount: number } | null {
      const pos = geo.attributes?.position;
      if (!pos || pos.count <= 0) return null;
      const vcount = pos.count;

      if (!geo.attributes.normal && typeof geo.computeVertexNormals === "function") {
        try { geo.computeVertexNormals(); } catch {}
      }
      const nrm = geo.attributes.normal;
      const uv = geo.attributes.uv;
      const tsl = extractTslMaterial(mat);
      const colAttrName = tsl?.customColorAttr ?? "color";
      const useVertColor = !!(
        mat?.vertexColors ||
        tsl?.hasVertexColorAttr ||
        tsl?.customColorAttr ||
        (geo.attributes.color && !mat?.map)
      );
      const col = useVertColor ? (geo.attributes[colAttrName] ?? geo.attributes.color) : null;
      const tan = geo.attributes.tangent;
      const neonAttr = arrayAtlas ? geo.attributes.neon : null;

      const out = new Float32Array(vcount * 16);
      const fastPos = !pos.isInterleavedBufferAttribute && pos.array instanceof Float32Array && pos.itemSize === 3 ? pos.array : null;
      const fastNrm = nrm && !nrm.isInterleavedBufferAttribute && nrm.array instanceof Float32Array && nrm.itemSize === 3 ? nrm.array : null;
      const fastUv = uv && !uv.isInterleavedBufferAttribute && uv.array instanceof Float32Array && uv.itemSize === 2 ? uv.array : null;
      const fastCol = col && !col.isInterleavedBufferAttribute && col.array instanceof Float32Array && !col.normalized ? col.array : null;
      const colSize = col?.itemSize ?? 0;

      for (let i = 0; i < vcount; i++) {
        const b = i * 16;
        if (fastPos) {
          const p3 = i * 3;
          out[b + 0] = fastPos[p3]!;
          out[b + 1] = fastPos[p3 + 1]!;
          out[b + 2] = fastPos[p3 + 2]!;
        } else {
          out[b + 0] = pos.getX(i);
          out[b + 1] = pos.getY(i);
          out[b + 2] = pos.getZ(i);
        }

        if (fastNrm) {
          const n3 = i * 3;
          out[b + 3] = fastNrm[n3]!;
          out[b + 4] = fastNrm[n3 + 1]!;
          out[b + 5] = fastNrm[n3 + 2]!;
        } else if (nrm) {
          out[b + 3] = nrm.getX(i);
          out[b + 4] = nrm.getY(i);
          out[b + 5] = nrm.getZ(i);
        } else {
          out[b + 4] = 1;
        }

        let u = 0, v = 0;
        if (fastUv) {
          const u2 = i * 2;
          u = fastUv[u2]!;
          v = 1 - fastUv[u2 + 1]!;
        } else if (uv) {
          u = uv.getX(i);
          v = 1 - uv.getY(i);
        }

        let rMul = 1, gMul = 1, bMul = 1;
        if (arrayAtlas && neonAttr) {
          const layer = Math.max(0, Math.min(arrayAtlas.depth - 1, Math.round(neonAttr.getX(i))));
          const colIdx = layer % arrayAtlas.cols;
          const rowIdx = Math.floor(layer / arrayAtlas.cols);
          const cu = Math.max(0.01, Math.min(0.99, u));
          const cv = Math.max(0.01, Math.min(0.99, 1 - v));
          u = (colIdx + cu) / arrayAtlas.cols;
          v = (rowIdx + cv) / arrayAtlas.rows;
          const glow = Math.max(0.6, Math.min(1.8, (neonAttr.getY?.(i) ?? 1) * 0.45));
          rMul = gMul = bMul = glow;
        }
        out[b + 6] = u;
        out[b + 7] = v;

        if (fastCol && colSize >= 3) {
          const ci = i * colSize;
          out[b + 8] = fastCol[ci]! * rMul;
          out[b + 9] = fastCol[ci + 1]! * gMul;
          out[b + 10] = fastCol[ci + 2]! * bMul;
          out[b + 11] = colSize >= 4 ? fastCol[ci + 3]! : 1;
        } else if (col) {
          out[b + 8] = col.getX(i) * rMul;
          out[b + 9] = (colSize >= 2 ? col.getY(i) : col.getX(i)) * gMul;
          out[b + 10] = (colSize >= 3 ? col.getZ(i) : col.getX(i)) * bMul;
          out[b + 11] = colSize >= 4 ? col.getW(i) : 1;
        } else {
          out[b + 8] = rMul;
          out[b + 9] = gMul;
          out[b + 10] = bMul;
          out[b + 11] = 1;
        }

        if (tan) {
          out[b + 12] = tan.getX(i);
          out[b + 13] = tan.getY(i);
          out[b + 14] = tan.getZ(i);
          out[b + 15] = tan.itemSize >= 4 ? tan.getW(i) : 1;
        } else {
          out[b + 12] = 1;
          out[b + 15] = 1;
        }
      }

      return { verts: out, vcount };
    }

    private extractIndices(geo: any): Uint16Array | Uint32Array | null {
      const idx = geo.index;
      if (!idx) return null;
      if (idx.array instanceof Uint16Array || idx.array instanceof Uint32Array) {
        return idx.array;
      }
      if (idx.array instanceof Uint8Array) {
        const out = new Uint16Array(idx.count);
        for (let i = 0; i < idx.count; i++) out[i] = idx.array[i]!;
        return out;
      }
      return null;
    }

    private unwrapAttrArray(attr: any): any {
      if (!attr) return null;
      return attr.isInterleavedBufferAttribute ? attr.data?.array ?? null : attr.array ?? null;
    }

    private classifyAttrKind(attr: any, rawIntegers = false): number {
      const a = this.unwrapAttrArray(attr);
      if (!a) return -1;
      let base = -1;
      if (a instanceof Float32Array) base = 0;
      else if (a instanceof Uint8Array || a instanceof Uint8ClampedArray) {
        base = !rawIntegers && attr.normalized ? 1 : 5;
      } else if (a instanceof Int8Array) {
        base = !rawIntegers && attr.normalized ? 2 : -1;
      } else if (a instanceof Uint16Array) {
        base = !rawIntegers && attr.normalized ? 3 : 6;
      } else if (a instanceof Int16Array) {
        base = !rawIntegers && attr.normalized ? 4 : 7;
      }
      if (base < 0) return -1;
      if (attr.isInterleavedBufferAttribute) {
        const stride = attr.data?.stride ?? attr.itemSize ?? 0;
        const offset = attr.offset ?? 0;
        if (stride <= 0 || stride > 65535 || offset < 0 || offset > 255) return -1;
        if (stride === attr.itemSize && offset === 0) return base;
        return ((stride & 0xffff) << 16) | ((offset & 0xff) << 8) | base;
      }
      return base;
    }

    private releaseCachedGeo(uuid: string, entry: CachedGeo): void {
      this.geoCache.delete(uuid);
      if (entry.shared) {
        entry.shared.refs--;
        if (entry.shared.refs <= 0) {
          gxm.disposeGeometry(entry.shared.id);
        }
      } else if (entry.id > 0) {
        gxm.disposeGeometry(entry.id);
      }
    }

    private hookGeoDispose(geo: any, entry: CachedGeo): void {
      if (entry.disposeHooked || typeof geo.addEventListener !== "function") return;
      entry.disposeHooked = true;
      const uuid = geo.uuid;
      const onDispose = () => {
        geo.removeEventListener?.("dispose", onDispose);
        const cur = this.geoCache.get(uuid);
        if (cur) this.releaseCachedGeo(uuid, cur);
      };
      geo.addEventListener("dispose", onDispose);
    }

    private hookTexDispose(tex: any, slot: CachedTex): void {
      if (slot.disposeHooked || typeof tex.addEventListener !== "function") return;
      slot.disposeHooked = true;
      const uuid = tex.uuid;
      const onDispose = () => {
        tex.removeEventListener?.("dispose", onDispose);
        const cur = this.texCache.get(uuid);
        if (cur) {
          this.texCache.delete(uuid);
          if (cur.id > 0) gxm.disposeTexture(cur.id);
        }
      };
      tex.addEventListener("dispose", onDispose);
    }

    private tryPackNativeAttrs(
      geo: any,
      mat: any,
    ): {
      vcount: number;
      posArr: any; posKind: number;
      nrmArr: any; nrmKind: number;
      uvArr: any; uvKind: number;
      colArr: any; colKind: number; colSize: number;
    } | null {
      if (!gxm?.createGeometryAttrs) return null;
      const pos = geo.attributes?.position;
      if (!pos || pos.count <= 0 || pos.itemSize !== 3) return null;
      const posKind = this.classifyAttrKind(pos);
      if (posKind < 0) return null;

      const nrm = geo.attributes.normal;
      let nrmArr: any = null, nrmKind = 0;
      if (nrm) {
        if (nrm.itemSize !== 3) return null;
        nrmKind = this.classifyAttrKind(nrm);
        if (nrmKind < 0) return null;
        nrmArr = this.unwrapAttrArray(nrm);
      }

      const uv = geo.attributes.uv;
      let uvArr: any = null, uvKind = 0;
      if (uv) {
        if (uv.itemSize !== 2) return null;
        uvKind = this.classifyAttrKind(uv);
        if (uvKind < 0) return null;
        uvArr = this.unwrapAttrArray(uv);
      }

      const tsl = extractTslMaterial(mat);
      const colAttrName = tsl?.customColorAttr ?? "color";
      const useVertColor = !!(
        mat?.vertexColors ||
        tsl?.hasVertexColorAttr ||
        tsl?.customColorAttr ||
        (geo.attributes.color && !mat?.map)
      );
      const col = useVertColor ? (geo.attributes[colAttrName] ?? geo.attributes.color) : null;
      let colArr: any = null, colKind = 0, colSize = 0;
      if (col) {
        colKind = this.classifyAttrKind(col);
        if (colKind < 0) return null;
        colArr = this.unwrapAttrArray(col);
        colSize = col.itemSize || 3;
      }

      return {
        vcount: pos.count,
        posArr: this.unwrapAttrArray(pos), posKind,
        nrmArr, nrmKind,
        uvArr, uvKind,
        colArr, colKind, colSize,
      };
    }

    private ensureGeometry(
      geo: any,
      _obj: any,
      mat: any,
      allowClusters: boolean,
      arrayAtlas?: AtlasGrid,
    ): number {
      if (!geo?.uuid) return 0;
      const pos = geo.attributes?.position;
      if (!pos) return 0;
      const posVer = pos.version ?? 0;
      const colVer = geo.attributes?.color?.version ?? -1;
      const uvVer = geo.attributes?.uv?.version ?? -1;
      const atlasDepth = arrayAtlas?.depth ?? 0;

      const existing = this.geoCache.get(geo.uuid);
      if (
        existing &&
        existing.atlasDepth === atlasDepth &&
        existing.posVer === posVer &&
        existing.colVer === colVer &&
        existing.uvVer === uvVer
      ) {
        return existing.id;
      }

      const indices = this.extractIndices(geo);
      const nativeAttrs = !arrayAtlas ? this.tryPackNativeAttrs(geo, mat) : null;

      // 1. In-place dynamic update if VBO already exists and is not shared across clones!
      if (
        existing &&
        !existing.shared &&
        existing.atlasDepth === atlasDepth &&
        existing.vertCount === pos.count
      ) {
        if (nativeAttrs && gxm.updateGeometryAttrs) {
          const ok = gxm.updateGeometryAttrs(
            existing.id,
            nativeAttrs.vcount,
            nativeAttrs.posArr, nativeAttrs.posKind,
            nativeAttrs.nrmArr, nativeAttrs.nrmKind,
            nativeAttrs.uvArr, nativeAttrs.uvKind,
            nativeAttrs.colArr, nativeAttrs.colKind, nativeAttrs.colSize,
          );
          if (ok !== false) {
            existing.posVer = posVer;
            existing.colVer = colVer;
            existing.uvVer = uvVer;
            return existing.id;
          }
        } else {
          const packed = this.packInterleavedVertices(geo, mat, arrayAtlas);
          if (!packed) return 0;
          const ok = gxm.updateGeometry(existing.id, packed.verts, packed.vcount);
          if (ok !== false) {
            existing.posVer = posVer;
            existing.colVer = colVer;
            existing.uvVer = uvVer;
            return existing.id;
          }
        }
      }

      if (existing) {
        this.releaseCachedGeo(geo.uuid, existing);
      }

      // 2. Check if another cloned BufferGeometry already uploaded this exact underlying TypedArray!
      const canShare =
        atlasDepth === 0 &&
        posVer === 0 &&
        pos.array &&
        typeof pos.array === "object";
      if (canShare) {
        const colArrRef = nativeAttrs ? nativeAttrs.colArr : geo.attributes?.color?.array ?? null;
        const uvArrRef = geo.attributes?.uv?.array ?? null;
        const list = this.sharedVbos.get(pos.array);
        if (list) {
          for (let i = 0; i < list.length; i++) {
            const s = list[i]!;
            if (
              s.refs > 0 &&
              s.vertCount === pos.count &&
              s.allowClusters === allowClusters &&
              s.colArr === colArrRef &&
              s.uvArr === uvArrRef &&
              s.idxArr === indices
            ) {
              s.refs++;
              const entry: CachedGeo = {
                id: s.id,
                posVer,
                colVer,
                uvVer,
                vertCount: pos.count,
                skinned: false,
                atlasDepth: 0,
                shared: s,
              };
              this.geoCache.set(geo.uuid, entry);
              this.hookGeoDispose(geo, entry);
              return s.id;
            }
          }
        }
      }

      // 3. Create new GXM VBO (preferring zero-JS-loop native ARMv7 Rust packer!)
      let id = 0;
      let vcount = pos.count;
      if (nativeAttrs) {
        id = gxm.createGeometryAttrs(
          nativeAttrs.vcount,
          nativeAttrs.posArr, nativeAttrs.posKind,
          nativeAttrs.nrmArr, nativeAttrs.nrmKind,
          nativeAttrs.uvArr, nativeAttrs.uvKind,
          nativeAttrs.colArr, nativeAttrs.colKind, nativeAttrs.colSize,
          indices,
          allowClusters,
        );
      } else {
        const packed = this.packInterleavedVertices(geo, mat, arrayAtlas);
        if (!packed) return 0;
        vcount = packed.vcount;
        id = gxm.createGeometry(packed.verts, packed.vcount, indices, allowClusters);
      }

      if (id > 0) {
        let shared: SharedVbo | undefined;
        if (canShare) {
          shared = {
            id,
            refs: 1,
            vertCount: vcount,
            allowClusters,
            colArr: nativeAttrs ? nativeAttrs.colArr : geo.attributes?.color?.array ?? null,
            uvArr: geo.attributes?.uv?.array ?? null,
            idxArr: indices,
          };
          const list = this.sharedVbos.get(pos.array) ?? [];
          list.push(shared);
          this.sharedVbos.set(pos.array, list);
        }
        const entry: CachedGeo = {
          id,
          posVer,
          colVer,
          uvVer,
          vertCount: vcount,
          skinned: false,
          atlasDepth,
          shared,
        };
        this.geoCache.set(geo.uuid, entry);
        this.hookGeoDispose(geo, entry);
      }
      return id;
    }

    private ensureSkinnedGeometry(geo: any, mat: any): number {
      if (!geo?.uuid) return 0;
      const existing = this.geoCache.get(geo.uuid);
      if (existing && existing.skinned) return existing.id;

      const si = geo.attributes?.skinIndex;
      const sw = geo.attributes?.skinWeight;
      if (!si || !sw) {
        return this.ensureGeometry(geo, null, mat, false);
      }

      const indices = this.extractIndices(geo);
      const nativeAttrs = this.tryPackNativeAttrs(geo, mat);
      const siKind = this.classifyAttrKind(si, true);
      const swKind = this.classifyAttrKind(sw, false);

      let id = 0;
      let vcount = geo.attributes?.position?.count ?? 0;

      if (
        nativeAttrs &&
        gxm?.createSkinnedGeometryAttrs &&
        siKind >= 0 &&
        swKind >= 0 &&
        si.itemSize === 4 &&
        sw.itemSize === 4
      ) {
        if (existing) this.releaseCachedGeo(geo.uuid, existing);
        id = gxm.createSkinnedGeometryAttrs(
          nativeAttrs.vcount,
          nativeAttrs.posArr, nativeAttrs.posKind,
          nativeAttrs.nrmArr, nativeAttrs.nrmKind,
          nativeAttrs.uvArr, nativeAttrs.uvKind,
          nativeAttrs.colArr, nativeAttrs.colKind, nativeAttrs.colSize,
          indices,
          this.unwrapAttrArray(si), siKind,
          this.unwrapAttrArray(sw), swKind,
        );
        vcount = nativeAttrs.vcount;
      } else {
        const packed = this.packInterleavedVertices(geo, mat);
        if (!packed) return 0;
        vcount = packed.vcount;
        const skinIdx = new Uint16Array(vcount * 4);
        const skinWgt = new Float32Array(vcount * 4);
        for (let i = 0; i < vcount; i++) {
          const b = i * 4;
          skinIdx[b + 0] = si.getX(i);
          skinIdx[b + 1] = si.getY(i);
          skinIdx[b + 2] = si.getZ(i);
          skinIdx[b + 3] = si.getW(i);
          const w0 = sw.getX(i), w1 = sw.getY(i), w2 = sw.getZ(i), w3 = sw.getW(i);
          const sum = w0 + w1 + w2 + w3;
          const inv = sum > 1e-5 ? 1 / sum : 1;
          skinWgt[b + 0] = w0 * inv;
          skinWgt[b + 1] = w1 * inv;
          skinWgt[b + 2] = w2 * inv;
          skinWgt[b + 3] = w3 * inv;
        }
        if (existing) this.releaseCachedGeo(geo.uuid, existing);
        id = gxm.createSkinnedGeometry(packed.verts, vcount, indices, skinIdx, skinWgt);
      }

      if (id > 0) {
        const entry: CachedGeo = {
          id,
          posVer: 0,
          colVer: 0,
          uvVer: 0,
          vertCount: vcount,
          skinned: true,
          atlasDepth: 0,
        };
        this.geoCache.set(geo.uuid, entry);
        this.hookGeoDispose(geo, entry);
      }
      return id;
    }

    private ensureTexture(tex: any): number {
      if (!tex?.uuid) return 0;
      const ver = tex.version ?? 0;
      const repeatU = tex.wrapS === 1000;
      const repeatV = tex.wrapT === 1000;
      const linear = tex.magFilter !== 1003;

      const existing = this.texCache.get(tex.uuid);
      const img = tex.image ?? tex.source?.data;

      // 1. Pre-uploaded native GXM ImageBitmap (`img.__gxmTexId`)!
      if (img?.__gxmTexId > 0) {
        const id = img.__gxmTexId as number;
        if (!existing || existing.id !== id) {
          gxm.setTextureSampling?.(id, repeatU, repeatV, linear);
          const slot: CachedTex = { id, ver, pendingReqId: 0 };
          this.texCache.set(tex.uuid, slot);
          this.hookTexDispose(tex, slot);
        }
        return id;
      }

      // 2. Software 2D Canvas (`img.__vitaSurface`)
      if (img?.__vitaSurface) {
        img.__usedAsThreeTexture = true;
        const surf = img.__vitaSurface;
        const surfVer = ver + surf.version;
        if (existing && existing.id > 0 && existing.ver === surfVer) {
          return existing.id;
        }
        const raw = new Uint8Array(surf.data.buffer, surf.data.byteOffset, surf.data.byteLength);
        if (existing && existing.id > 0) {
          if (gxm.updateTexture?.(existing.id, raw, surf.width, surf.height)) {
            existing.ver = surfVer;
            return existing.id;
          }
          gxm.disposeTexture(existing.id);
        }
        const id = gxm.createTexture(raw, surf.width, surf.height, repeatU, linear);
        if (id > 0) {
          gxm.setTextureSampling?.(id, repeatU, repeatV, linear);
          const slot: CachedTex = { id, ver: surfVer, pendingReqId: 0 };
          this.texCache.set(tex.uuid, slot);
          this.hookTexDispose(tex, slot);
        }
        return id;
      }

      if (existing) {
        if (existing.id > 0 && existing.ver === ver) return existing.id;
        if (existing.pendingReqId > 0) return existing.id;
      }

      // 3. `DataArrayTexture` -> pack layers into a single 2D GXM atlas texture!
      if (tex.isDataArrayTexture && img?.data && img.width > 0 && img.height > 0 && img.depth > 0) {
        const { packed, atlasW, atlasH, grid } = packDataArrayAtlas(img, 512);
        if (existing?.id) gxm.disposeTexture(existing.id);
        const id = gxm.createTexture(packed, atlasW, atlasH, false, true);
        if (id > 0) {
          const slot: CachedTex = { id, ver, pendingReqId: 0, atlas: grid };
          this.texCache.set(tex.uuid, slot);
          this.hookTexDispose(tex, slot);
        }
        return id;
      }

      // 4. `DataTexture` / raw `{ data, width, height }`
      if (img?.data && img.width > 0 && img.height > 0) {
        let bytes: Uint8Array | null = null;
        if (img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray) {
          bytes = new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
        } else if (img.data instanceof Float32Array) {
          bytes = new Uint8Array(img.data.length);
          for (let i = 0; i < img.data.length; i++) {
            bytes[i] = Math.max(0, Math.min(255, Math.round(img.data[i]! * 255)));
          }
        }
        if (bytes) {
          if (existing?.id) gxm.disposeTexture(existing.id);
          const id = gxm.createTexture(bytes, img.width, img.height, repeatU, linear);
          if (id > 0) {
            gxm.setTextureSampling?.(id, repeatU, repeatV, linear);
            const slot: CachedTex = { id, ver, pendingReqId: 0 };
            this.texCache.set(tex.uuid, slot);
            this.hookTexDispose(tex, slot);
          }
          return id;
        }
      }

      // 5. HTMLImageElement with URL (`img.__srcUrl`) -> kick off background native fetch+decode!
      if (img?.__srcUrl && gxm.fetchTextureStart) {
        const reqId = gxm.fetchTextureStart(
          img.__srcUrl,
          hooks.getMaxTextureDim(),
          tex.flipY !== false,
          repeatU,
          linear,
        );
        if (reqId > 0) {
          const slot: CachedTex = { id: existing?.id ?? 0, ver, pendingReqId: reqId };
          this.texCache.set(tex.uuid, slot);
          this.hookTexDispose(tex, slot);
          pendingAsyncTextures.set(reqId, ({ texId, width, height }) => {
            slot.pendingReqId = 0;
            if (texId > 0) {
              gxm.setTextureSampling?.(texId, repeatU, repeatV, linear);
              slot.id = texId;
              img.__gxmTexId = texId;
              img.width = width;
              img.height = height;
            }
          });
        }
      }

      return existing?.id ?? 0;
    }
  }

  g.__threeRTCreateRenderer = VitaThreeRenderer;
}

function packDataArrayAtlas(
  img: { data: Uint8Array | Uint8ClampedArray; width: number; height: number; depth: number },
  maxAtlasDim: number,
): { packed: Uint8Array; atlasW: number; atlasH: number; grid: AtlasGrid } {
  const depth = Math.max(1, img.depth);
  const cols = Math.ceil(Math.sqrt(depth));
  const rows = Math.ceil(depth / cols);
  const cellW = Math.max(8, Math.min(img.width, Math.floor(maxAtlasDim / cols)));
  const cellH = Math.max(8, Math.min(img.height, Math.floor(maxAtlasDim / rows)));
  const atlasW = cols * cellW;
  const atlasH = rows * cellH;
  const packed = new Uint8Array(atlasW * atlasH * 4);
  const packed32 = new Uint32Array(packed.buffer);
  const canSrc32 = (img.data.byteOffset & 3) === 0 && img.data.byteLength >= depth * img.width * img.height * 4;
  const src32 = canSrc32
    ? new Uint32Array(img.data.buffer, img.data.byteOffset, depth * img.width * img.height)
    : null;
  const layerPixels = img.width * img.height;
  const layerStride = layerPixels * 4;

  for (let d = 0; d < depth; d++) {
    const col = d % cols;
    const row = Math.floor(d / cols);
    const ox = col * cellW;
    const oy = row * cellH;
    if (src32) {
      const lPixBase = d * layerPixels;
      for (let cy = 0; cy < cellH; cy++) {
        const sy = Math.min(img.height - 1, ((cy * img.height) / cellH) | 0);
        const sRow = lPixBase + sy * img.width;
        const dRow = (oy + cy) * atlasW + ox;
        for (let cx = 0; cx < cellW; cx++) {
          const sx = Math.min(img.width - 1, ((cx * img.width) / cellW) | 0);
          packed32[dRow + cx] = src32[sRow + sx]!;
        }
      }
    } else {
      const lBase = d * layerStride;
      for (let cy = 0; cy < cellH; cy++) {
        const sy = Math.min(img.height - 1, Math.floor((cy * img.height) / cellH));
        for (let cx = 0; cx < cellW; cx++) {
          const sx = Math.min(img.width - 1, Math.floor((cx * img.width) / cellW));
          const si = lBase + (sy * img.width + sx) * 4;
          const di = ((oy + cy) * atlasW + (ox + cx)) * 4;
          packed[di] = img.data[si] ?? 0;
          packed[di + 1] = img.data[si + 1] ?? 0;
          packed[di + 2] = img.data[si + 2] ?? 0;
          packed[di + 3] = img.data[si + 3] ?? 255;
        }
      }
    }
  }
  return { packed, atlasW, atlasH, grid: { cols, rows, depth } };
}
