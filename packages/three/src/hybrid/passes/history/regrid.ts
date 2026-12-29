import { Shader } from "../../graph/shader.ts";

// Transfer lighting samples together with their exact depth, surface ID,
// normal and age. Filtering independently could pair radiance with another
// receiver. The next reprojection still validates each transferred sample.
const shaders = new Map<string, Shader>();

function kernel(formats: GPUTextureFormat[]) {
  const key = formats.join(",");
  let shader = shaders.get(key);
  if (!shader) shaders.set(key, shader = new Shader("Resize lighting history", `
${formats.map((format, i) => `
@group(0) var src${i}: texture_2d_array<${format.endsWith("uint") ? "u32" : "f32"}>;
@group(0) var dst${i}: texture_storage_2d_array<${format},write>;`).join("")}

@compute @workgroup_size(8,8)
fn transfer(@builtin(global_invocation_id) gid: vec3u) {
  let p = gid.xy;
  let size = textureDimensions(dst0);
  if (any(p >= size)) { return; }
  let q = ((2u*p + 1u) * textureDimensions(src0)) / (2u*size);
  ${formats.map((_, i) => `for (var layer = 0u; layer < textureNumLayers(dst${i}); layer++) { textureStore(dst${i},p,layer,textureLoad(src${i},q,layer,0)); }`).join("\n  ")}
}`));
  return shader.kernel("transfer");
}

export function resizeHistory(device: GPUDevice, source: GPUTexture[], width: number, height: number) {
  const pass = kernel(source.map(t => t.format));
  const textures = source.map(t => device.createTexture({
    size: [width, height, t.depthOrArrayLayers], format: t.format, usage: t.usage | GPUTextureUsage.STORAGE_BINDING,
  }));
  const encoder = device.createCommandEncoder();
  const compute = encoder.beginComputePass();
  compute.setPipeline(pass.pipeline(device));
  compute.setBindGroup(0, pass.group(device, source.flatMap((t, i) => [t, textures[i]])));
  compute.dispatchWorkgroups(Math.ceil(width/8), Math.ceil(height/8));
  compute.end();
  device.queue.submit([encoder.finish()]);
  return textures;
}
