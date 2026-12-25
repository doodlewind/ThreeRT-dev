/// <reference types="@webgpu/types" />
import type * as THREE from "three/webgpu";
import { raysWGSL, shadowMaskWGSL, traceQuery } from "./hybrid-alpha.ts";
import { counterWGSL } from "./hybrid-counters.ts";
import { cellTraces, cellWGSL, coverageWGSL } from "./hybrid-coverage.ts";
import { gradientWGSL } from "./hybrid-environment.ts";
import type { Handle, RenderGraph } from "./hybrid-graph.ts";
import { historyWGSL } from "./hybrid-history-filter.ts";
import { pixelsWGSL } from "./hybrid-pixels.ts";
import { rayBudget, tally } from "./hybrid-sampling.ts";
import { Shader } from "./hybrid-shader.ts";
import { rayOriginWGSL } from "./hybrid-shadows.ts";
import type { ViewProgram } from "./hybrid-variant.ts";

const SKY_WIDTH = 64, SKY_HEIGHT = 32;

// The part of the hemisphere above a point that is open, up to the radius of the occlusion.
const ambientWGSL = (query: string) => /* wgsl */ `
fn ambient(origin: vec3f, normal: vec3f, cell: vec2u, count: u32) -> f32 {
  if (count == 0u) { return 1.0; }
  let frame = basis(normal);
  var hits = 0.0;
  for (var i = 0u; i < count; i++) {
    let xy = disk(i, count, cell, 3u);
    let d = frame * vec3f(xy, sqrt(max(0.0, 1.0 - dot(xy, xy))));
    var query: ray_query;
    ${query}
    let hit = rayQueryGetCommittedIntersection(&query);
    if (hit.kind != 0u) {
      hits += 1.0 - smoothstep(0.0, params.occlusionRadius, hit.t);
    }
  }
  return 1.0 - params.occlusionStrength * hits / f32(count);
}
`;
const ambientQuery = (candidates: boolean) => traceQuery("query", "2u", "params.occlusionRadius", "d", candidates);

/** Ambient occlusion with rays in every shadow cell. The shadow pass takes the result along, so that both are filtered
 * together. */
export function occlusionWGSL(view: ViewProgram) {
  const { coverage, counters, coverageRepair, origins, sampling, grid } = view;
  const counted = !!counters?.sampling;
  return /* wgsl */ `
${raysWGSL(coverage, "")}
${pixelsWGSL(view)}
${counters ? counterWGSL : ""}
${coverageRepair ? coverageWGSL : ""}
${rayOriginWGSL(origins)}
${ambientWGSL(ambientQuery(!!coverage))}
@group(0) var occlusionOut: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8)
fn traceOcclusion(@builtin(global_invocation_id) thread: vec3u) {
  let size = textureDimensions(depth);
  ${cellWGSL("occlusionOut", view)}
  if (!${cellTraces(view, grid.shadow)}) { return; }
  let z = textureLoad(depth, pixel, 0);
  let material = receiver(pixel);
  var open = 1.0;
  if (z < 1.0 && material.w >= 0.0) {
    let world = unproject(pixel, size, z);
    let normal = normalize(material.xyz);
    let origin = rayOrigin(pixel, size, z, world.xyz, normal, receiverBias(world, normal, size));
    ${sampling === "adaptive" ? "let flags = u32(textureLoad(velocity,pixel,0).w);" : ""}
    let count = ${rayBudget(sampling, "occlusion", "params.occlusionSamples")};
    ${tally(counted, "aoRays", "count")}
    ${tally(counted, "aoLimit", "params.occlusionSamples")}
    open = ambient(origin, normal, id.xy / u32(shadowStride / stride), count);
  }
  textureStore(occlusionOut, id.xy, vec4f(open));
}
`;
}

// Ambient occlusion and one bounce of light at a fraction of the rays. Each
// frame samples one pixel of every 4×4 block, in a dispatch of its own: rays
// spread one to a 2×2 block inside the shadow dispatch would cost as much as a
// ray for all four, since a GPU traces a group of neighbouring invocations
// together. The block's pixel moves on every frame, and the temporal filter
// gathers sixteen of them.
//
// The bounce shades nothing. A ray that leaves the scene brings the sky's
// light. One that meets a surface the last frame showed brings the colour it
// had there, with its texture, lamps and shadows. For the rest it takes a grey
// wall under the sun and the sky. No material code is needed, which is what
// makes indirect light slow on a mobile GPU.

