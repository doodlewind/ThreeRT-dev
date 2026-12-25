import type { RenderGraph } from "./hybrid-graph.ts";
import { Shader } from "./hybrid-shader.ts";
import { struct, u32, vec2f } from "./hybrid-struct.ts";

const Settings = struct("Settings", {
  /** Of the samples, in input pixels. */
  jitter: vec2f,
  hasHistory: u32,
});

// Resolve the main HDR image in output space. The hybrid reprojection
// pass already validated object identity, depth, normals and local lighting.
// Its motion is in unjittered input pixels and its z channel is history age.
const shader = new Shader("Temporal HDR reconstruction", /* wgsl */ `
${Settings.wgsl}@group(0) var scene: texture_2d<f32>;
@group(0) var motion: texture_2d<f32>;
@group(0) var history: texture_2d<f32>;
@group(0) var linearSampler: sampler;
@group(0) var outputImage: texture_storage_2d<rgba16float,write>;
@group(0) var<uniform> settings: Settings;

@compute @workgroup_size(8,8)
fn upscale(@builtin(global_invocation_id) gid: vec3u) {
  let outputSize = textureDimensions(outputImage);
  if (any(gid.xy >= outputSize)) { return; }
  let size = vec2f(textureDimensions(scene));
  let uv = (vec2f(gid.xy) + 0.5) / vec2f(outputSize);
  let pos = uv * size - settings.jitter;
  let center = vec2i(floor(pos));
  let last = vec2i(size) - 1;
  let v = textureLoad(motion, clamp(center, vec2i(0), last), 0);
  let oldUV = uv + v.xy / size;

  // Preserve the energy of bright emitters before application bloom.
  // Reconstruct missing samples from the neighbouring linear HDR values.
  var mean = vec3f(0);
  var second = vec3f(0);
  var sum = vec4f(0);
  var total = 0.0;
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let p = center + vec2i(i,j);
      let c = textureLoad(scene,clamp(p,vec2i(0),last),0);
      let rgb = c.rgb;
      let d = vec2f(p) + 0.5 - pos;
      let weight = max(0.0, 1.0 - abs(d.x)) * max(0.0, 1.0 - abs(d.y));
      mean += rgb;
      second += rgb * rgb;
      sum += vec4f(rgb,c.a) * weight;
      total += weight;
    }
  }
  mean /= 9.0;
  let now = sum / total;
  var result = now.rgb;
  // Every phase needs fresh radiance. Even with no object motion, a video
  // or a material shader can change independently of the scene transforms.
  if (settings.hasHistory != 0u && v.z > 1.0 && all(oldUV >= vec2f(0)) && all(oldUV < vec2f(1))) {
    let old = textureSampleLevel(history,linearSampler,oldUV,0.0);
    let sigma = sqrt(max(second / 9.0 - mean*mean, vec3f(0)));
    let speed = saturate(length(v.xy) * 0.12);
    let width = sigma * mix(2.0,1.25,speed) + 0.003;
    let bounded = clamp(old.rgb, min(now.rgb,mean-width), max(now.rgb,mean+width));
    let delta = length(old.rgb-bounded) / (0.1 + max(length(old.rgb),length(now.rgb)));
    let reactive = saturate(delta + 2.0 * abs(old.a-now.a));
    let distance = length(pos - (vec2f(center) + 0.5));
    let nearSample = 1.0 - smoothstep(0.05,0.5,distance);
    let trust = min(1.0-1.0/v.z, mix(0.95,0.62,speed)) * (1.0-reactive);
    // At exactly 2x, one of four phases lands on an output pixel centre.
    // Prefer this observation, but keep validation and clipping on all four.
    let exact = all(outputSize == textureDimensions(scene) * 2u);
    let fresh = select(0.35, 0.68, exact) * nearSample;
    result = mix(now.rgb,bounded,trust * (1.0 - fresh));
  }
  textureStore(outputImage, gid.xy, vec4f(result,now.a));
}
`);

export interface TemporalUpscaleInput {
  frame: number;
  color: GPUTexture;
  motion: GPUTexture;
  output: GPUTexture;
  /** Of the samples, in input pixels. */
  dx: number;
  dy: number;
  reset: boolean;
}

export class TemporalUpscale {
  private readonly graph: RenderGraph;
  private readonly constants: GPUBuffer;
  private readonly sampler: GPUSampler;
  private readonly settings = Settings.create();
  private history?: GPUTexture;
  private output?: GPUTexture;

  constructor(graph: RenderGraph) {
    this.graph = graph;
    this.constants = graph.device.createBuffer({ size: Settings.size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.sampler = graph.device.createSampler({ minFilter: "linear", magFilter: "linear" });
  }

  resolve({ frame, color, motion, output, dx, dy, reset }: TemporalUpscaleInput) {
    const { graph, settings, graph: { device } } = this, { width, height } = output;
    if (output !== this.output) {
      this.history?.destroy();
      this.history = device.createTexture({ size: [width, height], format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      this.output = output;
      reset = true;
    }
    settings.jitter.set([dx, dy]);
    settings.hasHistory = Number(!reset);
    device.queue.writeBuffer(this.constants, 0, Settings.bytes(settings));
    graph.beginRecording(frame);
    const history = graph.import("last picture", this.history!), outputImage = graph.import("picture", output);
    graph.addDispatch(shader.kernel("upscale"), {
      scene: graph.import("rendered picture", color), motion: graph.import("surface motion", motion),
      history, linearSampler: this.sampler, outputImage, settings: graph.import("resolve settings", this.constants),
    }, Math.ceil(width / 8), Math.ceil(height / 8));
    graph.addTextureCopy(outputImage, history);
    const encoder = device.createCommandEncoder();
    graph.endRecordingAndExecute(encoder);
    device.queue.submit([encoder.finish()]);
  }

  dispose() {
    this.constants.destroy();
    this.history?.destroy();
    this.output = undefined;
  }
}
