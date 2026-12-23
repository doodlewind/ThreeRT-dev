// The Pixi render pipe of `PathTracedView3D`: where the view comes in the stage's draw order, the path tracer's
// picture of its scene is drawn as a sprite is, batched with what is around it, so tint, alpha, blend modes, masks and
// filters are Pixi's own.

import { updateView3DTransforms } from "@pixi/3d";
import type {} from "@pixi/3d/webgpu";
import { BatchableSprite, ExtensionType, type InstructionSet, type RenderTarget, RenderTexture, RendererType, Texture, type WebGPURenderer } from "pixi.js";
import { type FrameSummary, hostEngine, type PixiPathEngine } from "./engine.ts";
import { SceneSync } from "./scene.ts";
import type { PathTracedView3D } from "./view.ts";

/** A view's picture and what draws it. */
interface ViewData {
  /** What the path tracer draws into. */
  target: RenderTexture;
  /** The part of it that is shown (`split`). */
  shown: Texture;
  sprite: BatchableSprite;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  last: number;
}

export class PathTracedView3DPipe {
  static extension = { type: [ExtensionType.WebGPUPipes, ExtensionType.WebGLPipes], name: "pathTracedView3d" } as const;

  /** The engine traces one world: the view that has it. */
  private owner: PathTracedView3D | null = null;
  private scene: SceneSync | null = null;
  private readonly views = new WeakMap<PathTracedView3D, ViewData>();
  private readonly engine: PixiPathEngine | null;

  private readonly renderer: WebGPURenderer;

  constructor(renderer: WebGPURenderer) {
    this.renderer = renderer;
    // (Another device's textures are nothing to the engine: a WebGL renderer draws the view as Pixi does.)
    this.engine = renderer.type === RendererType.WEBGPU ? hostEngine() : null;
    if (this.engine) renderer.renderTarget.onRenderTargetChange.add(this);
  }

  /** (Pixi's runner.) A render texture drawn into has another picture than the frame before. */
  onRenderTargetChange(target: RenderTarget): void {
    for (const { source } of target.colorTextures) this.scene?.drawn(source);
  }

  validateRenderable(): boolean {
    return false;
  }

  addRenderable(view: PathTracedView3D, instructions: InstructionSet): void {
    const { batch } = this.renderer.renderPipes;
    batch.break(instructions);
    instructions.add(view);
    if (!this.engine) return;
    const data = this.dataOf(view);
    this.layout(view, data);
    batch.addToBatch(data.sprite, instructions);
  }

  updateRenderable(view: PathTracedView3D): void {
    const data = this.views.get(view);
    if (!data) return;
    this.layout(view, data);
    data.sprite._batcher.updateElement(data.sprite);
  }

  execute(view: PathTracedView3D): void {
    if (!view.isRenderable) return;
    if (!this.engine || view.split > 0) this.renderer.renderPipes.view3d.execute(view);
    if (!this.engine || view.split >= 1) return;
    this.claim(view);
    updateView3DTransforms(view);

    const data = this.dataOf(view);
    const { a, b, c, d } = view.worldTransform;
    const resolution = this.renderer.renderTarget.renderTarget.colorTexture.source.resolution;
    const width = Math.max(1, Math.round(view.width * Math.hypot(a, b) * resolution));
    const height = Math.max(1, Math.round(view.height * Math.hypot(c, d) * resolution));
    const { source } = data.target;
    if (source.pixelWidth !== width || source.pixelHeight !== height) source.resize(width, height, 1);

    const scene = this.scene!;
    scene.sync(view, view.path, width, height);
    scene.writeLive(this.renderer);
    const now = performance.now();
    const dt = data.last ? (now - data.last) / 1000 : 0;
    data.last = now;
    view.stats = JSON.parse(this.engine.renderFrameTo(dt, this.renderer.texture.getGpuSource(source))) as FrameSummary;
  }

  destroy(): void {
    if (this.engine) this.renderer.renderTarget?.onRenderTargetChange.remove(this);
    this.owner = null;
    this.scene = null;
  }

  private claim(view: PathTracedView3D): void {
    if (this.owner === view) return;
    if (this.owner && !this.owner.destroyed) throw new Error("[@threert/pixi] one PathTracedView3D is traced at a time: destroy the first, or set its split to 1 before another is drawn");
    this.scene?.clear();
    this.owner = view;
    this.scene = new SceneSync(this.engine!);
  }

  private dataOf(view: PathTracedView3D): ViewData {
    let data = this.views.get(view);
    if (data) return data;
    const target = RenderTexture.create({ width: 1, height: 1, resolution: 1 });
    const shown = new Texture({ source: target.source, dynamic: true });
    const sprite = new BatchableSprite();
    const bounds = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    Object.assign(sprite, { renderable: view, transform: view.groupTransform, texture: shown, bounds, roundPixels: 0 });
    data = { target, shown, sprite, bounds, last: 0 };
    this.views.set(view, data);
    view.once("destroyed", () => {
      shown.destroy();
      target.destroy(true);
      this.views.delete(view);
    });
    return data;
  }

  /** The sprite's quad: the view's rect from the split on, and the same part of the picture. */
  private layout(view: PathTracedView3D, { shown, bounds }: ViewData): void {
    const { width, height, anchor } = view;
    const split = Math.min(Math.max(view.split, 0), 1);
    bounds.minX = (split - anchor.x) * width;
    bounds.maxX = (1 - anchor.x) * width;
    bounds.minY = -anchor.y * height;
    bounds.maxY = (1 - anchor.y) * height;
    // (By fractions: the picture's size in pixels may change after the quad is laid out.)
    const uvs = shown.uvs;
    uvs.x0 = uvs.x3 = split;
    uvs.x1 = uvs.x2 = 1;
    uvs.y0 = uvs.y1 = 0;
    uvs.y2 = uvs.y3 = 1;
  }
}

declare global {
  namespace PixiMixins {
    interface WebGPUPipes {
      pathTracedView3d: PathTracedView3DPipe;
    }
  }
}
