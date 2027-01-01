/// <reference types="@webgpu/types" />
// The compute passes that make a cell's triangles.
//
// A patch is a triangle of the mesh. Each of its edges has a level of its own, a real number that only depends on where the
// edge is: both patches at an edge agree on it, and on every vertex there. The inside has the highest of the three. A patch of
// level L has 4^ceil(L) triangles. The vertices that the last step brought start on the edges of the coarser triangles and
// move to their places as the fraction grows, so nothing pops.
import { FIXED, SEAM } from "./topology.ts";

export const MAX_LEVEL = 7;
/** The capacity of a cell is met by taking so many half levels off all of its patches, the least that does. */
export const STEPS = 2 * MAX_LEVEL + 2;
/** Words of a cell's state: triangles and vertices for each step, then the step taken and what came of it. */
export const STATE_WORDS = STEPS * 2 + 4;
export const PATCH_GROUP = 256;
/** Levels that a place outside of the picture has less. */
export const ASIDE = 2;
export const PARAM_BYTES = 256;
export const RECORD_BYTES = 64;

/** Offsets in `Params`, in words. */
export const P = {
  world: 0, uv: 16, near: 28, far: 32, density: 36, floor: 37, reach: 38, height: 39, bias: 40, seam: 41, texel: 42, texels: 43,
  smooth: 44, patches: 45, triangles: 46, vertices: 47, stride: 48, uvAt: 49, colorAt: 50, colorSize: 51, outUV: 52, tangents: 53, bend: 54, inner: 55, view: 56,
} as const;

const common = /* wgsl */ `
struct Params {
  world: mat4x4f,
  // The matrix of the map, in columns.
  uv: mat3x3f,
  near: vec4f, far: vec4f,
  // Segments in a radian of the picture, and what the budget takes off every level.
  density: f32, floor_: f32, reach: f32, height: f32,
  bias: f32, seam: f32, texel: f32, texels: f32,
  smooth_: f32, patches: u32, triangles: u32, vertices: u32,
  stride: u32, uvAt: u32, colorAt: u32, colorSize: u32,
  outUV: u32, tangents: u32, bend: u32,
  // Where the camera looks, and the cosines of the angles at which less begins to do, and does.
  inner: f32,
  view: vec4f,
}
const STEPS = ${STEPS}u;
const MAX_LEVEL = ${MAX_LEVEL}.0;
const STEP = STEPS*2u;
const TOTAL = STEP+1u;
const BLOCKS = STEP+4u;
@group(0) @binding(0) var<uniform> params: Params;

// The distance that counts at a point. The one from where the camera is, and further off that from a place it has been at a
// moment ago: there nothing has to be made again for every step.
fn distanceTo(p: vec3f) -> f32 {
  let far = distance(p, params.far.xyz);
  return max(mix(distance(p, params.near.xyz), far, smoothstep(params.far.w*0.7, params.far.w, far)), params.near.w);
}
// How much farther off a place counts because it is not in the picture. Rays still meet it there.
fn aside(p: vec3f) -> f32 {
  let from_ = mix(params.near.xyz, params.far.xyz, smoothstep(params.far.w*0.7, params.far.w, distance(p, params.far.xyz)));
  let way = p-from_;
  let c = dot(way, params.view.xyz)/max(length(way), 1e-6);
  return exp2(${ASIDE}.0*(1.0-smoothstep(params.view.w, params.inner, c)));
}
fn counts(level: u32) -> vec2u { let n = 1u << level; return vec2u(n*n, (n+1u)*(n+2u)/2u); }
fn steps(level: f32) -> u32 { return u32(ceil(clamp(level, 0.0, MAX_LEVEL))); }
`;

