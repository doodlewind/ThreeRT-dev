/// <reference types="@webgpu/types" />
// A height map from a normal map that tiles. The slopes that the normals stand for are a gradient field but for what
// their eight bits lost, and the surface that is nearest to them has a closed form in the frequency domain: R. T. Frankot
// and R. Chellappa, "A method for enforcing integrability in shape from shading algorithms", 1988. The transforms are
// Stockham's, radix 2, one dispatch for each stage.
import * as THREE from "three/webgpu";

export interface HeightField {
  /** Heights in units of uv, with all levels: half floats that every device filters. */
  texture: GPUTexture;
  size: [number, number];
  /** The heights that all but a hundredth of the texels are between, around their mean of zero. */
  low: number;
  high: number;
}

const code = /* wgsl */ `
struct Pass { size: vec2u, stage: u32, axis: u32, inverse: u32 }
@group(0) @binding(0) var<uniform> pass_: Pass;
@group(0) @binding(1) var<storage, read_write> into: array<vec2f>;
@group(0) @binding(2) var<storage, read> from_: array<vec2f>;
@group(0) @binding(3) var normals: texture_2d<f32>;
@group(0) @binding(4) var smooth_: sampler;
const TAU = 6.283185307179586;

// Two real fields in one complex one: the slope along u, and that along v.
@compute @workgroup_size(8, 8) fn slopes(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= pass_.size)) { return; }
  let level = max(0.0, log2(f32(textureDimensions(normals).x)/f32(pass_.size.x)));
  let n = textureSampleLevel(normals, smooth_, (vec2f(id.xy)+0.5)/vec2f(pass_.size), level).xyz*2.0-1.0;
  into[id.y*pass_.size.x+id.x] = -n.xy/max(n.z, 0.15);
}

fn at(line: u32, k: u32) -> u32 { return select(k*pass_.size.x+line, line*pass_.size.x+k, pass_.axis == 0u); }
@compute @workgroup_size(64) fn stage(@builtin(global_invocation_id) id: vec3u) {
  let n = select(pass_.size.y, pass_.size.x, pass_.axis == 0u);
  let lines = select(pass_.size.x, pass_.size.y, pass_.axis == 0u);
  let j = id.x;
  if (j >= n/2u || id.y >= lines) { return; }
  let span = 1u << pass_.stage;
  let k = j%span;
  let angle = select(-1.0, 1.0, pass_.inverse == 1u)*TAU*f32(k)/f32(2u*span);
  let w = vec2f(cos(angle), sin(angle));
  let a = from_[at(id.y, j)];
  let b = from_[at(id.y, j+n/2u)];
  let r = vec2f(b.x*w.x-b.y*w.y, b.x*w.y+b.y*w.x);
  let to = (j/span)*span*2u+k;
  into[at(id.y, to)] = a+r;
  into[at(id.y, to+span)] = a-r;
}

@compute @workgroup_size(8, 8) fn solve(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= pass_.size)) { return; }
  let s = pass_.size;
  let other = (s-id.xy)%s;
  let z = from_[id.y*s.x+id.x];
  let c = from_[other.y*s.x+other.x]*vec2f(1, -1);
  let gx = (z+c)*0.5;
  let d = (z-c)*0.5;
  let gy = vec2f(d.y, -d.x);
  // The highest frequency has no slope that a grid can tell.
  let f = vec2f(vec2i(id.xy)-select(vec2i(0), vec2i(s), id.xy > s/2u))*vec2f(id.xy != s/2u);
  let q = dot(f, f);
  let g = f.x*gx+f.y*gy;
  into[id.y*s.x+id.x] = select(vec2f(0), vec2f(g.y, -g.x)/(max(q, 1.0)*TAU*f32(s.x*s.y)), q > 0.0);
}
`;

const power = (n: number, most: number) => 2 ** Math.max(4, Math.min(Math.log2(most), Math.round(Math.log2(n))));