// Pixel of a 4×4 block: the 2×2 block turns every frame, the pixel inside it
// once more every four frames, so sixteen frames visit all of them.
const sparseGridWGSL = /* wgsl */ `
@group(0) var occlusionIn: texture_2d<f32>;
fn occlusionPixel(cell: vec2i, size: vec2u) -> vec2i {
  let turn = params.frame;
  let block = 0x9cu >> (2u * (turn & 3u));
  let inner = 0x9cu >> (2u * (((turn >> 2u) + turn) & 3u));
  let offset = vec2i(vec2u(block, block >> 1u) & vec2u(1u)) * 2 + vec2i(vec2u(inner, inner >> 1u) & vec2u(1u));
  return min(cell * 4 + offset, vec2i(size) - 1);
}
`;
// The sky and the rays that the interleaved light leaves to its filters.
const sparseLightWGSL = /* wgsl */ `
@group(0) var skyMap: texture_2d<f32>;
${gradientWGSL}
fn skyAt(d: vec3f) -> vec3f {
  let l = params.environmentRotation * d;
  let uv = vec2f(atan2(l.z, l.x) / (2.0 * PI) + 0.5, asin(clamp(l.y, -1.0, 1.0)) / PI + 0.5);
  let texel = min(vec2i(uv * vec2f(${SKY_WIDTH}.0, ${SKY_HEIGHT}.0)), vec2i(${SKY_WIDTH - 1}, ${SKY_HEIGHT - 1}));
  return textureLoad(skyMap, texel, 0).rgb * skyMultiplier(d) * params.environmentIntensity;
}

// The ray's direction and whether it got away, in the 24 bits a float32 holds exactly. Below zero is no sample.
fn packRay(d: vec3f, open: bool) -> f32 {
  let o = d.xy / (abs(d.x) + abs(d.y) + abs(d.z));
  let e = select(o, (1.0 - abs(o.yx)) * select(vec2f(-1), vec2f(1), o >= vec2f(0)), d.z < 0.0);
  let q = vec2u(round((e * 0.5 + 0.5) * 2047.0));
  return f32(q.x | (q.y << 11u) | (u32(open) << 22u));
}
fn unpackRay(w: f32) -> vec4f {
  let bits = u32(max(w, 0.0));
  let e = vec2f(vec2u(bits, bits >> 11u) & vec2u(2047u)) / 2047.0 * 2.0 - 1.0;
  var d = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  if (d.z < 0.0) { d = vec3f((1.0 - abs(d.yx)) * select(vec2f(-1), vec2f(1), d.xy >= vec2f(0)), d.z); }
  return vec4f(normalize(d), f32(bits >> 22u));
}
`;