const measure = /* wgsl */ `
@group(0) @binding(1) var<storage, read> source: array<f32>;
@group(0) @binding(2) var<storage, read> patches: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> levels: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> state: array<atomic<u32>>;
fn place(v: u32) -> vec3f {
  let i = v*params.stride;
  return (params.world*vec4f(source[i], source[i+1u], source[i+2u], 1)).xyz;
}
fn edge(a: vec3f, b: vec3f) -> f32 {
  let d = distanceTo((a+b)*0.5);
  let size = distance(a, b);
  // Finer than the picture shows, or than the map has anything for, is of no use.
  let level = min(log2(max(size*params.density/(d*aside((a+b)*0.5)), 1e-6)), log2(max(size/params.texel, 1e-6)))+params.floor_;
  return min(level, (params.reach-d)/(0.15*params.reach)*MAX_LEVEL);
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.patches) { return; }
  let patch_ = patches[id.x];
  let a = place(patch_.x);
  let b = place(patch_.y);
  let c = place(patch_.z);
  let e = vec3f(edge(b, c), edge(a, c), edge(a, b));
  let top = max(e.x, max(e.y, e.z));
  levels[id.x] = vec4f(e, top);
  for (var k = 0u; k < STEPS; k++) {
    let n = counts(steps(top-0.5*f32(k)));
    atomicAdd(&state[2u*k], n.x);
    atomicAdd(&state[2u*k+1u], n.y);
  }
}
`;

const choose = /* wgsl */ `
@group(0) @binding(4) var<storage, read_write> state: array<u32>;
@compute @workgroup_size(1) fn main() {
  var k = 0u;
  while (k < STEPS-1u && (state[2u*k] > params.triangles || state[2u*k+1u] > params.vertices)) { k++; }
  state[STEP] = k;
  state[TOTAL] = state[2u*k];
  state[TOTAL+1u] = state[2u*k+1u];
}
`;

const allocate = /* wgsl */ `
@group(0) @binding(3) var<storage, read> levels: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> state: array<u32>;
@group(0) @binding(5) var<storage, read_write> offsets: array<vec2u>;
var<workgroup> sums: array<array<vec2u, ${PATCH_GROUP}>, 2>;
fn need(patch_: u32) -> vec2u {
  if (patch_ >= params.patches) { return vec2u(0); }
  return counts(steps(levels[patch_].w-0.5*f32(state[STEP])));
}
// Where each patch of a group begins in the group, and what the group needs.
@compute @workgroup_size(${PATCH_GROUP}) fn group(@builtin(global_invocation_id) id: vec3u,
    @builtin(local_invocation_index) i: u32, @builtin(workgroup_id) block: vec3u) {
  let own = need(id.x);
  sums[0][i] = own;
  var from_ = 0u;
  for (var reach = 1u; reach < ${PATCH_GROUP}u; reach *= 2u) {
    workgroupBarrier();
    var sum = sums[from_][i];
    if (i >= reach) { sum += sums[from_][i-reach]; }
    sums[1u-from_][i] = sum;
    from_ = 1u-from_;
  }
  if (id.x < params.patches) { offsets[id.x] = sums[from_][i]-own; }
  if (i == ${PATCH_GROUP - 1}u) {
    state[BLOCKS+2u*block.x] = sums[from_][i].x;
    state[BLOCKS+2u*block.x+1u] = sums[from_][i].y;
  }
}
@compute @workgroup_size(1) fn blocks() {
  var sum = vec2u(0);
  for (var b = 0u; b < (params.patches+${PATCH_GROUP - 1}u)/${PATCH_GROUP}u; b++) {
    let own = vec2u(state[BLOCKS+2u*b], state[BLOCKS+2u*b+1u]);
    state[BLOCKS+2u*b] = sum.x;
    state[BLOCKS+2u*b+1u] = sum.y;
    sum += own;
  }
}
`;

// Which patch has the triangle or the vertex with a number.
const find = /* wgsl */ `
@group(0) @binding(2) var<storage, read> patches: array<vec4u>;
@group(0) @binding(3) var<storage, read> levels: array<vec4f>;
@group(0) @binding(4) var<storage, read> state: array<u32>;
@group(0) @binding(5) var<storage, read> offsets: array<vec2u>;
fn first(patch_: u32) -> vec2u {
  let b = BLOCKS+2u*(patch_/${PATCH_GROUP}u);
  return offsets[patch_]+vec2u(state[b], state[b+1u]);
}
fn owner(number: u32, column: u32) -> u32 {
  var low = 0u;
  var high = params.patches;
  while (high-low > 1u) {
    let middle = (low+high)/2u;
    if (first(middle)[column] <= number) { low = middle; } else { high = middle; }
  }
  return low;
}
// The first vertex of a row of a patch with n segments.
fn row(n: u32, k: u32) -> u32 { return k*(n+1u)-k*(k-min(k, 1u))/2u; }
`;

