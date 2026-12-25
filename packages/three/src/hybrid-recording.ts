/// <reference types="@webgpu/types" />
import type * as THREE from "three/webgpu";
import type { RenderGraph, Resources } from "./hybrid-graph.ts";
import type { HybridStats } from "./hybrid-options.ts";
import type { Batch } from "./hybrid-pipelines.ts";
import type { Kernel } from "./hybrid-shader.ts";
import { nativeBackend } from "./three-compat.ts";
import type { VisibilityVariant } from "./hybrid-variant.ts";

/** A frame of a view while its passes are recorded. Each effect has a class of its own that owns its textures and adds
 * its passes to this, so that the view (hybrid-pass.ts) only puts the effects in order. */
export class ViewRecording {
  readonly graph: RenderGraph;
  readonly scene: THREE.Scene;
  /** The passes of the view's program, and the switches it was built with. */
  readonly batch: Batch;
  readonly variant: VisibilityVariant;
  readonly stats: HybridStats;
  /** Of the picture. */
  readonly width: number;
  readonly height: number;
  private readonly renderer: THREE.WebGPURenderer;

  constructor(graph: RenderGraph, renderer: THREE.WebGPURenderer, scene: THREE.Scene, stats: HybridStats,
    { batch, variant }: { batch: Batch; variant: VisibilityVariant }) {
    this.graph = graph;
    this.renderer = renderer;
    this.scene = scene;
    this.stats = stats;
    this.batch = batch;
    this.variant = variant;
    this.width = stats.renderWidth;
    this.height = stats.renderHeight;
  }

  /** Of a target that the camera has drawn. */
  attachment(name: string, texture: THREE.Texture) {
    return this.graph.import(name, this.texture(texture));
  }

  /** Any other texture, which gets its memory here on first use. */
  import(name: string, texture: THREE.Texture) {
    this.renderer.initTexture(texture);
    return this.attachment(name, texture);
  }

  private texture(texture: THREE.Texture) {
    return nativeBackend(this.renderer).get(texture).texture;
  }

  /** What the camera drew last into the target of this frame, if rays can read it. */
  get lastPicture() {
    const target = this.renderer.getRenderTarget();
    const texture = target && !target.samples ? this.texture(target.texture) as GPUTexture | undefined : undefined;
    return texture && texture.usage & GPUTextureUsage.TEXTURE_BINDING && texture.width === this.width && texture.height === this.height
      ? texture : undefined;
  }

  /** One invocation for each texel, in groups of 8x8. */
  dispatch(kernel: Kernel, resources: Resources, width: number, height: number) {
    this.graph.addDispatch(kernel, resources, Math.ceil(width / 8), Math.ceil(height / 8));
  }
}
