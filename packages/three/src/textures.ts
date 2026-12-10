// Texture synchronization for `@threert/three`:
//   - Zero-copy native `threert-canvas2d` bitmaps (`_imageId` / `_surfaceId` on `Image`, `ImageBitmap`, `HTMLCanvasElement`)
//   - Live in-place `StreamTexture` updates for `THREE.CanvasTexture` / dynamic textures (zero scene rebuilds)
//   - `THREE.DataTexture` (`UnsignedByteType`, `FloatType` RGBA32F, `HalfFloatType` RGBA16F)
//   - Standard browser `<canvas>` 2D fallback for `renderer/web` (wasm32)

import * as THREE from "three";
import { EQUIRECT_SOURCE_KEY } from "./addons.ts";
import type { PathEngine, TextureDesc, Vec2 } from "./types.ts";

interface CachedTex {
  id: number;
  version: number;
  descKey: string;
  streamName: string | null;
  width: number;
  height: number;
}

interface NativeBitmapImage {
  _imageId?: number;
  _surfaceId?: number;
  _context?: {
    _id?: number;
    _surfaceId?: number;
    _readPixelsForExport?: () => { data: Uint8Array; width: number; height: number } | null;
  };
  width?: number;
  height?: number;
  naturalWidth?: number;
  naturalHeight?: number;
  data?: ArrayBufferView;
}

/** Unwraps `PMREMGenerator` render-target textures back to their underlying equirectangular `THREE.Texture`. */
export function unwrapEquirectTexture(texture: THREE.Texture | null | undefined): THREE.Texture | null {
  if (!texture) return null;
  const wrapped = texture.userData?.[EQUIRECT_SOURCE_KEY] as THREE.Texture | undefined;
  return wrapped ?? texture;
}

function nativeBitmapId(img: unknown): { id: number; width: number; height: number; isCanvas: boolean } | null {
  if (!img || typeof img !== "object") return null;
  const s = img as NativeBitmapImage;
  if (typeof s._imageId === "number" && s._imageId > 0) {
    return {
      id: s._imageId,
      width: (s.naturalWidth ?? s.width ?? 0) | 0,
      height: (s.naturalHeight ?? s.height ?? 0) | 0,
      isCanvas: false,
    };
  }
  if (typeof s._surfaceId === "number" && s._surfaceId > 0) {
    return { id: s._surfaceId, width: (s.width ?? 0) | 0, height: (s.height ?? 0) | 0, isCanvas: true };
  }
  if (s._context && typeof s._context._surfaceId === "number" && s._context._surfaceId > 0) {
    return { id: s._context._surfaceId, width: (s.width ?? 0) | 0, height: (s.height ?? 0) | 0, isCanvas: true };
  }
  if (s._context && typeof s._context._id === "number" && s._context._id > 0) {
    return { id: s._context._id, width: (s.width ?? 0) | 0, height: (s.height ?? 0) | 0, isCanvas: true };
  }
  return null;
}

