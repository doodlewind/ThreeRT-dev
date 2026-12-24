import { record } from "./hybrid-counters.ts";

// Optional first-specular-segment shortcuts. All visibility, diffuse and
// deeper paths continue to use the same native acceleration structure.
export type ReflectionMode = "hardware" | "screen-first" | "hit-reuse";

export class ReflectionPass {
  readonly mode: ReflectionMode;
  readonly reuse: boolean;
  private readonly device: GPUDevice;
  private readonly reduce?: GPUComputePipeline;
  private ranges?: GPUBuffer;
  private group?: GPUBindGroup;
  private tilesX = 0;
  private tilesY = 0;
  color?: GPUTexture;
  private previousMedium = false;

  // A resolved camera image already includes attenuation along a different
  // path. Also reject it on the first frame after a medium disappears.
  historyBlocker(color: GPUTexture | undefined, historyFrames: number, medium: boolean) {
    const previous = this.previousMedium;
    this.previousMedium = medium;
    if (medium) return "medium";
    if (historyFrames <= 1) return "history-reset";
    if (previous) return "previous-medium";
    return color ? null : "missing-color";
  }

  constructor(device: GPUDevice, mode: ReflectionMode) {
    this.device = device;
    this.mode = mode;
    this.reuse = mode !== "hardware";
    if (mode === "screen-first") this.reduce = device.createComputePipeline({
      label: "ThreeRT reflection depth", layout: "auto",
      compute: { module: device.createShaderModule({ code: depthWGSL }), entryPoint: "reduceDepth" },
    });
  }

  bind(entries: GPUBindGroupEntry[], depth: GPUTexture, velocity?: GPUTexture) {
    if (!this.reuse) return;
    // No previous draw on the first frame. The disabled lookup still needs
    // a sampled texture in the layout, so alias the read-only motion input.
    entries.push({ binding: 32, resource: velocity!.createView() },
      { binding: 36, resource: (this.color ?? velocity!).createView() });
    if (this.reduce) {
      this.tilesX = Math.ceil(depth.width / 16);
      this.tilesY = Math.ceil(depth.height / 16);
      const size = this.tilesX * this.tilesY * 17 * 8;
      if (this.ranges?.size !== size) {
        this.ranges?.destroy();
        this.ranges = this.device.createBuffer({ size, usage: GPUBufferUsage.STORAGE });
      }
      const ranges = { binding: 37, resource: { buffer: this.ranges } };
      entries.push(ranges);
      this.group = this.device.createBindGroup({ layout: this.reduce.getBindGroupLayout(0),
        entries: [{ binding: 1, resource: depth.createView() }, ranges] });
    }
  }

  encode(encoder: GPUCommandEncoder, ready: boolean) {
    if (ready && this.reduce) {
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.reduce);
      pass.setBindGroup(0, this.group!);
      pass.dispatchWorkgroups(this.tilesX, this.tilesY);
      pass.end();
    }
  }

  dispose() {
    this.ranges?.destroy();
    this.color = this.group = undefined;
  }
}

// A single dispatch builds min/max intervals for 16x16 and 4x4 tiles.
// Workgroup-local reduction, no cross-workgroup barriers or mip copies.
// Empty tiles have min > max. One 1080p view needs about 1.06 MiB.
const depthWGSL = /* wgsl */ `
@group(0) @binding(1) var depth: texture_depth_2d;
@group(0) @binding(37) var<storage, read_write> ranges: array<vec2f>;
var<workgroup> pairs: array<vec2f, 64>;
var<workgroup> quads: array<vec2f, 16>;

fn interval(p: vec2u, size: vec2u) -> vec2f {
  if (any(p >= size)) { return vec2f(1,0); }
  let z = textureLoad(depth, vec2i(p), 0);
  return vec2f(z, select(z, 0.0, z == 1.0));
}
fn mergeBounds(a: vec2f, b: vec2f) -> vec2f {
  return vec2f(min(a.x,b.x), max(a.y,b.y));
}

@compute @workgroup_size(8,8)
fn reduceDepth(@builtin(workgroup_id) cell: vec3u, @builtin(local_invocation_id) lid: vec3u,
    @builtin(local_invocation_index) i: u32, @builtin(num_workgroups) groups: vec3u) {
  let p = cell.xy * 16u + lid.xy * 2u;
  let size = textureDimensions(depth);
  let base = (cell.x + cell.y * groups.x) * 17u;
  pairs[i] = mergeBounds(mergeBounds(interval(p, size), interval(p + vec2u(1,0), size)),
                         mergeBounds(interval(p + vec2u(0,1), size), interval(p + vec2u(1,1), size)));
  workgroupBarrier();
  if (i < 16u) {
    let j = (i / 4u) * 16u + (i % 4u) * 2u;
    let bounds = mergeBounds(mergeBounds(pairs[j], pairs[j+1u]), mergeBounds(pairs[j+8u], pairs[j+9u]));
    quads[i] = bounds;
    ranges[base + 1u + i] = bounds;
  }
  workgroupBarrier();
  if (i == 0u) {
    var bounds = quads[0];
    for (var j = 1u; j < 16u; j++) { bounds = mergeBounds(bounds, quads[j]); }
    ranges[base] = bounds;
  }
}
`;

