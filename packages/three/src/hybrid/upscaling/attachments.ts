import * as T from "three/webgpu";
import { Fn, float, ivec2, outputStruct, screenCoordinate, screenUV, select, texture, textureLoad, uniform, vec2, vec4 } from "three/tsl";

// Only redirect attachments whose meaning survives a nearest-texel resolve.
// Never alias an external depth texture or invent a location for the HDR output.
export function canResolveAttachments(target: T.RenderTarget, mrt: boolean) {
  if (!mrt && target.textures.length !== 1) return false;
  if (target.stencilBuffer || target.samples > 1 || target.depth !== 1 || target.scissorTest) return false;
  const depth = target.depthTexture;
  if (depth && (!target.depthBuffer || depth.format !== T.DepthFormat || depth.compareFunction ||
      depth.renderTarget !== target)) return false;
  const names = new Set<string>();
  for (const t of target.textures) {
    if (t.format !== T.RGBAFormat || t.internalFormat || t.generateMipmaps ||
        (t.type !== T.HalfFloatType && t.type !== T.UnsignedByteType && t.type !== T.FloatType) ||
        (t.colorSpace && t.colorSpace !== T.LinearSRGBColorSpace)) return false;
    if (mrt && (!t.name || names.has(t.name))) return false;
    names.add(t.name);
  }
  const color = mrt ? target.textures.find(t => t.name === "output") : target.texture;
  return color?.type === T.HalfFloatType;
}

// One draw restores every color location and the application depth attachment.
// Only beauty is temporally reconstructed. Blending mask IDs or depth across a
// discontinuity would create values that the scene never wrote.
export class AttachmentResolve {
  readonly input: T.RenderTarget;
  readonly color: T.Texture;
  private readonly size = uniform(new T.Vector2());
  private readonly jitter = uniform(new T.Vector2());
  private readonly material = new T.NodeMaterial();
  private readonly quad = new T.QuadMesh(this.material);

  private readonly displaySize = uniform(new T.Vector2());
  private readonly output: T.StorageTexture;
  private readonly resolved: T.TextureNode;
  private display?: { material:T.NodeMaterial; quad:T.QuadMesh };

  constructor(target: T.RenderTarget, output: T.StorageTexture) {
    this.output = output;
    this.resolved = texture(output);
    const input = this.input = target.clone();
    this.color = input.textures.find(t => t.name === "output") ?? input.texture;
    const sharp = this.resolved.load(ivec2(screenUV.mul(this.displaySize))).rgb;
    const coord = this.nearest(sharp).toVar();
    const colors = input.textures.map(t => t === this.color ? vec4(sharp,textureLoad(t,coord).a) : textureLoad(t,coord));
    const material = this.material;
    material.fragmentNode = colors.length === 1 ? colors[0] : outputStruct(...colors);
    material.depthTest = material.depthWrite = !!input.depthTexture;
    material.depthFunc = T.AlwaysDepth;
    if (input.depthTexture) material.depthNode = textureLoad(input.depthTexture,coord).x;
  }

  /** The sample that stands for a pixel of the display in the depth and the other attachments. Next to an outline the
   * closest one is as often on the wrong side: fog, particles and whatever else reads the depth then draw blocks along
   * it. The resolved color knows the side. Of the four samples around the pixel take the one with that color. */
  private nearest(sharp: T.Node<"vec3">) {
    return Fn(() => {
      const curve = (c: T.Node<"vec3">) => c.max(0).add(0.001).log2();
      const at = screenUV.mul(this.size).sub(this.jitter).sub(0.5), base = at.floor(), last = this.size.sub(1);
      const want = curve(sharp).toVar(), best = vec2(0).toVar(), least = float(1e6).toVar();
      for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
        const tap = base.add(vec2(x, y)).clamp(vec2(0), last).toVar();
        const off = curve(textureLoad(this.color, ivec2(tap)).rgb).sub(want), away = at.sub(tap);
        const cost = off.dot(off).add(away.dot(away).mul(0.05)).toVar();
        best.assign(select(cost.lessThan(least), tap, best));
        least.assign(cost.min(least));
      }
      return ivec2(best);
    })();
  }

  matches(target: T.RenderTarget) {
    const {input} = this;
    return input.depthBuffer === target.depthBuffer &&
      input.depthTexture?.type === target.depthTexture?.type &&
      input.textures.length === target.textures.length &&
      input.textures.every((t,i) => t.name === target.textures[i].name && t.type === target.textures[i].type);
  }

  /** The offset of the samples in their pixels is `dx`, `dy`. */
  present(renderer: T.WebGPURenderer, dx: number, dy: number, display?: T.RenderTarget, resolved: T.Texture = this.output) {
    this.jitter.value.set(dx,dy);
    this.resolved.value = resolved;
    this.displaySize.value.set(resolved.width,resolved.height);
    this.size.value.set(this.input.width,this.input.height);
    const mrt = renderer.getMRT();
    try {
      renderer.setMRT(null);
      this.quad.render(renderer);
      if (display) {
        // Keep the application's MRT and depth at their requested size.
        // Providers reconstruct RGB only. Alpha still comes from the scene.
        if (!this.display) {
          const material = new T.NodeMaterial();
          material.fragmentNode = vec4(textureLoad(this.output,ivec2(screenCoordinate)).rgb,
            textureLoad(this.color,ivec2(screenUV.mul(this.size))).a);
          this.display = { material, quad: new T.QuadMesh(material) };
        }
        const target = renderer.getRenderTarget();
        try {
          renderer.setRenderTarget(display);
          this.display.quad.render(renderer);
        } finally {
          renderer.setRenderTarget(target);
        }
      }
    } finally {
      renderer.setMRT(mrt);
    }
  }

  dispose() {
    this.display?.material.dispose();
    this.material.dispose();
    this.input.dispose();
  }
}
