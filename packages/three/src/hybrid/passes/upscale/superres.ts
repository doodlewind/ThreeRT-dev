// Reconstructs a view at the size of the display from smaller, jittered frames. This is the resolve of a view without
// a vendor's upscaler.
//
// The first pass runs at the size of the frame. It finds the motion of the nearest surface around each sample, whether
// what was there a frame ago is still in sight, and for how long, and which samples hit a thin line. The second one
// filters the samples onto the pixels of the display and adds them to the picture so far.
import * as THREE from "three/webgpu";
import { RenderGraph } from "../../graph/graph.ts";
import { Shader } from "../../graph/shader.ts";
import { f32, struct, vec2f, vec4f } from "../../graph/struct.ts";

const View = struct("View", {
  size: vec2f,
  oldSize: vec2f,
  outputSize: vec2f,
  jitter: vec2f,
  oldJitter: vec2f,
  /** From a stored motion to the way that a surface went, in the coordinates of the picture. */
  motionScale: vec2f,
  /** The lens: x scale, y scale, x shift, y shift. */
  lens: vec4f,
  /** How far from the camera a point of this view was in the previous one. */
  old: vec4f,
  depthScale: f32,
  depthOffset: f32,
  exposure: f32,
  hasPast: f32,
});

const shader = new Shader("ThreeRT super resolution", /* wgsl */ `
// The second pass, and the frames of a surface, the thin lines and the diverging motion of the first one, are a WGSL
// port of the accumulation of AMD FidelityFX Super Resolution 3.1.6, without its luma history, detection of shading
// changes and automatic exposure:
// https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/v2.4.0/Kits/FidelityFX/upscalers/fsr3/include/gpu/fsr3upscaler
//
// Copyright (C) 2026 Advanced Micro Devices, Inc.
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files(the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and /or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions :
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.
${View.wgsl}@group(0) var<uniform> view: View;
@vertex fn corner(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32(i & 1u), f32(i >> 1u)) * 4.0 - 1.0, 0.0, 1.0);
}

// How much of the longest history a frame adds.
const FRAME = 1.0 / 3.0;

@group(0) var scene: texture_2d<f32>;
@group(0) var depth: texture_depth_2d;
@group(0) var velocity: texture_2d<f32>;
@group(0) var before: texture_2d<f32>;
struct Surface {
  /** The motion, and how much it differs from that of the surface that is now where this one came from. */
  @location(0) motion: vec4f,
  /** Of the history: how much of it there is, how much is out of sight. Then how tightly near surfaces bound it, and how
   * much a thin line stands out. */
  @location(1) past: vec4f,
  /** For the next frame: the distance, and how much history there will be. */
  @location(2) seen: vec4f,
}
// Either direction of the depth range. The far end of an endless one divides by zero.
fn away(z: f32) -> f32 {
  let d = view.depthOffset / (z + view.depthScale);
  return select(6e4, d, d > 0.0 && d < 6e4);
}
const NEXT = array<vec2i, 8>(vec2i(-1, -1), vec2i(0, -1), vec2i(1, -1), vec2i(-1, 0), vec2i(1, 0), vec2i(-1, 1), vec2i(0, 1), vec2i(1, 1));
struct Around { near: f32, far: f32, motion: vec2f }
// The distances around a sample, and the motion of the nearest surface among them.
fn look(p: vec2i, last: vec2i) -> Around {
  let own = away(textureLoad(depth, p, 0));
  var near = own;
  var far = own;
  var nearest = p;
  for (var i = 0; i < 8; i++) {
    let q = clamp(p + NEXT[i], vec2i(0), last);
    let d = away(textureLoad(depth, q, 0));
    if (d < near) { near = d; nearest = q; }
    far = max(far, d);
  }
  return Around(near, far, textureLoad(velocity, nearest, 0).xy * view.motionScale);
}
// In pixels of a display with 3840 x 2160.
fn speedOf(motion: vec2f) -> f32 { return length(motion * vec2f(3840.0, 2160.0)); }
fn luma(p: vec2i, last: vec2i) -> f32 {
  return dot(max(textureLoad(scene, clamp(p, vec2i(0), last), 0).rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
}
// A sample is on a thin line if it is brighter or darker than what differs from it around it, and if no block of
// 2 x 2 samples with it is alike.
fn thin(p: vec2i, last: vec2i) -> f32 {
  let own = luma(p, last);
  var samples: array<f32, 8>;
  var low = own;
  var high = own;
  for (var i = 0; i < 8; i++) {
    samples[i] = luma(p + NEXT[i], last);
    low = min(low, samples[i]);
    high = max(high, samples[i]);
  }
  if (high <= low) { return 0.0; }
  var alike = 0u;
  var otherLow = 1e9;
  var otherHigh = 0.0;
  for (var i = 0; i < 8; i++) {
    if (abs(samples[i] - own) < 0.9 * (high - low)) {
      alike |= 1u << u32(i);
    } else {
      otherLow = min(otherLow, samples[i]);
      otherHigh = max(otherHigh, samples[i]);
    }
  }
  if (own <= otherHigh && own >= otherLow) { return 0.0; }
  let blocks = vec4u(11u, 22u, 104u, 208u);
  return select(1.0 - low / high, 0.0, any((vec4u(alike) & blocks) == blocks));
}
@fragment fn surface(@builtin(position) at: vec4f) -> Surface {
  let last = vec2i(view.size) - 1;
  let p = vec2i(at.xy);
  let own = away(textureLoad(depth, p, 0));
  let here = look(p, last);
  let near = here.near;
  let far = here.far;
  let motion = here.motion;
  let uv = (at.xy + view.jitter) / view.size;
  let place = uv - motion;
  let old = place * view.oldSize - view.oldJitter - 0.5;
  let q = floor(old);
  let f = old - q;
  let oldLast = vec2i(view.oldSize) - 1;
  // The range of distances seen here has to meet the one that was there. A layer that is only next to this sample
  // can leave its color in the history: the color bounds of the second pass deal with that.
  var oldNear = 6e4;
  var oldFar = 0.0;
  var held = 0.0;
  for (var j = 0; j < 2; j++) {
    for (var i = 0; i < 2; i++) {
      let s = textureLoad(before, clamp(vec2i(q) + vec2i(i, j), vec2i(0), oldLast), 0).xy;
      oldNear = min(oldNear, s.x);
      oldFar = max(oldFar, s.x);
      held += s.y * select(1.0 - f.x, f.x, i == 1) * select(1.0 - f.y, f.y, j == 1);
    }
  }
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let expected = dot(view.old, vec4f((ndc + view.lens.zw) / view.lens.xy, -1.0, 1.0 / own));
  let gap = max(near * expected - oldFar, oldNear - far * expected) / max(near * expected, 1e-4);
  let hidden = smoothstep(0.02, 0.08, gap);
  if (view.hasPast == 0.0 || any(place < vec2f(0.0)) || any(place > vec2f(1.0))) { held = 0.0; }
  // What came into sight starts over. The end below zero makes it do so when a part of its history is in sight.
  held = mix(held, min(held, -FRAME), hidden);
  held = select(0.0, held, held > 0.015);
  let speed = speedOf(motion);
  var diverges = 0.0;
  if (speed > 0.01) {
    let there = look(clamp(vec2i(place * view.size), vec2i(0), last), last);
    diverges = (1.0 - saturate(speedOf(there.motion) / speed)) * saturate(speed / 10.0) * min(there.near, near) / max(there.near, near);
  }
  return Surface(vec4f(motion, diverges, 0.0), vec4f(held, hidden, saturate(0.75 - far / 20.0), thin(p, last) * (1.0 - diverges)),
    vec4f(own, saturate(held + FRAME), 0.0, 0.0));
}

@group(0) var motions: texture_2d<f32>;
@group(0) var pasts: texture_2d<f32>;
@group(0) var history: texture_2d<f32>;
@group(0) var linear: sampler;
struct Resolved { @location(0) color: vec4f, /** With the locks. */ @location(1) history: vec4f }

fn toLumaChroma(c: vec3f) -> vec3f {
  return vec3f(dot(c, vec3f(0.25, 0.5, 0.25)), 0.5 * (c.r - c.b), dot(c, vec3f(-0.25, 0.5, -0.25)));
}
fn toColor(c: vec3f) -> vec3f {
  let t = c.x - c.z;
  return vec3f(t + c.y, c.x + c.z, t - c.y);
}
// One bright sample must not outweigh all others in an average. The brightest channel keeps the hue.
fn compress(c: vec3f) -> vec3f {
  let rgb = toColor(c);
  return toLumaChroma(rgb / (max(rgb.r, max(rgb.g, rgb.b)) + 1.0));
}
fn expand(c: vec3f) -> vec3f {
  let rgb = toColor(c);
  return toLumaChroma(rgb / max(1.0 - max(rgb.r, max(rgb.g, rgb.b)), 6.1e-5));
}
// Lanczos over two texels, of the square of the distance and without its sine.
fn lanczos(squared: f32) -> f32 {
  let r = min(squared, 4.0);
  let k = 0.4 * r - 1.0;
  let l = 0.25 * r - 1.0;
  return (1.5625 * k * k - 0.5625) * l * l;
}
fn lanczos4(f: f32) -> vec4f {
  let w = vec4f(lanczos((1.0 + f) * (1.0 + f)), lanczos(f * f), lanczos((1.0 - f) * (1.0 - f)), lanczos((2.0 - f) * (2.0 - f)));
  return w / dot(w, vec4f(1.0));
}
// Repeated linear filtering would blur whatever moves. What a sharper filter adds beside an edge is cut off again.
fn remember(uv: vec2f) -> vec4f {
  let p = uv * view.outputSize - 0.5;
  let q = floor(p);
  let x = lanczos4(p.x - q.x);
  let y = lanczos4(p.y - q.y);
  // One linear read takes both of the middle rows, and both of the middle columns.
  let across = vec3f(x.x, x.y + x.z, x.w);
  let down = vec3f(y.x, y.y + y.z, y.w);
  let u = (q.x + vec3f(-0.5, 0.5 + x.z / across.y, 2.5)) / view.outputSize.x;
  let v = (q.y + vec3f(-0.5, 0.5 + y.z / down.y, 2.5)) / view.outputSize.y;
  var sum = vec4f(0.0);
  for (var j = 0; j < 3; j++) {
    for (var i = 0; i < 3; i++) {
      sum += textureSampleLevel(history, linear, vec2f(u[i], v[j]), 0.0) * (across[i] * down[j]);
    }
  }
  let last = vec2i(view.outputSize) - 1;
  var low = vec4f(1e9);
  var high = vec4f(-1e9);
  for (var j = 0; j < 2; j++) {
    for (var i = 0; i < 2; i++) {
      let c = textureLoad(history, clamp(vec2i(q) + vec2i(i, j), vec2i(0), last), 0);
      low = min(low, c);
      high = max(high, c);
    }
  }
  return clamp(sum, low, high);
}

@fragment fn resolve(@builtin(position) at: vec4f) -> Resolved {
  let last = vec2i(view.size) - 1;
  let uv = at.xy / view.outputSize;
  let p = uv * view.size - view.jitter;
  let base = floor(p);
  let f = p - base - 0.5;
  let motion = textureLoad(motions, clamp(vec2i(uv * view.size), vec2i(0), last), 0).xy;
  let past = textureSampleLevel(pasts, linear, p / view.size, 0.0);
  let diverges = textureSampleLevel(motions, linear, p / view.size, 0.0).z;
  let place = uv - motion;
  let speed = speedOf(motion);
  let begins = past.x < 0.01 || any(place < vec2f(0.0)) || any(place > vec2f(1.0));
  // Whatever moves keeps about three samples, what rests about twenty.
  let kept = select(min(past.x, mix(past.x, 0.15, saturate(speed / 0.5))), 0.0, begins);
  var old = vec4f(0.0);
  if (!begins) { old = remember(place); }

  // A line thinner than a sample is hit only now and then. Each hit locks its pixel for about ten turns of the
  // jitter: from one on the history stays there although the samples around do not show the line.
  let lost = max(diverges, past.y);
  var lock = max(0.0, old.a - 2.0 * lost);
  let locked = saturate(lock - 1.0);
  if (all(floor((base + 0.5 + view.jitter) / view.size * view.outputSize) == floor(at.xy))) {
    lock = min(2.0, lock + textureLoad(pasts, clamp(vec2i(base), vec2i(0), last), 0).a);
  }
  let scale = view.outputSize / view.size;
  lock = max(0.0, lock - 0.1 / (8.0 * scale.x * scale.x) * (1.0 - lost));
  let next = uv + motion;
  if (any(next < vec2f(0.0)) || any(next > vec2f(1.0))) { lock = 0.0; }

  // The more history there is, the less has to come from samples further off.
  let most = min(1.99, scale.x);
  let kernel = mix(max(1.0, (1.0 + most) * 0.3), most, min(1.0 - 0.5 * past.y, saturate(kept * 5.0)));
  var now = vec3f(0.0);
  var fresh = 0.0;
  var alpha = 0.0;
  var mean = vec3f(0.0);
  var square = vec3f(0.0);
  var around = 0.0;
  var low = vec3f(1e9);
  var high = vec3f(-1e9);
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let q = vec2i(base) + vec2i(i, j);
      let texel = textureLoad(scene, clamp(q, vec2i(0), last), 0);
      var c = toLumaChroma(clamp(texel.rgb, vec3f(0.0), vec3f(6e4)) * view.exposure);
      if (begins) { c = compress(c); }
      let inside = f32(all(q >= vec2i(0)) && all(q <= last));
      let d = vec2f(f32(i), f32(j)) - f;
      let r = dot(d, d);
      let w = lanczos(r * kernel * kernel) * inside;
      now += c * w;
      fresh += w;
      let near = exp(-2.3 * r) * inside;
      mean += c * near;
      square += c * c * near;
      alpha += texel.a * near;
      around += near;
      low = min(low, c);
      high = max(high, c);
    }
  }
  mean /= around;
  alpha /= around;
  var color = vec3f(0.0);
  if (begins) {
    // A wide filter hides the size of the samples.
    color = expand(mean);
  } else {
    let heard = fresh > 1e-3;
    now = select(vec3f(0.0), clamp(now / fresh, low, high), heard);
    fresh = select(0.0, fresh * (0.74 / 16.0), heard);
    // The history has to stay near the colors around the pixel. How near: that of a surface at rest that was seen for
    // long may differ most, as a line thinner than a sample is hit only now and then.
    let tight = max(max(saturate(speed / 20.0), past.z), max(1.0 - past.x, sqrt(diverges)));
    let reach = sqrt(abs(square / around - mean * mean)) * vec3f(1.7, 1.0, 1.0) * mix(3.0, 1.0, tight);
    var before = toLumaChroma(old.rgb * view.exposure);
    let off = (before - mean) / max(reach, vec3f(1.2e-7));
    if (length(off) > 1.0) { before = mix(normalize(off) * reach + mean, before, locked * past.x * (1.0 - past.y)); }
    color = expand(mix(compress(before), compress(now), saturate(fresh / max(kept + fresh, 1e-3))));
  }
  var shown = max(toColor(color), vec3f(0.0)) / view.exposure;
  if (!all(shown < vec3f(6.5e4))) { shown = clamp(toColor(now) / view.exposure, vec3f(0.0), vec3f(6e4)); }
  return Resolved(vec4f(shown, alpha), vec4f(shown, lock));
}
`);