// The pixel that shows the point a ray has hit, or -1.
const hitPixelWGSL = /* wgsl */ `
fn interior(p: vec2i, size: vec2u) -> bool {
  return all(p >= vec2i(1)) && all(p < vec2i(size) - 1);
}

fn hitPixel(point: vec3f, dir: vec3f) -> vec2i {
  let clip = params.clipFromWorld * vec4f(point,1);
  if (clip.w <= 0.0 || clip.z <= 0.0 || clip.z >= clip.w) { return vec2i(-1); }
  let size = textureDimensions(depth);
  let uv = clip.xy / clip.w * vec2f(0.5,-0.5) + 0.5;
  let p = vec2i(floor(uv * vec2f(size)));
  if (!interior(p, size)) { return vec2i(-1); }
  let n = decodeOct(textureLoad(normals,p,0).xy);
  if (dot(n,dir) >= -0.08) { return vec2i(-1); }
  let z = textureLoad(depth,p,0);
  if (z == 1.0) { return vec2i(-1); }
  let delta = unproject(p,size,z).xyz - point;
  let pixel = 2.0 * clip.w * length(params.worldFromClip[0].xyz) / f32(size.x);
  if (abs(dot(delta,n)) > pixel * 0.65 || dot(delta,delta) > pixel * pixel * 9.0) { return vec2i(-1); }
  return p;
}
`;

// The picture knows the indirect light at a surface far better than a cell
// does. Take what arrived there in the last frame. The surface is shaded with
// its own material and today's lamps, so this holds for glossy ones and in fog.
export const screenLightWGSL = /* wgsl */ `
${hitPixelWGSL}
fn screenLight(point: vec3f, dir: vec3f) -> vec4f {
  // An external denoiser keeps the light of the last frame to itself.
  if (params.history.z < 0.0) { return vec4f(0); }
  let p = hitPixel(point, dir);
  if (p.x < 0) { return vec4f(0); }
  // Metals gather no diffuse light.
  let info = movementAt(textureLoad(normals,p,0)).info;
  let v = textureLoad(velocity,p,0);
  if (info.y < 0.0 || info.z < 0.0 || info.w > 0.45 || v.z < 2.0) { return vec4f(0); }
  let size = textureDimensions(depth);
  let q = p + vec2i(floor(v.xy + params.jitter.xy - params.jitter.zw + 0.5));
  if (!interior(q, size)) { return vec4f(0); }
  // Hand over to the cells at random towards the edge, or it shows as a line.
  let place = max(abs(vec2f(p) / vec2f(size) - 0.5), abs(vec2f(q) / vec2f(size) - 0.5));
  let edge = saturate(place * 10.0 - 4.0);
  if (1.0 - dot(edge,edge) <= f32(pathNoise >> 22u) / 1024.0) { return vec4f(0); }
  let light = textureLoad(previousDiffuse,q,0).rgb;
  if (!all(light >= vec3f(0)) || !all(light < vec3f(65504))) { return vec4f(0); }
  return vec4f(light / PI, 1.0);
}
`;

// Read the color for the reflected surface, not the reflecting receiver.
// Reprojection has already checked its previous ID, normal and world depth.
// The hit must face this ray. Glossy targets can return a completely different
// highlight to the camera or feed another mirror back into the history.
const historyWGSL = /* wgsl */ `
@group(0) @binding(36) var previousColor: texture_2d<f32>;

${hitPixelWGSL}
fn sameSurface(p: vec2i, id: u32) -> bool {
  return textureLoad(depth,p,0) < 1.0 && rowId(textureLoad(normals,p,0)) == id;
}

fn atHit(p: vec2i, size: vec2u, info: vec4f, t: f32) -> vec4f {
  if (info.x < 1.0 || info.z < 0.0 || (info.y >= 0.0 && (info.y < 0.34 || info.w > 0.45))) { return vec4f(0); }
  // A valid ray can hit a subpixel silhouette while the old camera
  // sampled the background. Both shortcuts must shade those hits again.
  let id = rowId(textureLoad(normals,p,0));
  if (!sameSurface(p + vec2i(1,0),id) || !sameSurface(p - vec2i(1,0),id) ||
      !sameSurface(p + vec2i(0,1),id) || !sameSurface(p - vec2i(0,1),id)) { return vec4f(0); }
  let v = textureLoad(velocity,p,0);
  if (v.z < 2.0) { return vec4f(0); }
  let q = p + vec2i(floor(v.xy + params.jitter.xy - params.jitter.zw + 0.5));
  if (!interior(q, size)) { return vec4f(0); }
  let c = textureLoad(previousColor,q,0);
  if (c.a < 0.99 || !all(abs(c.rgb) < vec3f(65504))) { return vec4f(0); }
  return vec4f(c.rgb, min(t,65504.0));
}
`;

const projectHitWGSL = /* wgsl */ `
fn projectHit(point: vec3f, dir: vec3f, t: f32, id: f32) -> vec4f {
  let p = hitPixel(point, dir);
  if (p.x < 0) { return vec4f(0); }
  let info = movementAt(textureLoad(normals,p,0)).info;
  if (info.x != id) { return vec4f(0); }
  return atHit(p, textureDimensions(depth), info, t);
}
`;

