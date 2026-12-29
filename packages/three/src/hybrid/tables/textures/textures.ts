import type * as THREE from "three/webgpu";
import { Shader, type Bindable } from "../../graph/shader.ts";

// Reserve a single sampled binding for overflow, only when a view exceeds
// the direct texture budget. Fullscreen draws convert sRGB and arbitrary
// input sizes on the GPU. Never read back the source or change its sampler.
// Hold the overflow table at 128 MiB even on high-layer-count devices.
// Spend the fixed texel budget on additional maps before dropping a page.
// The original 256-square resolution is unchanged up to 256 layers.
const texelBudget = 256 * 256 * 256;
export function packedMapLayout(needed: number, hardwareLayers: number) {
  const limit = Math.min(1024, hardwareLayers);
  const layers = Math.min(limit, Math.max(4, 2 ** Math.ceil(Math.log2(Math.max(1,needed)))));
  const side = Math.min(256, 8*Math.floor(Math.sqrt(texelBudget/Math.max(1,layers))/8));
  return { limit, layers, side };
}
const blit = new Shader("ThreeRT reduce secondary texture", /* wgsl */ `
struct Vertex { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn vertex(@builtin(vertex_index) i: u32) -> Vertex {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return Vertex(vec4f(uv * vec2f(2,-2) + vec2f(-1,1), 0, 1), uv);
}
@group(0) var image: texture_2d<f32>;
@group(0) var linearSampler: sampler;
@fragment fn fragment(v: Vertex) -> @location(0) vec4f {
  return textureSample(image, linearSampler, v.uv);
}
`).blit("vertex", "fragment", ["rgba16float"]);

type Page = { sampler: GPUSampler; layer: number; version: number; source: number };

export class HitTextureArray {
  private array?: GPUTexture;
  private readonly pages = new Map<GPUTexture, Page>();
  private readonly free: number[] = [];
  private readonly active = new Set<GPUTexture>();
  private encoder?: GPUCommandEncoder;
  version = 0;
  copied = 0;
  readonly limit: number;

  private readonly device: GPUDevice;
  constructor(device: GPUDevice) {
    this.device = device;
    // Up to 128 MiB at the cap. Small views don't allocate an array.
    this.limit = packedMapLayout(1, device.limits.maxTextureArrayLayers).limit;
  }

  begin(images: GPUTexture[], first: number) {
    this.copied = 0;
    this.active.clear();
    for (let i = first; i < images.length; i++) this.active.add(images[i]);
    for (const [image, page] of this.pages) {
      if (this.active.has(image)) continue;
      this.free.push(page.layer);
      this.pages.delete(image);
    }
    const needed = this.active.size;
    if (!needed || (this.array && this.array.depthOrArrayLayers >= needed)) return;
    const {layers,side} = packedMapLayout(needed, this.limit);
    this.array?.destroy();
    this.array = this.device.createTexture({
      label: "ThreeRT secondary textures", size: [side, side, layers], format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.version++;
    this.pages.clear();
    this.free.length = 0;
    for (let i = layers - 1; i >= 0; --i) this.free.push(i);
  }

  add(gpu: GPUTexture, image: THREE.Texture, sampler: GPUSampler) {
    const known = this.pages.get(gpu);
    const version = image.version, source = image.source.version;
    // Render and compute writes do not increment Texture.version. Refresh
    // these overflow layers on the GPU, including ping-pong and MRT inputs.
    const live = image.isRenderTargetTexture || ("isStorageTexture" in image && image.isStorageTexture);
    if (!live && known && known.sampler === sampler && known.version === version && known.source === source) return known.layer;
    const layer = known?.layer ?? this.free.pop()!;
    const group = blit.group(this.device, blit.resources<Bindable>({ image: gpu, linearSampler: sampler }));
    const view = this.array!.createView({ dimension: "2d", baseArrayLayer: layer, arrayLayerCount: 1 });
    const encoder = this.encoder ??= this.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [
      { view, loadOp: "clear", clearValue: [0,0,0,0], storeOp: "store" },
    ] });
    pass.setPipeline(blit.pipeline(this.device));
    pass.setBindGroup(0, group);
    pass.draw(3);
    pass.end();
    this.pages.set(gpu, { sampler, layer, version, source });
    this.copied++;
    return layer;
  }

  submit() {
    if (this.encoder) this.device.queue.submit([this.encoder.finish()]);
    this.encoder = undefined;
  }

  get texture() { return this.array; }
  dispose() { this.array?.destroy(); this.pages.clear(); this.active.clear(); }
}
