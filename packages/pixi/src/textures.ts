// Pixi textures as the engine's. A picture that is loaded (an image, a buffer) is uploaded once. One that Pixi draws
// (a `RenderTexture`) is live: it stays on the GPU, and every frame the path tracer sees what is in it.

import { SHARED_DEFAULT_TEXTURES } from "@pixi/3d";
import type { Texture, TextureSource, WebGPURenderer } from "pixi.js";
import { note, type PixiPathEngine, type TextureDesc, type Vec2 } from "./engine.ts";

export interface BoundTexture {
  id: number;
  /**
   * Drawn on the GPU: a picture goes to one of two textures, the last one before it stays in the other. `at`: which has
   * this frame's; `changed`: Pixi has drawn it since the last frame.
   */
  live: { ids: [number, number]; at: 0 | 1; changed: boolean } | null;
}

interface Entry extends BoundTexture {
  source: TextureSource;
  key: string;
  version: number;
  stream: string | null;
  used: number;
}

/** The scale and offset of a material's UVs (`uvTransform`'s diagonal and translation), v down as Pixi has them. */
export interface UvTransform {
  scale: Vec2;
  offset: Vec2;
}

export const IDENTITY_UV: UvTransform = { scale: [1, 1], offset: [0, 0] };

/** The engine's repeat and offset (v up) for a texture's frame in its source under a UV transform (v down). */
export function placement(frame: { x: number; y: number; width: number; height: number }, width: number, height: number, uv: UvTransform): { repeat: Vec2; offset: Vec2 } {
  const [fw, fh] = [frame.width / width, frame.height / height];
  const repeat: Vec2 = [uv.scale[0] * fw, uv.scale[1] * fh];
  const top = frame.y / height + uv.offset[1] * fh;
  return { repeat, offset: [frame.x / width + uv.offset[0] * fw, 1 - top - repeat[1]] };
}

interface NativeBitmap {
  _imageId?: number;
  _surfaceId?: number;
  _context?: { _surfaceId?: number; _id?: number };
}

/** The runtime's number for an image it decoded or a 2D canvas (runtime/js/canvas2d.ts). */
function bitmapOf(resource: unknown): { id: number; canvas: boolean } | null {
  const r = resource as NativeBitmap | null;
  if (typeof r !== "object" || r === null) return null;
  if (r._imageId) return { id: r._imageId, canvas: false };
  const id = r._surfaceId || r._context?._surfaceId || r._context?._id;
  return id ? { id, canvas: true } : null;
}

const streamName = (id: number) => `pixi_${id}`;

const CHANNELS: Record<string, number> = { r8unorm: 1, rg8unorm: 2, rgba8unorm: 4, "rgba8unorm-srgb": 4, bgra8unorm: 4 };

/** A buffer's pixels as the engine takes them; null for a format it does not. */
export function packPixels(data: ArrayBufferView, width: number, height: number, format: string): { format: "rgba8" | "rgba16f" | "rgba32f"; bytes: Uint8Array } | null {
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const pixels = width * height;
  if (format === "rgba16float") return bytes.length >= pixels * 8 ? { format: "rgba16f", bytes: bytes.subarray(0, pixels * 8) } : null;
  if (format === "rgba32float") return bytes.length >= pixels * 16 ? { format: "rgba32f", bytes: bytes.subarray(0, pixels * 16) } : null;
  const channels = CHANNELS[format];
  if (!channels || bytes.length < pixels * channels) return null;
  if (channels === 4 && format !== "bgra8unorm") return { format: "rgba8", bytes: bytes.subarray(0, pixels * 4) };
  const out = new Uint8Array(pixels * 4);
  for (let i = 0; i < pixels; i++) {
    const [r, g, b, a] = channels === 4 ? [2, 1, 0, 3].map((c) => bytes[i * 4 + c]!) : [bytes[i * channels]!, channels > 1 ? bytes[i * channels + 1]! : 0, 0, 255];
    out.set([r!, g!, b!, a!], i * 4);
  }
  return { format: "rgba8", bytes: out };
}