const screenWGSL = /* wgsl */ `
@group(0) @binding(37) var<storage, read> ranges: array<vec2f>;

// March in projected pixel units. The perspective divisor is retained to
// recover a world-space distance, including for rays towards the camera.
fn screenHit(origin: vec3f, dir: vec3f) -> vec4f {
  let size = textureDimensions(depth);
  let a = params.clipFromWorld * vec4f(origin,1);
  let b = params.clipFromWorld * vec4f(dir,0);
  if (a.w <= 0.0) { return vec4f(0); }
  let ndc = a.xyz / a.w;
  let scale = vec3f(vec2f(size) * vec2f(0.5,-0.5), 1);
  let start = ndc * scale + vec3f(vec2f(size)*0.5,0);
  let rate = (b.xyz - ndc*b.w) / a.w * scale;
  let major = max(abs(rate.x),abs(rate.y));
  if (major < 1e-5) { return vec4f(0); }
  let slope = rate / major;
  let positive = slope.xy >= vec2f(0);
  let stepSign = select(vec2f(-1),vec2f(1),positive);
  let inverse = stepSign / max(abs(slope.xy), vec2f(1e-7));
  let extra = select(vec2f(0),vec2f(1),positive);
  let invW = b.w / a.w;
  let tolerance = 2e-6 + 1.5 * abs(slope.z);
  var s = 1.5;
  var span = 16u;
  for (var i = 0u; i < 48u; i++) {
    let q = start + slope * s;
    let p = vec2i(floor(q.xy));
    if (!interior(p,size) || q.z <= 0.0 || q.z >= 1.0 ||
        major - s * invW <= s / params.up.w) { break; }
    let boundary = (floor(q.xy / f32(span)) + extra) * f32(span);
    let advance = (boundary - q.xy) * inverse;
    let ds = max(0.0, min(advance.x,advance.y)) + 0.002;
    let endZ = q.z + slope.z * ds;
    let lo = min(q.z,endZ) - tolerance;
    let hi = max(q.z,endZ) + tolerance;
    if (span > 1u) {
      let tile = vec2u(p) / 16u;
      let sub = vec2u(p) / 4u % 4u;
      let base = (tile.x + tile.y * ((size.x+15u)/16u)) * 17u;
      let bounds = ranges[base + select(1u + sub.x + sub.y*4u,0u,span == 16u)];
      if (bounds.x <= bounds.y && hi >= bounds.x) {
        if (lo > bounds.y) { break; }
        span /= 4u;
        continue;
      }
    } else {
      let z = textureLoad(depth,p,0);
      if (z < lo) { break; }
      if (z < 1.0 && z <= hi) {
        let attr = textureLoad(normals,p,0);
        let n = decodeOct(attr.xy);
        let facing = dot(n,dir);
        if (facing < -0.08) {
          // Intersect the local tangent plane, then check that the hit
          // actually projects to this pixel, on this ray segment.
          let visible = unproject(p,size,z).xyz;
          let t = dot(visible-origin,n) / facing;
          let w = 1.0 + t * invW;
          let u = t * major / max(w,1e-6);
          if (w > 0.0 && t > params.settings.x && t < params.up.w &&
              u >= s - 0.06 && u <= s + ds + 0.06) {
            return atHit(p, size, movementAt(attr).info, t);
          }
        }
      }
    }
    s += ds;
    span = min(16u, span * 4u);
  }
  return vec4f(0);
}
`;

export function reflectionWGSL(mode: ReflectionMode, counters: boolean) {
  // Generate only the requested path. Production shaders contain no atomics.
  const count = (key: Parameters<typeof record>[0]) => counters ? record(key) : "";
  const screen = mode === "screen-first";
  const reuse = mode === "hit-reuse";
  return {
    // Both shortcuts already show what the last frame knew.
    lightsHits: !screen && !reuse,
    code: screen || reuse ? historyWGSL + (screen ? screenWGSL : projectHitWGSL) : "",
    event: (key: Parameters<typeof count>[0]) => counters ? `if (specularRay) { ${count(key)} }` : "",
    before: counters || screen ? `
  if (specularRay && band == 0.0) {
    ${count("rays")}
    ${screen ? `if (params.bounce.w > 0.0) {
      let value = screenHit(start,dir);
      if (value.w > 0.0) { ${count("screenHits")} return value; }
    }` : ""}
  }` : "",
    hit: counters || reuse ? `
    if (specularRay && ix == 0u && band == 0.0) {
      ${count("hardwareHits")}
      ${reuse ? `if (params.bounce.w > 0.0 && row.optics.z == 0.0 &&
          (row.geometry.w > 0.5 || (row.geometry.z >= 0.34 && row.albedo.w <= 0.45))) {
        let value = projectHit(start + dir * hit.t, dir, hit.t, abs(row.geometry.y));
        if (value.w > 0.0) { ${count("reusedHits")} return value; }
      }` : ""}
    }` : "",
  };
}