export function sparseOcclusionWGSL(view: ViewProgram) {
  const light = view.interleavedGI;
  // With a pass for cut-outs their test stays out of this one. Their share of the occlusion is not worth it.
  const ambient = view.cutoutPass ? `rayQueryInitialize(&query, scene, RayDesc(0x80u, 2u, 0.0, params.occlusionRadius, origin, d));
    rayQueryProceed(&query);` : ambientQuery(!!view.coverage);
  return /* wgsl */ `
${raysWGSL(light || view.cutoutPass ? "" : view.coverage, "")}
${pixelsWGSL(view)}
${sparseGridWGSL}
@group(0) var occlusionOut: texture_storage_2d<rgba32float, write>;
${light ? `${sparseLightWGSL}
@group(0) var bounceOut: texture_storage_2d<rgba16float, write>;
@group(0) var diffuseIn: texture_2d<f32>;
@group(0) var previousColor: texture_2d<f32>;
${shadowMaskWGSL}

// What the last frame showed of a point, or a negative alpha.
fn seenBefore(point: vec3f) -> vec4f {
  let none = vec4f(0, 0, 0, -1);
  let size = textureDimensions(depth);
  if (params.hasPreviousView == 0u || any(textureDimensions(previousColor) != size)) { return none; }
  let clip = params.clipFromWorld * vec4f(point, 1);
  if (clip.w <= 0.0) { return none; }
  let p = vec2i(floor((clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5) * vec2f(size)));
  if (any(p < vec2i(0)) || any(p >= vec2i(size))) { return none; }
  let z = textureLoad(depth, p, 0);
  if (z >= 1.0) { return none; }
  let delta = unproject(p, size, z).xyz - point;
  // Three pixels' width at this distance: a surface at a grazing angle is far from its pixel's centre.
  let reach = 6.0 * clip.w * length(params.worldFromClip[1].xyz) / f32(size.y);
  if (dot(delta, delta) > reach * reach) { return none; }
  let before = params.previousClipFromWorld * vec4f(point, 1);
  let q = vec2i(floor((before.xy / before.w * vec2f(0.5, -0.5) + 0.5) * vec2f(size)));
  if (before.w <= 0.0 || any(q < vec2i(0)) || any(q >= vec2i(size))) { return none; }
  let color = textureLoad(previousColor, q, 0).rgb;
  // Also false for a NaN, which must not enter the loop from frame to frame.
  if (!all(color >= vec3f(0)) || !all(color < vec3f(65504))) { return none; }
  return vec4f(color, 1);
}

fn bounced(point: vec3f, d: vec3f) -> vec3f {
  let seen = seenBefore(point);
  if (seen.w > 0.0) { return seen.rgb; }
  var light = PI * 0.5 * skyAt(normalize(vec3f(-d.x, abs(d.y) + 0.5, -d.z)));
  if (params.lightCount > 0u && params.lights[0].local == 0.0 && any(params.lights[0].color > vec3f(0))) {
    let sun = normalize(params.lights[0].position);
    var query: ray_query;
    rayQueryInitialize(&query, scene, RayDesc(0x84u, shadowMask(0u), 0.0, params.shadowDistance, point - d * 0.02, sun));
    rayQueryProceed(&query);
    // The surface turns towards the ray. Half of such a hemisphere faces the sun on average.
    let facing = 0.5 - 0.5 * dot(sun, d);
    if (rayQueryGetCommittedIntersection(&query).kind == 0u) { light += 0.6 * facing * params.lights[0].color; }
  }
  return 0.3 / PI * light;
}
` : ambientWGSL(ambient)}
// xyz = the point in the world, w = its visibility or its ray, or -1 for the sky.
@compute @workgroup_size(8, 8)
fn occlude(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(depth);
  if (any(id.xy >= textureDimensions(occlusionOut))) { return; }
  let pixel = occlusionPixel(vec2i(id.xy), size);
  let z = textureLoad(depth, pixel, 0);
  let material = receiver(pixel);
  var result = vec4f(0, 0, 0, -1);
  ${light ? "var incoming = vec3f(0);\n  var cosine = 1.0;" : ""}
  if (z < 1.0 && material.w >= 0.0) {
    let world = unproject(pixel, size, z);
    let normal = normalize(material.xyz);
    let origin = world.xyz + normal * receiverBias(world, normal, size);
    ${light ? `let xy = disk(0u, 1u, id.xy, 3u);
    // At one, the ray would lie in the surface.
    cosine = sqrt(max(0.01, 1.0 - dot(xy, xy)));
    let d = normalize(basis(normal) * vec3f(xy, cosine));
    var query: ray_query;
    rayQueryInitialize(&query, scene, RayDesc(0x80u, 2u, 0.0, params.secondaryDistance, origin, d));
    rayQueryProceed(&query);
    let hit = rayQueryGetCommittedIntersection(&query);
    if (hit.kind == 0u) { incoming = skyAt(d); }
    else { incoming = bounced(origin + d * hit.t, d); }
    // One bright pixel must not light its whole neighbourhood.
    let level = max(incoming.r, max(incoming.g, incoming.b));
    incoming *= min(1.0, 12.0 / max(level, 1e-6));
    result = vec4f(world.xyz, packRay(d, hit.kind == 0u));`
    : "result = vec4f(world.xyz, ambient(origin, normal, id.xy, params.occlusionSamples));"}
  }
  textureStore(occlusionOut, id.xy, result);
  ${light ? "textureStore(bounceOut, id.xy, vec4f(incoming, cosine));" : ""}
}
${light ? `
// The light around a sample, from about a hundred rays that landed on the same surface: along the rows of the grid,
// then along its columns. Nine rays are enough for a pixel that has seen sixteen frames. One that has just come into
// the picture takes this, or a single bright ray would be a square on a dark wall. rgb = light, a = share of sky.
fn widen(cell: vec2i, axis: vec2i, first: bool) -> vec4f {
  let here = textureLoad(occlusionIn, cell, 0);
  if (here.w < 0.0) { return vec4f(0); }
  let size = textureDimensions(depth);
  let last = vec2i(textureDimensions(occlusionIn)) - 1;
  let n = normalize(receiver(occlusionPixel(cell, size)).xyz);
  let slope = f32(size.y) / max(0.001, (params.clipFromWorld * vec4f(here.xyz, 1)).w);
  var sum = vec4f(0);
  var total = 0.0;
  for (var i = -5; i <= 5; i++) {
    let c = cell + axis * i;
    if (any(c < vec2i(0)) || any(c > last)) { continue; }
    let tap = textureLoad(occlusionIn, c, 0);
    if (tap.w < 0.0) { continue; }
    let plane = dot((tap.xyz - here.xyz) * slope, n) / 3.0;
    let same = saturate(dot(n, normalize(receiver(occlusionPixel(c, size)).xyz)));
    let w = exp2(-0.08 * f32(i * i) - plane * plane) * pow(same, 8.0);
    var light = textureLoad(diffuseIn, c, 0);
    if (first) { light.a = unpackRay(tap.w).w; }
    sum += light * w;
    total += w;
  }
  return sum / max(total, 1e-6);
}
@compute @workgroup_size(8, 8)
fn widenRows(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(occlusionIn))) { return; }
  textureStore(bounceOut, id.xy, widen(vec2i(id.xy), vec2i(1, 0), true));
}
@compute @workgroup_size(8, 8)
fn widenColumns(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(occlusionIn))) { return; }
  textureStore(bounceOut, id.xy, widen(vec2i(id.xy), vec2i(0, 1), false));
}` : ""}
`;
}