export class TextureSync {
  private readonly entries = new Map<string, Entry>();
  /** By source: how often it said that its pixels changed. */
  private readonly versions = new WeakMap<TextureSource, { value: number }>();
  private frame = 0;
  /** What Pixi has drawn into since the last frame. */
  private drawn = new Set<TextureSource>();

  private readonly engine: PixiPathEngine;
  private readonly nextId: () => number;

  constructor(engine: PixiPathEngine, nextId: () => number) {
    this.engine = engine;
    this.nextId = nextId;
  }

  /** The engine's texture for `texture`; undefined where there is none, or nothing the engine can read. */
  sync(texture: Texture | null | undefined, srgb: boolean, uv: UvTransform = IDENTITY_UV): BoundTexture | undefined {
    if (!texture || texture.destroyed || SHARED_DEFAULT_TEXTURES.has(texture)) return undefined;
    const source = texture.source;
    if (!source || source.destroyed) return undefined;
    const { repeat, offset } = placement(texture.frame, source.width, source.height, uv);
    const wrap = source.style.addressModeU !== "clamp-to-edge" || source.style.addressModeV !== "clamp-to-edge";
    const size: Vec2 = [source.pixelWidth, source.pixelHeight];
    const key = `${source.uid}|${srgb}|${wrap}|${repeat}|${offset}`;
    const version = this.version(source);
    let entry = this.entries.get(key);
    if (entry) entry.used = this.frame;
    if (entry && entry.version === version) return entry;

    const desc: TextureDesc = { size, srgb, wrap, repeat, offset };
    const resource: unknown = source.resource;
    const id = entry?.id ?? this.nextId();
    const keep = (live: BoundTexture["live"], stream: string | null): Entry => {
      entry = { id, live, source, key, version, stream, used: this.frame };
      this.entries.set(key, entry);
      return entry;
    };

    if (!resource) {
      const live: BoundTexture["live"] & {} = entry?.live ?? { ids: [id, this.nextId()], at: 0, changed: true };
      for (const one of live.ids) this.engine.texture(one, { ...desc, stream: streamName(one) }, new Uint8Array(size[0] * size[1] * 4));
      return keep(live, null);
    }
    const bitmap = bitmapOf(resource);
    if (bitmap) {
      const stream = bitmap.canvas ? streamName(id) : null;
      const written = entry?.stream && this.engine.writeStream(entry.stream, size[0], size[1], null, bitmap.id);
      if (!written) this.engine.bitmapTexture(id, stream ? { ...desc, stream } : desc, bitmap.id);
      return keep(null, stream);
    }
    if (ArrayBuffer.isView(resource)) {
      const packed = packPixels(resource, size[0], size[1], source.format);
      if (packed) {
        this.engine.texture(id, { ...desc, format: packed.format }, packed.bytes);
        return keep(null, null);
      }
    }
    note(`a texture of ${source.format} (${source.uploadMethodId}) is left out: the path tracer reads images, canvases, render textures and RGBA buffers`);
    return undefined;
  }

  /** Before a frame's syncs. */
  begin(): void {
    this.frame++;
    for (const { live, source } of this.entries.values()) {
      if (!live) continue;
      live.changed = this.drawn.has(source);
      if (live.changed) live.at = live.at ? 0 : 1;
    }
    this.drawn.clear();
  }

  /** Pixi draws into `source`. */
  mark(source: TextureSource): void {
    this.drawn.add(source);
  }

  /** The live textures' pictures as Pixi last drew them, into the scene (the still ones too: the engine may have packed its textures again). */
  writeLive(renderer: WebGPURenderer): void {
    for (const entry of this.entries.values()) {
      if (!entry.live || entry.used !== this.frame || entry.source.destroyed) continue;
      this.engine.writeStreamTexture(streamName(entry.live.ids[entry.live.at]), renderer.texture.getGpuSource(entry.source));
    }
  }

  private version(source: TextureSource): number {
    let count = this.versions.get(source);
    if (!count) {
      const made = { value: 0 };
      count = made;
      this.versions.set(source, made);
      const changed = () => void made.value++;
      source.on("update", changed);
      source.on("resize", changed);
    }
    return count.value;
  }
}