function packDataTexturePixels(
  tex: THREE.Texture,
): { width: number; height: number; format: "rgba8" | "rgba16f" | "rgba32f"; bytes: Uint8Array } | null {
  const img = tex.image as { data?: ArrayBufferView; width?: number; height?: number } | null | undefined;
  if (!img || !img.data || !ArrayBuffer.isView(img.data)) return null;
  const width = (img.width ?? 0) | 0;
  const height = (img.height ?? 0) | 0;
  if (width <= 0 || height <= 0) return null;
  const pixelCount = width * height;
  const raw = img.data;

  // 1. FloatType -> RGBA32F (16 bytes/pixel)
  if (tex.type === THREE.FloatType && raw instanceof Float32Array) {
    if (raw.length === pixelCount * 4) {
      return {
        width,
        height,
        format: "rgba32f",
        bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      };
    }
    if (raw.length === pixelCount * 3) {
      const out = new Float32Array(pixelCount * 4);
      for (let i = 0; i < pixelCount; i++) {
        out[i * 4] = raw[i * 3]!;
        out[i * 4 + 1] = raw[i * 3 + 1]!;
        out[i * 4 + 2] = raw[i * 3 + 2]!;
        out[i * 4 + 3] = 1.0;
      }
      return { width, height, format: "rgba32f", bytes: new Uint8Array(out.buffer) };
    }
  }

  // 2. HalfFloatType -> RGBA16F (8 bytes/pixel)
  if (tex.type === THREE.HalfFloatType && raw instanceof Uint16Array) {
    if (raw.length === pixelCount * 4) {
      return {
        width,
        height,
        format: "rgba16f",
        bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      };
    }
    if (raw.length === pixelCount * 3) {
      const out = new Uint16Array(pixelCount * 4);
      for (let i = 0; i < pixelCount; i++) {
        out[i * 4] = raw[i * 3]!;
        out[i * 4 + 1] = raw[i * 3 + 1]!;
        out[i * 4 + 2] = raw[i * 3 + 2]!;
        out[i * 4 + 3] = 0x3c00; // 1.0 in IEEE 754 binary16
      }
      return { width, height, format: "rgba16f", bytes: new Uint8Array(out.buffer) };
    }
  }

  // 3. UnsignedByteType -> RGBA8 (4 bytes/pixel)
  if (raw instanceof Uint8Array || raw instanceof Uint8ClampedArray) {
    if (raw.length === pixelCount * 4) {
      return {
        width,
        height,
        format: "rgba8",
        bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      };
    }
    if (raw.length === pixelCount * 3) {
      const out = new Uint8Array(pixelCount * 4);
      for (let i = 0; i < pixelCount; i++) {
        out[i * 4] = raw[i * 3]!;
        out[i * 4 + 1] = raw[i * 3 + 1]!;
        out[i * 4 + 2] = raw[i * 3 + 2]!;
        out[i * 4 + 3] = 255;
      }
      return { width, height, format: "rgba8", bytes: out };
    }
    if (raw.length === pixelCount) {
      const out = new Uint8Array(pixelCount * 4);
      for (let i = 0; i < pixelCount; i++) {
        const v = raw[i]!;
        out[i * 4] = v;
        out[i * 4 + 1] = v;
        out[i * 4 + 2] = v;
        out[i * 4 + 3] = 255;
      }
      return { width, height, format: "rgba8", bytes: out };
    }
  }

  return null;
}

function readDomImagePixels(img: unknown): { width: number; height: number; bytes: Uint8Array } | null {
  if (!img || typeof img !== "object" || typeof document === "undefined") return null;
  const s = img as NativeBitmapImage & { getContext?: (id: string) => CanvasRenderingContext2D | null };
  if (s._context && typeof s._context._readPixelsForExport === "function") {
    const exp = s._context._readPixelsForExport();
    if (exp) return { width: exp.width, height: exp.height, bytes: exp.data };
  }
  const w = (s.naturalWidth ?? s.width ?? 0) | 0;
  const h = (s.naturalHeight ?? s.height ?? 0) | 0;
  if (w <= 0 || h <= 0) return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img as CanvasImageSource, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    return { width: w, height: h, bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
  } catch {
    return null;
  }
}

export class TextureSync {
  private readonly engine: PathEngine;
  private readonly allocId: () => number;
  private readonly cache = new Map<string, CachedTex>();

  constructor(engine: PathEngine, allocId: () => number) {
    this.engine = engine;
    this.allocId = allocId;
  }

  get count(): number {
    return this.cache.size;
  }

  clear(): void {
    this.cache.clear();
  }