const vertices = /* wgsl */ `
${find}
@group(0) @binding(1) var<storage, read> source: array<f32>;
@group(0) @binding(6) var<storage, read_write> positions: array<f32>;
@group(0) @binding(7) var<storage, read_write> values: array<f32>;
@group(0) @binding(8) var heights: texture_2d<f32>;
@group(0) @binding(9) var filter_: sampler;

var<private> corner: vec3u;
var<private> level: vec4f;
var<private> segments: u32;

fn three(v: u32, at: u32) -> vec3f { let i = v*params.stride+at; return vec3f(source[i], source[i+1u], source[i+2u]); }
// The corners come in the same order from both sides of an edge, and the third has no part in it.
fn blend(a: vec3f, b: vec3f, c: vec3f, w: vec3f) -> vec3f { return a*w.x+(b*w.y+c*w.z); }
fn vector(w: vec3f, at: u32) -> vec3f { return blend(three(corner.x, at), three(corner.y, at), three(corner.z, at), w); }
fn number(w: vec3f, at: u32) -> f32 {
  return source[corner.x*params.stride+at]*w.x+(source[corner.y*params.stride+at]*w.y+source[corner.z*params.stride+at]*w.z);
}
struct Point { place: vec3f, normal: vec3f, uv: vec2f, lift: f32, free: f32, lod: f32 }
fn point(w: vec3f) -> Point {
  var p: Point;
  p.place = vector(w, 0u);
  p.normal = normalize(vector(w, 3u));
  let at = (params.world*vec4f(p.place, 1)).xyz;
  let d = distanceTo(at);
  p.lift = 1.0-smoothstep(params.reach*0.7, params.reach, d);
  p.free = 1.0;
  if (params.seam > 0.0) { p.free = smoothstep(0.0, params.seam, number(w, ${SEAM}u)); }
  p.uv = (params.uv*vec3f(number(w, params.uvAt), number(w, params.uvAt+1u), 1)).xy;
  // As much of the map as one segment covers.
  p.lod = log2(max(d*aside(at)*exp2(-params.floor_)/(params.density*params.texel), 1.0));
  return p;
}
fn sampleHeight(uv: vec2f, lod: f32) -> f32 { return textureSampleLevel(heights, filter_, uv, lod).x; }
fn raised(w: vec3f) -> vec3f {
  let p = point(w);
  var place = p.place;
  if (params.smooth_ > 0.0) {
    // The tangent planes of the corners pull the inside out: T. Boubekeur and M. Alexa, "Phong Tessellation", 2008.
    let a = three(corner.x, 0u); let b = three(corner.y, 0u); let c = three(corner.z, 0u);
    let na = three(corner.x, 3u); let nb = three(corner.y, 3u); let nc = three(corner.z, 3u);
    let round = blend(place-na*dot(place-a, na), place-nb*dot(place-b, nb), place-nc*dot(place-c, nc), w);
    place += (round-place)*params.smooth_*p.lift*p.free;
  }
  if (params.height != 0.0 || params.bias != 0.0) {
    place += p.normal*((sampleHeight(p.uv, p.lod)*params.height+params.bias)*p.lift*p.free);
  }
  return place;
}
struct Vertex { weights: vec3f, place: vec3f }
fn weights(i: vec3u, n: u32) -> vec3f { return vec3f(i)/f32(n); }
// A vertex on the edge across from corner \`side\`: on the grid of the edge, whatever the inside has.
fn onEdge(i: vec3u, side: u32) -> Vertex {
  let b = (side+1u)%3u;
  let c = (side+2u)%3u;
  let own = clamp(level[side], 0.0, MAX_LEVEL);
  let count = 1u << u32(ceil(own));
  let step = segments/count;
  let k = (i[c]+step/2u)/step;
  var w = vec3f(0);
  w[c] = f32(k)/f32(count);
  w[b] = f32(count-k)/f32(count);
  var v = Vertex(w, vec3f(0));
  v.place = raised(w);
  if ((k & 1u) == 1u) {
    let part = own-ceil(own)+1.0;
    if (part < 1.0) {
      var u = w; u[c] = f32(k-1u)/f32(count); u[b] = f32(count-k+1u)/f32(count);
      var o = w; o[c] = f32(k+1u)/f32(count); o[b] = f32(count-k-1u)/f32(count);
      let p = raised(u);
      let q = raised(o);
      v.place = mix((p+q)*0.5, v.place, part);
    }
  }
  return v;
}
fn settled(i: vec3u) -> Vertex {
  if (i.x == 0u) { return onEdge(i, 0u); }
  if (i.y == 0u) { return onEdge(i, 1u); }
  if (i.z == 0u) { return onEdge(i, 2u); }
  let w = weights(i, segments);
  return Vertex(w, raised(w));
}
fn vertex(i: vec3u) -> Vertex {
  var v = settled(i);
  let odd = i & vec3u(1);
  if (any(i == vec3u(0)) || all(odd == vec3u(0))) { return v; }
  let top = clamp(level.w, 0.0, MAX_LEVEL);
  let part = top-ceil(top)+1.0;
  if (part >= 1.0) { return v; }
  // It came into the middle of an edge between two that were there before.
  let step = select(select(vec3u(0, 1, 0xffffffffu), vec3u(1, 0, 0xffffffffu), odd.y == 0u), vec3u(1, 0xffffffffu, 0), odd.z == 0u);
  let a = settled(i+step);
  let b = settled(i-step);
  v.weights = mix((a.weights+b.weights)*0.5, v.weights, part);
  v.place = mix((a.place+b.place)*0.5, v.place, part);
  return v;
}

@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= state[TOTAL+1u]) { return; }
  let patch_ = owner(id.x, 1u);
  let v = id.x-first(patch_).y;
  corner = patches[patch_].xyz;
  level = levels[patch_]-0.5*f32(state[STEP]);
  segments = 1u << steps(level.w);
  let n = segments;
  let s = f32(2u*n+3u);
  var k = min(u32((s-sqrt(max(s*s-8.0*f32(v), 0.0)))*0.5), n);
  if (row(n, k) > v) { k--; }
  if (k < n && row(n, k+1u) <= v) { k++; }
  let j = v-row(n, k);
  let out = vertex(vec3u(n-j-k, j, k));
  positions[3u*id.x] = out.place.x;
  positions[3u*id.x+1u] = out.place.y;
  positions[3u*id.x+2u] = out.place.z;
  let width = params.stride-${SEAM - 3 + 1}u;
  var normal = normalize(vector(out.weights, 3u));
  if (params.bend == 1u) {
    // The normal of the raised surface, from how its height changes along two edges of the triangle.
    let p = point(out.weights);
    let e1 = three(corner.y, 0u)-three(corner.x, 0u);
    let e2 = three(corner.z, 0u)-three(corner.x, 0u);
    let face = cross(e1, e2);
    let area = dot(face, face);
    let uv0 = vec2f(source[corner.x*params.stride+params.uvAt], source[corner.x*params.stride+params.uvAt+1u]);
    let d1 = (params.uv*vec3f(vec2f(source[corner.y*params.stride+params.uvAt], source[corner.y*params.stride+params.uvAt+1u])-uv0, 0)).xy;
    let d2 = (params.uv*vec3f(vec2f(source[corner.z*params.stride+params.uvAt], source[corner.z*params.stride+params.uvAt+1u])-uv0, 0)).xy;
    let r = exp2(p.lod)/params.texels;
    let hu = (sampleHeight(p.uv+vec2f(r, 0), p.lod)-sampleHeight(p.uv-vec2f(r, 0), p.lod))/(2.0*r);
    let hv = (sampleHeight(p.uv+vec2f(0, r), p.lod)-sampleHeight(p.uv-vec2f(0, r), p.lod))/(2.0*r);
    let along = vec2f(hu*d1.x+hv*d1.y, hu*d2.x+hv*d2.y)*params.height*p.lift*p.free;
    if (area > 0.0) {
      let slope = (cross(e2, face)*along.x+cross(face, e1)*along.y)/area;
      normal = normalize(normal-(slope-normal*dot(slope, normal)));
    }
  }
  let at = id.x*width;
  values[at] = normal.x;
  values[at+1u] = normal.y;
  values[at+2u] = normal.z;
  for (var c = ${FIXED}u; c < params.stride; c++) { values[at+c-${SEAM - 3 + 1}u] = number(out.weights, c); }
}
`;

