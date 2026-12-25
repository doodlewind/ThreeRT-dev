import { reflectionMoments } from "./reflection-filter.ts";
import { Shader, type Bindable } from "../graph/shader.ts";
import { struct, u32 } from "../graph/struct.ts";
import { adaptiveWGSL, interleavedPhaseWGSL } from "../view/sampling.ts";
import type { RaySampling } from "../settings/options.ts";

export const reflectionDebugViews = [
  "motion", "hit-distance", "roughness", "history-age", "confidence",
  "disocclusion", "variance", "ray-budget",
] as const;

export type ReflectionDebugView = typeof reflectionDebugViews[number];
export type ReflectionDebugImage = { width: number; height: number; pixels: Uint8Array };

export type ReflectionDebugGrid = { sampling: RaySampling; phase: number; spacing: number; samples: number };

const Settings = struct("Settings", { mode: u32, limit: u32, phase: u32, spacing: u32, samples: u32, adaptive: u32 });

// Compile and read back on demand only. A buffer avoids row padding at odd
// sizes. No diagnostic color ever enters a lighting or display history.
const kernel = new Shader("ThreeRT reflection diagnostics", /* wgsl */ `
${reflectionMoments}
${adaptiveWGSL}
${interleavedPhaseWGSL}

${Settings.wgsl}@group(0) var<uniform> settings: Settings;
@group(0) var velocity: texture_2d<f32>;
@group(0) var diffuse: texture_2d<f32>;
@group(0) var specular: texture_2d<f32>;
@group(0) var moments: texture_2d<u32>;
@group(0) var<storage,read_write> pixels: array<u32>;

fn budget(p: vec2i) -> f32 {
  let spacing = i32(settings.spacing);
  let cell = p/spacing;
  let phase = interleavedPhase(cell,i32(settings.phase));
  let offset = vec2i(phase & 1,phase >> 1u)*(spacing-1);
  let q = min(cell*spacing+offset,vec2i(textureDimensions(velocity))-1);
  if (textureLoad(moments,q,0).x == 0u) { return 0.0; }
  if (settings.adaptive == 0u) { return 1.0; }
  let flags = u32(textureLoad(velocity,q,0).w);
  return f32(reflectionCount(settings.samples,flags))/f32(settings.samples);
}

fn visualize(p: vec2i) -> vec3f {
  let m = unpackMoments(textureLoad(moments,p,0).x);
  if (settings.mode == 7u) { return vec3f(budget(p)); }
  if (m.age == 0.0) { return vec3f(0); }
  let v = textureLoad(velocity,p,0);
  switch settings.mode {
    case 0u: { return vec3f(0.5+v.xy/32.0,length(v.xy)/16.0); }
    case 1u: { return vec3f(log2(1.0+max(0.0,textureLoad(specular,p,0).a))/8.0); }
    case 2u: { return vec3f(textureLoad(diffuse,p,0).a); }
    case 3u: { return vec3f(m.age/f32(settings.limit)); }
    case 4u: { return vec3f(m.confidence); }
    case 5u: {
      if (v.z <= 1.0) { return vec3f(1,0,0); }
      return select(vec3f(0),vec3f(1,0.6,0),m.age <= 1.0);
    }
    default: { return vec3f(sqrt(m.variance)); }
  }
}

@compute @workgroup_size(8,8)
fn inspectReflection(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(velocity);
  if (any(id.xy >= size)) { return; }
  pixels[id.y*size.x+id.x] = pack4x8unorm(vec4f(visualize(vec2i(id.xy)),1.0));
}
`).kernel("inspectReflection");

export async function readReflectionDebug(device: GPUDevice, view: ReflectionDebugView,
    images: [GPUTexture, GPUTexture, GPUTexture, GPUTexture], limit: number, grid: ReflectionDebugGrid): Promise<ReflectionDebugImage> {
  const mode = reflectionDebugViews.indexOf(view);
  if (mode < 0) throw new RangeError("Unknown reflection diagnostic view");
  const { width, height } = images[0];
  const size = width * height * 4;
  if (size > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize))
    throw new RangeError("Diagnostic image exceeds the storage buffer limit");
  const resources: GPUBuffer[] = [];
  function allocate(bytes: number, usage: GPUBufferUsageFlags) {
    const buffer = device.createBuffer({ size: bytes, usage });
    resources.push(buffer);
    return buffer;
  }
  try {
    const settings = allocate(Settings.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const output = allocate(size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const staging = allocate(size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const values = Object.assign(Settings.create(), { mode, limit, phase: grid.phase, spacing: grid.spacing, samples: grid.samples,
      adaptive: Number(grid.sampling === "adaptive") });
    device.queue.writeBuffer(settings, 0, Settings.bytes(values));
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(kernel.pipeline(device));
    const [velocity, diffuse, specular, moments] = images;
    pass.setBindGroup(0, kernel.group(device, kernel.resources<Bindable>({ settings, velocity, diffuse, specular, moments, pixels: output })));
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    pass.end();
    encoder.copyBufferToBuffer(output, 0, staging, 0, size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const pixels = new Uint8Array(staging.getMappedRange()).slice();
    staging.unmap();
    return { width, height, pixels };
  } finally {
    for (const buffer of resources) buffer.destroy();
  }
}