/** What the resolve needs to read these rays. */
export const sparseTapsWGSL = (light: boolean) => sparseGridWGSL + (light ? sparseLightWGSL + /* wgsl */ `
@group(0) var wideIn: texture_2d<f32>;
` : "");

// In the resolve, at pixel p with its position and normal: the nearest nine
// samples, weighted by their distance on the screen and to the local plane.
export const occlusionTaps = (light: boolean) => /* wgsl */ `{
    var occluded = vec2f(0);
    ${light ? `var glow = vec3f(0);
    var total = 0.0;
    // One for a pixel without a history, zero for one that has seen twelve frames.
    let young = 1.0 - smoothstep(2.0, 12.0, textureLoad(velocity, p, 0).z);
    var wide = vec4f(0);
    var wideTotal = 0.0;
    let mirror = reflect(normalize(surface.xyz * params.perspective - params.eye), n);` : ""}
    let last = vec2i(textureDimensions(occlusionIn)) - 1;
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        let cell = clamp(p / 4 + vec2i(x, y), vec2i(0), last);
        let tap = textureLoad(occlusionIn, cell, 0);
        let delta = (tap.xyz - surface.xyz) * slope;
        let plane = dot(delta, n);
        let away = vec2f(occlusionPixel(cell, size) - p);
        // The small second term keeps the closest sample where none lies on the plane.
        let w = select(0.0, exp2(-0.03 * dot(away, away) - plane * plane) + 1e-4 / (1.0 + dot(delta, delta)), tap.w >= 0.0);
        ${light ? `// Weigh the ray for this pixel's normal: the relief of a wall shows in the light it catches.
        let ray = unpackRay(tap.w);
        let light = textureLoad(diffuseIn, cell, 0);
        let facing = w * clamp(dot(ray.xyz, n) / light.a, 0.02, 2.0);
        glow += light.rgb * facing;
        total += facing;
        if (young > 0.0) {
          wide += textureLoad(wideIn, cell, 0) * w;
          wideTotal += w;
        }
        // The sky a gloss sees is around the mirror's direction. A narrower lobe would leave one ray to speak for all.
        occluded += vec2f(ray.w, 1.0) * facing * (max(dot(ray.xyz, mirror), 0.0) + 0.1);` : "occluded += vec2f(tap.w, 1.0) * w;"}
      }
    }
    masks.a = select(1.0, occluded.x / occluded.y, occluded.y > 1e-9);
    ${light ? `// A spire or a branch in front of the sky can have no sample at all.
    var incident = select(0.6 * skyAt(n), glow / total, total > 1e-9);
    if (wideTotal > 1e-9) {
      incident = mix(incident, wide.rgb / wideTotal, young);
      masks.a = mix(masks.a, wide.a / wideTotal, young);
    }
    textureStore(diffuseOut, p, vec4f(PI * incident, 1));` : ""}
  }`;