// The same words as in hybrid/tables/normals.ts and textures/surface.ts.
const triangles = /* wgsl */ `
${find}
@group(0) @binding(6) var<storage, read> positions: array<f32>;
@group(0) @binding(7) var<storage, read> values: array<f32>;
@group(0) @binding(8) var<storage, read_write> index: array<u32>;
@group(0) @binding(9) var<storage, read_write> records: array<u32>;
fn place(v: u32) -> vec3f { return vec3f(positions[3u*v], positions[3u*v+1u], positions[3u*v+2u]); }
fn value(v: u32, at: u32) -> f32 { return values[v*(params.stride-4u)+at]; }
fn pack(v: vec3f) -> u32 {
  let size = length(v);
  let n = vec3u(round(511.0*(select(vec3f(0), v/size, size > 0.0)+1.0)));
  return n.x | (n.y << 10u) | (n.z << 20u);
}
fn octaves(q: f32) -> f32 { return f32(bitcast<u32>(q*sqrt(2.0)) >> 23u)-63.0; }
fn densityCode(u: f32, v: f32) -> u32 {
  let peak = max(u, v);
  if (!(peak > 0.0 && peak < 1e18)) { return 0u; }
  let k = u32(clamp(octaves(peak*peak), 1.0, 127.0));
  let ratio = clamp(v/max(u, 1e-30), sqrt(0.5)/1024.0, sqrt(2.0)*1024.0);
  let cube = ratio*ratio*ratio;
  return k | (u32(max(octaves(cube*cube), 0.0)) << 7u);
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let t = id.x;
  if (t >= params.triangles) { return; }
  let normalAt = 4u*t;
  let cornerAt = 4u*params.triangles+12u*t;
  if (t >= state[TOTAL]) {
    // Room that nobody needs: a triangle without a size, which no pixel and no ray meets.
    index[3u*t] = 0u; index[3u*t+1u] = 0u; index[3u*t+2u] = 0u;
    return;
  }
  let patch_ = owner(t, 0u);
  let start = first(patch_);
  let q = t-start.x;
  let n = 1u << steps(levels[patch_].w-0.5*f32(state[STEP]));
  // Row k has 2(n-k)-1 triangles.
  let left = n*n-q;
  var up = u32(ceil(sqrt(f32(left))));
  if (up*up < left) { up++; }
  if (up > 1u && (up-1u)*(up-1u) >= left) { up--; }
  let k = n-up;
  let place_ = q-k*(2u*n-k);
  let j = place_/2u;
  let low = start.y+row(n, k)+j;
  let high = start.y+row(n, k+1u)+j;
  var v = select(vec3u(low, low+1u, high), vec3u(low+1u, high+1u, high), (place_ & 1u) == 1u);
  if (patches[patch_].w == 1u) { v = v.xzy; }
  index[3u*t] = v.x; index[3u*t+1u] = v.y; index[3u*t+2u] = v.z;

  let a = place(v.x);
  let b = place(v.y)-a;
  let c = place(v.z)-a;
  let face = cross(b, c);
  for (var i = 0u; i < 3u; i++) { records[normalAt+i] = pack(vec3f(value(v[i], 0u), value(v[i], 1u), value(v[i], 2u))); }
  // (What is as thin as a line faces as its corners do.)
  records[normalAt+3u] = select(records[normalAt], pack(face*1e6), dot(face, face) > 1e-24);

  var rgb = array<vec4f, 3>(vec4f(1), vec4f(1), vec4f(1));
  if (params.colorAt > 0u) {
    for (var i = 0u; i < 3u; i++) {
      rgb[i] = vec4f(value(v[i], params.colorAt), value(v[i], params.colorAt+1u), value(v[i], params.colorAt+2u), 1);
      if (params.colorSize == 4u) { rgb[i].w = value(v[i], params.colorAt+3u); }
    }
  }
  var scale = 1.0;
  for (var i = 0u; i < 3u; i++) { scale = max(scale, max(rgb[i].x, max(rgb[i].y, rgb[i].z))); }
  for (var i = 0u; i < 3u; i++) {
    let w = vec4u(round(vec4f(max(rgb[i].xyz, vec3f(0))*(255.0/scale), 255.0*(1.0-clamp(rgb[i].w, 0.0, 1.0)))));
    records[cornerAt+i] = w.x | (w.y << 8u) | (w.z << 16u) | (w.w << 24u);
  }
  records[cornerAt+3u] = bitcast<u32>(scale);

  var uv = array<vec2f, 3>();
  if (params.outUV > 0u) { for (var i = 0u; i < 3u; i++) { uv[i] = vec2f(value(v[i], params.outUV), value(v[i], params.outUV+1u)); } }
  let s = vec2f(uv[1].x-uv[0].x, uv[2].x-uv[0].x);
  let r = vec2f(uv[1].y-uv[0].y, uv[2].y-uv[0].y);
  let det = s.x*r.y-s.y*r.x;
  let metric = vec3f(dot(b, b), dot(b, c), dot(c, c));
  // Both are divided by the area, which can be less than the square of the smallest float.
  let area = dot(face, face);
  var density = 0u;
  if (area > 0.0) {
    density = densityCode((metric.z*s.x*s.x-2.0*metric.y*s.x*s.y+metric.x*s.y*s.y)/area,
      (metric.z*r.x*r.x-2.0*metric.y*r.x*r.y+metric.x*r.y*r.y)/area);
  }
  let tangent = (b*r.y-c*r.x)*sign(det);
  let size = abs(tangent.x)+abs(tangent.y)+abs(tangent.z);
  var o = tangent.xy/select(1.0, size, size > 0.0);
  if (tangent.z < 0.0) { o = (1.0-abs(o.yx))*select(vec2f(1), vec2f(-1), o < vec2f(0)); }
  let e = vec2u(round(127.0*(o+1.0)));
  for (var i = 0u; i < 3u; i++) {
    records[cornerAt+4u+2u*i] = bitcast<u32>(uv[i].x);
    records[cornerAt+5u+2u*i] = bitcast<u32>(uv[i].y);
  }
  records[cornerAt+10u] = e.x | (e.y << 8u) | (density << 16u) | select(0u, 1u << 30u, det < 0.0) | (params.tangents << 31u);
  records[cornerAt+11u] = 0u;
}
`;