  /**
   * Synchronizes a `THREE.Texture` for a given semantic slot (`defaultSrgb = true` for color/emissive maps,
   * `false` for normal/roughness/metalness/ao/transmission/HDRI).
   * Returns `{ id, updated }` or `undefined` when the texture has no usable image data yet.
   */
  syncTexture(rawTex: THREE.Texture | null | undefined, defaultSrgb: boolean): { id: number; updated: boolean } | undefined {
    const tex = unwrapEquirectTexture(rawTex);
    if (!tex) return undefined;

    const srgb =
      tex.colorSpace === THREE.SRGBColorSpace
        ? true
        : tex.colorSpace === THREE.LinearSRGBColorSpace
          ? false
          : defaultSrgb;
    const wrap = tex.wrapS !== THREE.ClampToEdgeWrapping || tex.wrapT !== THREE.ClampToEdgeWrapping;
    const repeat: Vec2 = [tex.repeat.x, tex.repeat.y];
    const offset: Vec2 = [tex.offset.x, tex.offset.y];
    // Unified row orientation invariant:
    // In Three.js, `tex.flipY === true` means memory row 0 is the TOP (+Y / v=1);
    // `tex.flipY === false` means memory row 0 is the BOTTOM (-Y / v=0).
    // ThreeRT's `api::texture` `flipY` flag means "source row 0 is the bottom".
    const flipY = !tex.flipY;

    const cacheKey = `${tex.uuid}:${srgb ? 1 : 0}`;
    const descKey = `${srgb}:${wrap}:${flipY}:${repeat[0]},${repeat[1]}:${offset[0]},${offset[1]}`;
    const existing = this.cache.get(cacheKey);
    if (existing && existing.version === tex.version && existing.descKey === descKey) {
      return { id: existing.id, updated: false };
    }

    const isCanvasTex =
      (tex as THREE.CanvasTexture).isCanvasTexture === true ||
      Boolean(tex.userData?.stream);

    // Explicit asset URI shortcut (`tex.userData.uri`)
    if (typeof tex.userData?.uri === "string" && tex.userData.uri.length > 0 && !tex.image) {
      const id = existing?.id ?? this.allocId();
      const desc: TextureDesc = { uri: tex.userData.uri, srgb, wrap, repeat, offset };
      this.engine.texture(id, desc, null);
      this.cache.set(cacheKey, { id, version: tex.version, descKey, streamName: null, width: 0, height: 0 });
      return { id, updated: true };
    }

    // 1. Native `threert-canvas2d` zero-copy bitmap handle (`Image`, `ImageBitmap`, `HTMLCanvasElement`)
    const bmp = nativeBitmapId(tex.image);
    if (bmp && bmp.width > 0 && bmp.height > 0 && this.engine.bitmapTexture) {
      const id = existing?.id ?? this.allocId();
      const streamName = isCanvasTex || bmp.isCanvas ? `c2d_${id}` : null;

      // Fast in-place stream update when dimensions & UV settings have not changed!
      if (
        existing &&
        streamName &&
        existing.streamName === streamName &&
        existing.width === bmp.width &&
        existing.height === bmp.height &&
        existing.descKey === descKey &&
        !flipY &&
        this.engine.writeStream?.(streamName, bmp.width, bmp.height, null, bmp.id)
      ) {
        existing.version = tex.version;
        return { id, updated: true };
      }

      const desc: TextureDesc = {
        size: [bmp.width, bmp.height],
        flipY,
        ...(streamName ? { stream: streamName } : {}),
        srgb,
        wrap,
        repeat,
        offset,
      };
      this.engine.bitmapTexture(id, desc, bmp.id);
      this.cache.set(cacheKey, {
        id,
        version: tex.version,
        descKey,
        streamName,
        width: bmp.width,
        height: bmp.height,
      });
      return { id, updated: true };
    }

    // 2. TypedArray `DataTexture` (RGBA8, RGBA16F, RGBA32F)
    const packed = packDataTexturePixels(tex);
    if (packed) {
      const id = existing?.id ?? this.allocId();
      const streamName = isCanvasTex && packed.format === "rgba8" ? `stream_${id}` : null;
      if (
        existing &&
        streamName &&
        existing.streamName === streamName &&
        existing.width === packed.width &&
        existing.height === packed.height &&
        existing.descKey === descKey &&
        !flipY &&
        this.engine.writeStream?.(streamName, packed.width, packed.height, packed.bytes)
      ) {
        existing.version = tex.version;
        return { id, updated: true };
      }
      const desc: TextureDesc = {
        size: [packed.width, packed.height],
        format: packed.format,
        flipY,
        ...(streamName ? { stream: streamName } : {}),
        srgb,
        wrap,
        repeat,
        offset,
      };
      this.engine.texture(id, desc, packed.bytes);
      this.cache.set(cacheKey, {
        id,
        version: tex.version,
        descKey,
        streamName,
        width: packed.width,
        height: packed.height,
      });
      return { id, updated: true };
    }

    // 3. Browser / DOM 2D canvas readback fallback (`HTMLImageElement`, `ImageBitmap`, `HTMLCanvasElement`)
    const domPixels = readDomImagePixels(tex.image);
    if (domPixels) {
      const id = existing?.id ?? this.allocId();
      const streamName = isCanvasTex ? `stream_${id}` : null;
      const desc: TextureDesc = {
        size: [domPixels.width, domPixels.height],
        flipY,
        ...(streamName ? { stream: streamName } : {}),
        srgb,
        wrap,
        repeat,
        offset,
      };
      this.engine.texture(id, desc, domPixels.bytes);
      this.cache.set(cacheKey, {
        id,
        version: tex.version,
        descKey,
        streamName,
        width: domPixels.width,
        height: domPixels.height,
      });
      return { id, updated: true };
    }

    return undefined;
  }
}
