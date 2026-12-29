// Which lights reach something in each square of the picture. The light loop (passes/camera/light-loop.ts) looks at every light
// of the view for every fragment: with seventeen of them, more than half of its time on an Adreno 740 went to lights
// that are too far away (2.2 of 4.1 ms at 720x405). The depth of the picture is known before the lights are needed, and
// a thousand squares are tested in no time.
import * as T from "three/webgpu";
import { ivec2, screenCoordinate, textureLoad } from "three/tsl";
import type { RenderGraph } from "../../graph/graph.ts";
import { Shader } from "../../graph/shader.ts";
import { array, f32, struct, u32, vec2f, vec2u, vec4f } from "../../graph/struct.ts";
import { nativeBackend } from "../../../three-compat.ts";

/** Pixels along the side of a square. */
const TILE = 16;
/** A bit for each light, and so many words of them side by side for every square. */
const BITS = 32;
export const TILE_LIGHTS = 8 * BITS;

const View = struct("View", {
  /** The projection's scale and shift. */
  lens: vec2f,
  shift: vec2f,
  depthScale: f32,
  depthOffset: f32,
  near: f32,
  lightCount: u32,
  size: vec2u,
  /** Without a perspective every light stays in every square. */
  everywhere: u32,
  words: u32,
  /** The position in view space and the range. Last, only those in use are sent. */
  lights: array(vec4f, TILE_LIGHTS),
});

const shader = new Shader("ThreeRT light tiles", /* wgsl */ `
@group(0) var depth: texture_depth_2d;
@group(0) var<uniform> view: View;
@group(0) var lists: texture_storage_2d<rg32uint, write>;
${View.wgsl}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let first = id.xy * ${TILE}u;
  if (any(first >= view.size)) { return; }
  let end = min(first + ${TILE}u, view.size);
  if (view.everywhere != 0u) {
    for (var word = 0u; word < view.words; word++) {
      let count = max(view.lightCount, word * ${BITS}u) - word * ${BITS}u;
      let all = select(0xffffffffu, (1u << (count & 31u)) - 1u, count < ${BITS}u);
      textureStore(lists, vec2u(id.x * view.words + word, id.y), vec4u(all, all, 0u, 0u));
    }
    return;
  }
  var low = 1.0;
  var high = 0.0;
  var sky = false;
  for (var y = first.y; y < end.y; y++) {
    for (var x = first.x; x < end.x; x++) {
      let d = textureLoad(depth, vec2u(x, y), 0);
      if (d >= 1.0) { sky = true; } else { low = min(low, d); high = max(high, d); }
    }
  }
  // Distances ahead of the camera. Glass can be anywhere in front of the solid surfaces.
  let near = view.depthOffset / (low + view.depthScale);
  let far = view.depthOffset / (high + view.depthScale);
  let behind = select(far, 1e9, sky);
  let a = vec2f(first) / vec2f(view.size) * 2.0 - 1.0;
  let b = vec2f(end) / vec2f(view.size) * 2.0 - 1.0;
  // The slopes of the square's edges. Rows count downwards.
  let s = (vec4f(a.x, -b.y, b.x, -a.y) + view.shift.xyxy) / view.lens.xyxy;
  for (var word = 0u; word < view.words; word++) {
    var solid = 0u;
    var open = 0u;
    for (var i = word * ${BITS}u; i < min(view.lightCount, (word + 1u) * ${BITS}u); i++) {
      let light = view.lights[i];
      let p = vec3f(light.xy, -light.z);
      let bit = 1u << (i & 31u);
      if (light.w <= 0.0) { solid |= bit; open |= bit; continue; }
      if (high > 0.0 && reaches(p, light.w, s, near, far)) { solid |= bit; }
      if (reaches(p, light.w, s, view.near, behind)) { open |= bit; }
    }
    textureStore(lists, vec2u(id.x * view.words + word, id.y), vec4u(solid, open, 0u, 0u));
  }
}
// A sphere and the box around the square's part of space.
fn reaches(p: vec3f, range: f32, s: vec4f, near: f32, far: f32) -> bool {
  let low = vec3f(min(s.xy * near, s.xy * far), near);
  let high = vec3f(max(s.zw * near, s.zw * far), far);
  let d = p - clamp(p, low, high);
  return dot(d, d) < range * range;
}
`);

export class LightTiles {
  /** Red holds the lights that reach the solid surfaces, green those that reach anything in front of them. */
  private readonly lists = new T.StorageTexture(1, 1);
  private readonly view = View.create();
  private columns = 0;
  private lines = 0;
  private uniform?: GPUBuffer;
  /** Of 32 lights each. */
  readonly words: number;

  constructor(lights: number) {
    this.words = Math.max(1, Math.ceil(lights / BITS));
    this.lists.format = T.RGIntegerFormat;
    this.lists.type = T.UnsignedIntType;
    this.lists.generateMipmaps = false;
    this.lists.magFilter = this.lists.minFilter = T.NearestFilter;
  }

  /** The lights at a pixel, as bits: those from 32 * `word` on. */
  at(solid: boolean, word: T.Node<"int"> | number = 0) {
    const square = ivec2(screenCoordinate).div(TILE);
    const lists = textureLoad(this.lists, this.words > 1 ? ivec2(square.x.mul(this.words).add(word), square.y) : square) as unknown as T.Node<"uvec4">;
    return solid ? lists.x : lists.y;
  }

  /** `rows` has the lights of the loop, four vectors for each, with position and range in the first. */
  run(renderer: T.WebGPURenderer, device: GPUDevice, graph: RenderGraph, camera: T.Camera, depth: GPUTexture, width: number, height: number, rows: readonly T.Vector4[], stride: number, count: number) {
    const { view, lists } = this, p = camera.projectionMatrix.elements;
    const columns = Math.ceil(width / TILE), lines = Math.ceil(height / TILE);
    if (this.columns < columns || this.lines < lines) {
      this.columns = Math.max(this.columns, columns);
      this.lines = Math.max(this.lines, lines);
      lists.setSize(this.columns * this.words, this.lines, 1);
    }
    view.lens.set([p[0], p[5]]);
    view.shift.set([p[8], p[9]]);
    view.depthScale = p[10];
    view.depthOffset = p[14];
    view.near = (camera as T.PerspectiveCamera).near;
    view.lightCount = count;
    view.words = this.words;
    view.size.set([width, height]);
    view.everywhere = Number(!(camera as T.PerspectiveCamera).isPerspectiveCamera);
    for (let i = 0; i < count; i++) rows[i * stride].toArray(view.lights, 4 * i);
    this.uniform ??= device.createBuffer({ label: "ThreeRT light tiles", size: View.size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.uniform, 0, View.bytes(view, View.offset("lights") + vec4f.size * count));
    renderer.initTexture(lists);
    graph.beginRecording(renderer.info.frame);
    graph.addDispatch(shader.kernel("main"), {
      depth: graph.import("depth", depth),
      view: graph.import("lights in view", this.uniform),
      lists: graph.import("light tiles", nativeBackend(renderer).get(lists).texture),
    }, Math.ceil(columns / 8), Math.ceil(lines / 8));
    const encoder = device.createCommandEncoder();
    graph.endRecordingAndExecute(encoder);
    device.queue.submit([encoder.finish()]);
  }

  dispose() {
    this.lists.dispose();
    this.uniform?.destroy();
  }
}