const lines = /* wgsl */ `
@group(0) @binding(8) var<storage, read> index: array<u32>;
@group(0) @binding(10) var<storage, read_write> wires: array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let t = id.x;
  if (t >= params.triangles) { return; }
  let v = vec3u(index[3u*t], index[3u*t+1u], index[3u*t+2u]);
  var w = array<u32, 6>(v.x, v.y, v.y, v.z, v.z, v.x);
  for (var i = 0u; i < 6u; i++) { wires[6u*t+i] = w[i]; }
}
`;

export type Step = "measure" | "choose" | "group" | "blocks" | "vertices" | "triangles" | "lines";

/** The pipelines of a device, each with the bindings that its code names. */
export class Kernels {
  private readonly made = new Map<Step, { pipeline: GPUComputePipeline; layout: GPUBindGroupLayout; bindings: number[] }>();
  private readonly device: GPUDevice;
  constructor(device: GPUDevice) { this.device = device; }

  of(step: Step) {
    let k = this.made.get(step);
    if (!k) {
      const body = { measure, choose, group: allocate, blocks: allocate, vertices, triangles, lines }[step];
      const module = this.device.createShaderModule({ label: "ThreeRT tessellation " + step, code: common + body });
      const entryPoint = step === "group" || step === "blocks" ? step : "main";
      const pipeline = this.device.createComputePipeline({ label: "ThreeRT tessellation " + step, layout: "auto", compute: { module, entryPoint } });
      const bindings = { measure: [0, 1, 2, 3, 4], choose: [0, 4], group: [0, 3, 4, 5], blocks: [0, 4], vertices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
        triangles: [0, 2, 3, 4, 5, 6, 7, 8, 9], lines: [0, 8, 10] }[step];
      this.made.set(step, k = { pipeline, layout: pipeline.getBindGroupLayout(0), bindings });
    }
    return k;
  }
}

/** The level of an edge between two places of the world, as the measuring pass has it. For an estimate before there is any
 *  result of the GPU. */
export function edgeLevel(size: number, d: number, density: number, texel: number, floor: number, reach: number) {
  return Math.min(Math.log2(Math.max(size * density / d, 1e-6)) + floor, Math.log2(Math.max(size / texel, 1e-6)) + floor, (reach - d) / (0.15 * reach) * MAX_LEVEL);
}
