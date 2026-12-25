/// <reference types="@webgpu/types" />
import type { RenderGraph } from "../graph/graph.ts";
import { Shader } from "../graph/shader.ts";
import { localFalloff } from "../materials/volumes.ts";

// Cubes of cells around the camera, each twice as wide as the one inside it.
const levels = 8;
const side = 16;
const threads = 64;
// One more cell has the lights that reach past the last cube.
const outside = levels * side ** 3;
const cells = outside + 1;
// A point stays this many cells from the center, so rounding cannot leave the cube.
const half = side / 2 - 1;
// Lights without a range never quite end. If there are any, the lights a cell
// leaves out add up to less than this share of the light that surely arrives.
const negligible = 0.01;

/** One bit per light in every cell, in whole vectors. */
export function gridStride(lights: number) {
  return Math.ceil(lights / 128);
}
export function gridBytes(lights: number) {
  return cells * gridStride(lights) * 16;
}

/**
 * The center and the width of the widest cells. `reach` is the distance from
 * the camera to the end of the furthest light, along one axis. The narrowest
 * cells stay smaller than the usual range of a light, even if one light has a
 * huge range. Both change in steps, so a slow camera seldom needs a new grid.
 */
export function placeGrid(
  eye: { x: number; y: number; z: number }, reach: number, range: number, row: Float32Array, at: number
) {
  const width = 2 ** Math.ceil(Math.log2(Math.max(Math.min(reach / (half - 1), 2 ** (levels - 2) * range), 1e-3)));
  const step = 4 * width / 2 ** (levels - 1);
  row[at] = Math.round(eye.x / step) * step;
  row[at + 1] = Math.round(eye.y / step) * step;
  row[at + 2] = Math.round(eye.z / step) * step;
  row[at + 3] = width;
}

const cellsWGSL = /* wgsl */ `
const FINEST = ${2 ** (1 - levels)};
fn gridOrigin(center: vec3f, width: f32) -> vec3f { return floor(center / width) - ${side / 2}.0; }
`;

/** Visit the lights that can reach a point, in the order of their list. */
export const lightWalkWGSL = (listed: boolean) => /* wgsl */ `
const NO_LIGHT = 0xffffffffu;
struct LightWalk { count: u32, cell: u32, word: u32, bits: u32 }
${listed ? `${cellsWGSL}
// Zero stands for a list without a grid, where every light counts.
fn lightCell(list: u32, p: vec3f) -> u32 {
  let grid = vec2u(bitcast<vec4f>(materialLights[4u*list+2u]).xy);
  if (grid.y == 0u) { return 0u; }
  let place = bitcast<vec4f>(materialLights[4u*list+1u]);
  let d = abs(p - place.xyz);
  let level = max(0.0, ceil(log2(max(max(d.x, max(d.y, d.z)), 1e-30) / (place.w * FINEST * ${half}.0))));
  var cell = ${outside}u;
  if (level < ${levels}.0) {
    let width = place.w * FINEST * exp2(level);
    let c = vec3u(clamp(floor(p / width) - gridOrigin(place.xyz, width), vec3f(0), vec3f(${side - 1})));
    cell = ((u32(level) * ${side}u + c.z) * ${side}u + c.y) * ${side}u + c.x;
  }
  return grid.x + cell * grid.y;
}` : ""}
fn lightWord(walk: LightWalk) -> u32 {
  ${listed ? "if (walk.cell != 0u) { return materialLights[walk.cell + walk.word / 4u][walk.word % 4u]; }" : ""}
  let left = walk.count - walk.word * 32u;
  return select(0xffffffffu, (1u << (left & 31u)) - 1u, left < 32u);
}
fn walkLights(count: u32, cell: u32) -> LightWalk {
  var walk = LightWalk(count, cell, 0u, 0u);
  if (count > 0u) { walk.bits = lightWord(walk); }
  return walk;
}
fn nextLight(walk: ptr<function, LightWalk>) -> u32 {
  while ((*walk).bits == 0u) {
    (*walk).word += 1u;
    if ((*walk).word * 32u >= (*walk).count) { return NO_LIGHT; }
    (*walk).bits = lightWord(*walk);
  }
  let bit = firstTrailingBit((*walk).bits);
  (*walk).bits &= (*walk).bits - 1u;
  return (*walk).word * 32u + bit;
}
`;