/** The history of the light that the interleaved rays bring. */
export const interleavedHistoryWGSL = (view: ViewProgram) => historyWGSL(view, {
  entry: "accumulateDiffuse",
  age: "params.diffuseAge",
  format: "rgba16float",
  // Nine rays say little about the range of the light: ask the wide estimate too, and leave the history room, more upwards.
  blend: /* wgsl */ `
@group(0) var wideIn: texture_2d<f32>;
fn blend(p: vec2i, q: vec2i, size: vec2u, motion: vec4f) -> vec4f {
  let now = textureLoad(signalIn, p, 0).rgb;
  let around = PI * textureLoad(wideIn, p / 4, 0).rgb;
  var lo = min(now, around);
  var hi = max(now, around);
  let edge = vec2i(size) - 1;
  for (var i = 0; i < 4; i++) {
    let c = textureLoad(signalIn, clamp(p + 5 * CROSS[i], vec2i(0), edge), 0).rgb;
    lo = min(lo, c);
    hi = max(hi, c);
  }
  let old = clamp(textureLoad(signalBefore, q, 0).rgb, 0.5 * lo, 2.0 * hi + 0.01);
  // Longer than a shadow's history: sixteen frames are only one visit to every pixel of a block.
  return vec4f(mix(now, old, historyWeight(motion.z, 0.97)), 1);
}
`,
});

// Averages of the environment map, large enough for a cosine lobe and small
// enough that one ray's texel stands for its surroundings.
const reduction = new Shader("ThreeRT sky", /* wgsl */ `
@group(0) var source: texture_2d<f32>;
@group(0) var target_: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2f(textureDimensions(source));
  var sum = vec3f(0);
  for (var y = 0u; y < 8u; y++) {
    for (var x = 0u; x < 8u; x++) {
      let uv = (vec2f(id.xy) + (vec2f(f32(x), f32(y)) + 0.5) / 8.0) / vec2f(${SKY_WIDTH}.0, ${SKY_HEIGHT}.0);
      sum += min(textureLoad(source, vec2i(uv * size), 0).rgb, vec3f(100.0));
    }
  }
  textureStore(target_, id.xy, vec4f(sum / 64.0, 1));
}
`);

export class SkyMap {
  private readonly device: GPUDevice;
  private source?: GPUTexture;
  private version = -1;
  private map?: GPUTexture;

  constructor(device: GPUDevice) { this.device = device; }

  /** An environment this can read: an equirectangular map. */
  static accepts(env: THREE.Texture | null | undefined, equirect: readonly number[]) {
    return !!env && !(env as THREE.CubeTexture).isCubeTexture && equirect.includes(env.mapping);
  }

  record(graph: RenderGraph, env: THREE.Texture, source: Handle<GPUTexture>) {
    const { device } = this;
    this.map ??= device.createTexture({
      label: "ThreeRT sky", size: [SKY_WIDTH, SKY_HEIGHT], format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const map = graph.import("sky", this.map);
    if (this.source === source.resource && this.version === env.version) return map;
    this.source = source.resource;
    this.version = env.version;
    graph.addDispatch(reduction.kernel("main"), { source, target_: map }, SKY_WIDTH / 8, SKY_HEIGHT / 8);
    return map;
  }

  dispose() {
    this.map?.destroy();
    this.map = this.source = undefined;
  }
}