export interface SuperResolutionInput {
  frame: number;
  color: GPUTexture;
  depth: GPUTexture;
  velocity: GPUTexture;
  /** From a stored velocity to the way that a surface went, in the coordinates of the picture. */
  motionScale: readonly [number, number];
  output: GPUTexture;
  camera: THREE.PerspectiveCamera;
  /** The camera's projection without jitter. */
  projection: THREE.Matrix4;
  /** Of the samples, in input pixels. */
  dx: number;
  dy: number;
  /** What the application multiplies the picture with before its tone curve. */
  exposure: number;
  reset: boolean;
}

/** Brings the middle of a picture that is ready for its tone curve to where few samples are compressed much. */
const MIDDLE = 1 / 9.6;

export class SuperResolution {
  private readonly graph: RenderGraph;
  private readonly buffer: GPUBuffer;
  private readonly view = View.create();
  private readonly sampler: GPUSampler;
  private readonly seen: GPUTexture[] = [];
  private histories: GPUTexture[] = [];
  private flip = 0;
  private readonly inverse = new THREE.Matrix4();
  private readonly previous = new THREE.Matrix4();

  constructor(device: GPUDevice) {
    this.graph = new RenderGraph(device);
    this.buffer = device.createBuffer({ size: View.size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
  }

  render(input: SuperResolutionInput) {
    const { graph, view, graph: { device } } = this, { color, output, camera, projection: { elements: p } } = input;
    const before = this.flip, now = this.flip ^= 1;
    if (!fits(this.histories[0], output)) {
      for (const texture of this.histories) texture.destroy();
      this.histories = [0, 1].map(() => this.texture(output, "rgba16float"));
      view.hasPast = 0;
    } else view.hasPast = Number(!input.reset);
    // The frame before keeps its own size.
    for (const i of this.seen[before] ? [now] : [before, now]) if (!fits(this.seen[i], color)) {
      this.seen[i]?.destroy();
      this.seen[i] = this.texture(color, "rg16float");
    }
    const last = this.seen[before]!;
    view.size.set([color.width, color.height]);
    view.oldSize.set([last.width, last.height]);
    view.outputSize.set([output.width, output.height]);
    view.oldJitter.set(view.jitter);
    view.jitter.set([input.dx, input.dy]);
    view.motionScale.set(input.motionScale);
    view.lens.set([p[0]!, p[5]!, p[8]!, p[9]!]);
    view.depthScale = p[10]!;
    view.depthOffset = p[14]!;
    view.exposure = input.exposure * MIDDLE;
    // The previous view's axis, read from this one.
    const old = this.inverse.multiplyMatrices(this.previous, camera.matrixWorld).elements;
    for (let i = 0; i < 4; i++) view.old[i] = -old[4 * i + 2]!;
    this.previous.copy(camera.matrixWorldInverse);
    device.queue.writeBuffer(this.buffer, 0, View.bytes(view));
    graph.beginRecording(input.frame);
    const settings = graph.import("resolve settings", this.buffer);
    const scene = graph.import("rendered picture", color);
    const motions = graph.createTexture({ name: "surface motion", width: color.width, height: color.height, format: "rgba16float" });
    const pasts = graph.createTexture({ name: "surface past", width: color.width, height: color.height, format: "rgba8unorm" });
    graph.addBlit(shader.blit("corner", "surface", ["rgba16float", "rgba8unorm", "rg16float"], "ThreeRT surface motion"), {
      view: settings, scene, depth: graph.import("depth", input.depth), velocity: graph.import("velocity", input.velocity),
      before: graph.import("last surfaces", last),
    }, motions, pasts, graph.import("surfaces", this.seen[now]!));
    graph.addBlit(shader.blit("corner", "resolve", [output.format, "rgba16float"]), {
      view: settings, scene, motions, pasts, linear: this.sampler,
      history: graph.import("last picture", this.histories[before]!),
    }, graph.import("picture", output), graph.import("next picture", this.histories[now]!));
    const encoder = device.createCommandEncoder();
    graph.endRecordingAndExecute(encoder);
    device.queue.submit([encoder.finish()]);
  }

  private texture({ width, height }: GPUTexture, format: GPUTextureFormat) {
    return this.graph.device.createTexture({
      size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
  }

  dispose() {
    for (const texture of [...this.seen.splice(0), ...this.histories.splice(0)]) texture.destroy();
    this.graph.dispose();
    this.buffer.destroy();
  }
}

const fits = (texture: GPUTexture | undefined, { width, height }: GPUTexture) => texture?.width === width && texture.height === height;