// The list and its grid share a buffer, so a trace needs no other binding.
const shader = new Shader("ThreeRT light grid", /* wgsl */ `
@group(0) var<storage, read_write> rows: array<vec4u>;
${localFalloff}
${cellsWGSL}
fn vector(i: u32) -> vec4f { return bitcast<vec4f>(rows[i]); }

struct Box { low: vec3f, high: vec3f, center: vec3f, radius: f32 }
// The least and the most of a light that a box can get. A negative value
// marks a light that every point must see.
fn received(at: u32, box: Box) -> vec2f {
  let source = vector(at);
  let kind = source.w - f32((u32(max(0.0, source.w)) >> 2u) << 2u);
  if (kind != 1.0) { return vec2f(-1); }
  let falloff = vector(at + 2u);
  let nearest = distance(source.xyz, clamp(source.xyz, box.low, box.high));
  if (falloff.x > 0.0 && nearest >= falloff.x) { return vec2f(0); }
  let toLight = source.xyz - box.center;
  let away = max(length(toLight), 1e-20);
  let sine = min(1.0, box.radius / away);
  let cosine = sqrt(1.0 - sine * sine);
  let along = clamp(dot(toLight, vector(at + 3u).xyz) / away, -1.0, 1.0);
  let across = sqrt(1.0 - along * along);
  // The cone angle at the box, widened and narrowed by the angle of the box.
  let inside = sine >= 1.0;
  let best = select(along * cosine + across * sine, 1.0, inside || along >= cosine);
  let worst = select(along * cosine - across * sine, -1.0, inside || along <= -cosine);
  let color = abs(vector(at + 1u).rgb);
  let energy = max(color.r, max(color.g, color.b));
  let most = localAttenuation(falloff, nearest, best);
  // A black light can still give a custom material its direction.
  if (most > 0.0 && energy == 0.0) { return vec2f(-1); }
  return energy * vec2f(localAttenuation(falloff, away + box.radius, worst), most);
}

@compute @workgroup_size(${threads})
fn main(@builtin(global_invocation_id) id: vec3u) {
  let cell = id.x;
  if (cell > ${outside}u) { return; }
  let list = u32(vector(0u).x);
  let count = u32(vector(4u * list).w);
  let place = vector(4u * list + 1u);
  let shape = vector(4u * list + 2u);
  let grid = vec2u(shape.xy);
  let first = 4u * (list + 1u);
  let level = cell / ${side ** 3}u;
  let width = place.w * FINEST * exp2(f32(level));
  let c = vec3f(vec3u(cell, cell / ${side}u, cell / ${side ** 2}u) % ${side}u);
  // A little wider, for the rounding of the point that looks this cell up.
  let low = (gridOrigin(place.xyz, width) + c - 0.01) * width;
  let size = 1.02 * width;
  let box = Box(low, low + size, low + 0.5 * size, 0.8661 * size);
  let far = cell == ${outside}u;
  var least = 0.0;
  for (var i = 0u; i < count && shape.w > 0.0 && !far; i++) { least += max(0.0, received(first + 4u * i, box).x); }
  least *= ${negligible} / f32(max(count, 1u));
  for (var part = 0u; part < grid.y; part++) {
    var bits = vec4u(0);
    for (var i = 128u * part; i < min(count, 128u * (part + 1u)); i++) {
      let at = first + 4u * i;
      var reaches = false;
      if (far) {
        let light = vector(at);
        let range = vector(at + 2u).x;
        let d = abs(light.xyz - place.xyz);
        reaches = light.w <= 0.0 || (u32(light.w) & 3u) != 1u || range <= 0.0 ||
          max(d.x, max(d.y, d.z)) + range > ${half}.0 * place.w;
      } else {
        let light = received(at, box);
        reaches = light.y < 0.0 || (light.y > 0.0 && light.y >= least);
      }
      if (reaches) { bits[(i / 32u) % 4u] |= 1u << (i % 32u); }
    }
    rows[grid.x + cell * grid.y + part] = bits;
  }
}
`);

export function buildLightGrid(graph: RenderGraph, rows: GPUBuffer) {
  graph.addDispatch(shader.kernel("main"), { rows: graph.import("light lists", rows) }, Math.ceil(cells / threads));
}