/** Integrates a normal map. `normals` is a view of the texture as three.js has it on the GPU. */
export async function integrateNormals(device: GPUDevice, normals: GPUTexture, most = 1024): Promise<HeightField> {
  const size: [number, number] = [power(normals.width, most), power(normals.height, most)], [w, h] = size;
  const module = device.createShaderModule({ label: "ThreeRT heights", code });
  const pipelines = Object.fromEntries(["slopes", "stage", "solve"].map(entryPoint =>
    [entryPoint, device.createComputePipeline({ label: "ThreeRT heights " + entryPoint, layout: "auto", compute: { module, entryPoint } })]));
  const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC;
  const fields = [0, 1].map(() => device.createBuffer({ label: "ThreeRT heights", size: w * h * 8, usage }));
  const back = device.createBuffer({ label: "ThreeRT heights", size: w * h * 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const spent: GPUBuffer[] = [...fields, back];
  const encoder = device.createCommandEncoder({ label: "ThreeRT heights" }), pass = encoder.beginComputePass();
  let to = 0;
  const run = (name: string, stage: number, axis: number, inverse: number, x: number, y: number) => {
    const uniform = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(uniform, 0, Uint32Array.of(w, h, stage, axis, inverse));
    spent.push(uniform);
    const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: { buffer: fields[to] } }];
    if (name === "slopes") {
      const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "nearest", addressModeU: "repeat", addressModeV: "repeat" });
      entries.push({ binding: 3, resource: normals.createView({ dimension: "2d" }) }, { binding: 4, resource: sampler });
    } else entries.push({ binding: 2, resource: { buffer: fields[1 - to] } });
    pass.setPipeline(pipelines[name]);
    pass.setBindGroup(0, device.createBindGroup({ layout: pipelines[name].getBindGroupLayout(0), entries }));
    pass.dispatchWorkgroups(x, y);
    to = 1 - to;
  };
  const transform = (inverse: number) => {
    for (const [axis, n, lines] of [[0, w, h], [1, h, w]]) {
      for (let stage = 0; stage < Math.log2(n); stage++) run("stage", stage, axis, inverse, Math.ceil(n / 128), lines);
    }
  };
  run("slopes", 0, 0, 0, Math.ceil(w / 8), Math.ceil(h / 8));
  transform(0);
  run("solve", 0, 0, 0, Math.ceil(w / 8), Math.ceil(h / 8));
  transform(1);
  pass.end();
  encoder.copyBufferToBuffer(fields[1 - to], 0, back, 0, w * h * 8);
  device.queue.submit([encoder.finish()]);
  await back.mapAsync(GPUMapMode.READ);
  const pairs = new Float32Array(back.getMappedRange()), heights = new Float32Array(w * h);
  for (let i = 0; i < heights.length; i++) heights[i] = pairs[2 * i];
  back.unmap();
  for (const b of spent) b.destroy();
  return heightField(device, heights, size);
}

/** Uploads heights with all of their levels. */
export function heightField(device: GPUDevice, heights: Float32Array, size: [number, number]): HeightField {
  let [w, h] = size;
  const texture = device.createTexture({
    label: "ThreeRT heights", size: [w, h], format: "r16float", mipLevelCount: Math.floor(Math.log2(Math.max(w, h))) + 1,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const [low, high] = range(heights);
  for (let level = 0, now = heights; ; level++) {
    const row = Math.ceil(w * 2 / 256) * 128, half = new Uint16Array(row * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) half[y * row + x] = THREE.DataUtils.toHalfFloat(now[y * w + x]);
    device.queue.writeTexture({ texture, mipLevel: level }, half, { bytesPerRow: row * 2 }, [w, h]);
    if (w === 1 && h === 1) break;
    const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1), next = new Float32Array(nw * nh), dx = w > 1 ? 1 : 0, dy = h > 1 ? w : 0;
    for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
      const i = y * (dy ? 2 : 1) * w + x * (dx ? 2 : 1);
      next[y * nw + x] = (now[i] + now[i + dx] + now[i + dy] + now[i + dx + dy]) / 4;
    }
    now = next; w = nw; h = nh;
  }
  return { texture, size, low, high };
}

/** What all but half a hundredth of the heights are above, and what they are below. */
export function range(heights: Float32Array): [number, number] {
  let low = Infinity, high = -Infinity;
  for (const v of heights) { if (v < low) low = v; if (v > high) high = v; }
  if (!(high > low)) return [low, low];
  const bins = new Uint32Array(1024), scale = 1023.99 / (high - low), rest = heights.length / 200;
  for (const v of heights) bins[(v - low) * scale | 0]++;
  const find = (step: number) => { let k = step > 0 ? 0 : 1023; for (let sum = bins[k]; sum <= rest; sum += bins[k += step]); return k; };
  return [low + find(1) / scale, low + (find(-1) + 1) / scale];
}
