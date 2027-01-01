// What a ray finds: the tables of the materials at its hits, their shading, and the paths that go on from there. The
// types, tangent normals and BSDF math come from the native GPU library.
import { mirrorMask, traceQuery, softParticleGap, type Candidates } from "./alpha.ts";
import { surfaceIntersection } from "./hit-queue-wgsl.ts";
import { LAYERS } from "../prepare/particles.ts";
import { layerCapacity } from "../../shared/view.ts";
import { clustersWGSL } from "../../tables/materials/clusters.ts";
import { attributesWGSL, columnPixelWGSL } from "../../scene/attributes.ts";
import { channelsWGSL } from "./channels.ts";
import { decalsWGSL } from "./decals.ts";
import { gradientWGSL } from "../../tables/lights/environment.ts";
import { fieldsWGSL, loadedMap, type Field } from "../../tables/materials/fields.ts";
import { textureTable } from "../../tables/textures/surface.ts";
import { diskWGSL } from "./highlights.ts";
import { type Groups, hitRowsWGSL } from "../../tables/materials/hit-rows.ts";
import {
  blendModes, hasFlags, hitFlags, hitIn, isLayer, layerIn, lightListShift, lightModel, lightsOf, materialFlags, materialIn, materialOf, MaterialVectors, particleFlags,
  particleIn,
} from "../../tables/materials/layout.ts";
import { lightWalkWGSL } from "../../tables/lights/light-grid.ts";
import { lampAt, lampPicturesWGSL, lightListsWGSL } from "../../tables/lights/light-table.ts";
import { mediaWGSL } from "../../tables/materials/media.ts";
import { environments, environmentsWGSL } from "../../tables/materials/environments.ts";
import { modelFunctions, modelLighting } from "../../tables/materials/models.ts";
import { indirectLighting, physicalLighting, spectral, thinFilm } from "../../tables/materials/physical.ts";
import { sharpGloss } from "../../shared/receiver.ts";
import { reflectionWGSL, screenLightWGSL } from "../reflections/reflections.ts";
import type { PathUse } from "../../shared/program.ts";

// What the variables of these shaders have.
const row = hitIn("row"), layer = layerIn("row"), particle = particleIn("row"), props = materialIn("props"), model = lightModel.fields("fx.model");

// 40..47 are direct cube bindings. The r187 CubeTextureNode already
// adjusts handedness in setupUV. Environment maps use the same flip below.
function cubeWGSL(count: number) {
  const names = Array.from({ length: count }, (_, i) => i);
  return /* wgsl */ `
${names.map(i => `@group(0) var probe${i}: texture_cube<f32>;`).join("\n")}
fn cubeAt(slot: f32, direction: vec3f, level: f32) -> vec4f {
  switch u32(-slot) {
    ${names.map(i => `case ${i+1}u: { return textureSampleLevel(probe${i}, linearSampler, direction, level); }`).join("\n")}
    default: { return vec4f(0); }
  }
}
`;
}

// `bare`: floats without a filter, which have a binding of their own and negative numbers. `gathers`: the channels of
// which a program takes four texels at once.
function mapsWGSL(count: number | "table", packed: boolean, channels: boolean, bare: boolean, gathers: readonly string[]) {
  const size = bare ? "rtDimensions_2d_f32(slot,i32(level))" : "vec2u(1)", texel = bare ? "rtLoad_2d_f32(slot,pos,i32(level))" : "vec4f(0)";
  if (!count && !packed) return `
fn mapLevel(slot: f32, uv: vec2f, transform: bool, level: f32) -> vec4f { return vec4f(1.0); }
fn mapGrad(slot: f32, uv: vec2f, transform: bool, pixel: mat2x2f, offset: vec2f) -> vec4f { return vec4f(1.0); }
fn mapRise(slot: f32, uv: vec2f) -> vec2f { return vec2f(0); }
fn mapSize(slot: f32, level: u32) -> vec2u { return ${size}; }
fn modelTexture(model: vec4f, uv: vec2f, meshUV: bool) -> vec4f { return vec4f(1); }
fn loadAt(slot: f32, pos: vec2i, level: u32) -> vec4f { return ${texel}; }
${gathers.map(c => `fn gatherAt${c}(slot: f32, uv: vec2f) -> vec4f { return vec4f(0); }
`).join("")}`;
  const names = Array.from({ length: count === "table" ? 0 : count }, (_, i) => i);
  // One read of the texture with this number: straight from the table, or with a case for each binding.
  const read = (of: (image: string, filter: string) => string, other: string) => count === "table" ? `if (slot <= 0.0) { return ${other}; }
  return ${of("images[u32(slot)-1u]", "filters[u32(transforms[u32(slot)-1u].y.w)]")};` : `switch u32(slot) {
    ${names.map(i => `case ${i+1}u: { return ${of(`image${i}`, `filter${i}`)}; }`).join("\n")}
    default: { return ${other}; }
  }`;
  return /* wgsl */ `
struct UvTransform { x: vec4f, y: vec4f }
@group(0) var<storage,read> transforms: array<UvTransform>;
${count === "table" ? `@group(1) var images: binding_array<texture_2d<f32>, ${textureTable.textures}>;
@group(1) var filters: binding_array<sampler, ${textureTable.samplers}>;` : names.map(i => `@group(0) var image${i}: texture_2d<f32>;
@group(0) var filter${i}: sampler;`).join("\n")}

${packed ? `@group(0) var compactMaps: texture_2d_array<f32>;` : ""}

fn mapSize(slot: f32, level: u32) -> vec2u {
  ${read(image => `textureDimensions(${image},min(level,textureNumLevels(${image})-1u))`, packed ? "textureDimensions(compactMaps,0)" : size)}
}
fn loadAt(slot: f32, pos: vec2i, level: u32) -> vec4f {
  ${read(image => `textureLoad(${image},pos,level)`, packed ? "textureLoad(compactMaps,pos,i32(transforms[u32(slot)-1u].y.w),0)" : texel)}
}
fn wrapUV(x: f32, mode: u32) -> f32 {
  if (mode == 2u) { return 1.0 - abs(fract(x * 0.5) * 2.0 - 1.0); }
  return select(saturate(x), fract(x), mode == 1u);
}

// Gradient and MatCap coordinates are generated by the lighting model.
// They use the texture matrix and addressing, independent of the mesh UV set.
fn modelTexture(model: vec4f, uv: vec2f, meshUV: bool) -> vec4f {
  let slot = ${lightModel.fields("model").modelMap};
  let t = transforms[u32(slot)-1u];
  let flags = u32(t.x.w);
  var inputUV = uv;
  ${channels ? "if (meshUV) { inputUV = uvChannel(uv, (flags >> 4u)&3u); }" : ""}
  let p = vec3f(inputUV,1);
  let xy = vec2f(dot(t.x.xyz,p), dot(t.y.xyz,p));
  if (${lightModel.fields("model").modelMapNearest} < 0.5) { return mapLevel(slot,xy,false,0.0); }
  let st = vec2f(wrapUV(xy.x,flags&3u),wrapUV(xy.y,(flags>>2u)&3u));
  let dims = mapSize(slot,0u);
  return loadAt(slot,vec2i(min(vec2u(st*vec2f(dims)),dims-1u)),0u);
}
${packed ? `fn packedUV(slot: f32, uv: vec2f, filtered: bool) -> vec2f {
  let flags = u32(transforms[u32(slot)-1u].x.w);
  let modes = vec2u(flags, flags >> 2u) & vec2u(3u);
  let st = vec2f(wrapUV(uv.x, modes.x), wrapUV(uv.y, modes.y));
  // The sampler repeats for all of them. Other maps end half a texel before the border.
  let rim = select(vec2f(0.5) / vec2f(textureDimensions(compactMaps,0)), vec2f(0), (modes == vec2u(1u)) | vec2<bool>(!filtered));
  return clamp(st, rim, 1.0 - rim);
}
fn packedMap(slot: f32, uv: vec2f) -> vec4f {
  let t = transforms[u32(slot)-1u];
  let size = textureDimensions(compactMaps,0);
  let nearest = (u32(t.x.w) & 64u) != 0u;
  let st = packedUV(slot, uv, !nearest);
  if (nearest) { return textureLoad(compactMaps,vec2i(min(vec2u(st*vec2f(size)),size-1u)),i32(t.y.w),0); }
  return textureSampleLevel(compactMaps, linearSampler, st, i32(t.y.w), 0.0);
}` : ""}
${gathers.map(c => `fn gatherAt${c}(slot: f32, uv: vec2f) -> vec4f {
  ${read((image, filter) => `textureGather(${c}, ${image}, ${filter}, uv)`,
    packed ? `textureGather(${c}, compactMaps, linearSampler, packedUV(slot, uv, true), i32(transforms[u32(slot)-1u].y.w))` : "vec4f(0)")}
}`).join("\n")}
// Select the map only once. Repeated dynamic mapSize/loadAt switches for
// nearest and mip interpolation blow up when inlined into every TSL sample.
fn mapLevel(slot: f32, uv: vec2f, transform: bool, level: f32) -> vec4f {
  if (slot <= 0.0) { return vec4f(1.0); }
  let t = transforms[u32(slot)-1u];
  let p = vec3f(${channels ? "uvChannel(uv, (u32(t.x.w) >> 4u)&3u)" : "uv"}, 1);
  let xy = select(uv, vec2f(dot(t.x.xyz, p), dot(t.y.xyz, p)), transform);
  ${read((image, filter) => `textureSampleLevel(${image}, ${filter}, xy, level)`, packed ? "packedMap(slot, xy)" : "vec4f(1)")}
}
// The sampler finds the level, and how many reads it takes, from the two axes of what a pixel covers.
fn mapGrad(slot: f32, uv: vec2f, transform: bool, pixel: mat2x2f, offset: vec2f) -> vec4f {
  if (slot <= 0.0) { return vec4f(1.0); }
  var xy = uv + offset;
  var axes = pixel;
  if (transform) {
    let t = transforms[u32(slot)-1u];
    ${channels ? `let channel = (u32(t.x.w) >> 4u)&3u;
    xy = uvChannel(uv, channel) + offset;
    axes = channelPixel(channel, pixel);
    ` : ""}let m = mat2x2f(t.x.x, t.y.x, t.x.y, t.y.y);
    xy = m * xy + vec2f(t.x.z, t.y.z);
    axes = m * axes;
  }
  // An upscaler gets finer textures, like in the view.
  axes = axes * exp2(params.textureBias);
  ${read((image, filter) => `textureSampleGrad(${image}, ${filter}, xy, axes[0], axes[1])`, packed ? "packedMap(slot, xy)" : "vec4f(1)")}
}
// How much higher a bump map is at the next two pixels. Three.js reads it at "uv", whatever channel the texture names.
fn mapRise(slot: f32, uv: vec2f) -> vec2f {
  let t = transforms[u32(slot)-1u];
  let m = mat2x2f(t.x.x, t.y.x, t.x.y, t.y.y);
  let xy = m * uv + vec2f(t.x.z, t.y.z);
  let next = m * uvPixel;
  return vec2f(mapGrad(slot,xy,false,next,next[0]).r, mapGrad(slot,xy,false,next,next[1]).r) - mapGrad(slot,xy,false,next,vec2f(0)).r;
}
`;
}

/** The tables of the materials, for whatever a ray hits. `code` is that of the programs. */
export const tablesWGSL = (code: string, textures: number | "table", packed: boolean, cubes: number, own: readonly Field[], uv: boolean, groups: Groups, extra: boolean, channels: boolean, sides: boolean, fades: boolean, clusters = false) => /* wgsl */ `
${hitRowsWGSL(groups, fades, clusters)}
${MaterialVectors.wgsl}
${uv ? "@group(0) var<storage, read> corners: array<vec4u>;" : ""}
@group(0) var<storage, read> properties: array<Material>;
${packed || cubes ? "@group(0) var linearSampler: sampler;" : ""}
${extra ? attributesWGSL(clusters) : ""}
${sides ? columnPixelWGSL(extra, clusters) : ""}
${channels ? channelsWGSL : "fn setChannels(row: MaterialRow, tri: u32, b: vec2f) {}"}
${mapsWGSL(textures, packed, channels, own.some(({ type }) => type === loadedMap), [..."0123"].filter(c => code.includes(`gatherAt${c}(`)))}
${cubeWGSL(cubes)}
${fieldsWGSL(own, code)}
${uv ? `// UV0 on a triangle, and the word with its tangent and density (surface.ts).
struct SurfaceUV { at: vec2f, word: u32 }
fn surfaceUV(record: u32, weights: vec3f) -> SurfaceUV {
  let first = bitcast<vec4f>(corners[record]);
  let last = corners[record+1u];
  return SurfaceUV(first.xy*weights.x + first.zw*weights.y + bitcast<vec2f>(last.xy)*weights.z, last.z);
}
// How much of uv0 a unit of length of the object has, along u and along v (surface.ts).
fn uvDensity(word: u32) -> vec2f {
  let code = vec2f((vec2u(word) >> vec2u(16u,23u)) & vec2u(127u));
  let ratio = exp2((code.y-64.0)/12.0);
  return select(exp2(0.25*code.x-16.0)*min(vec2f(1),vec2f(1.0/ratio,ratio)), vec2f(0), code.x == 0.0);
}` : ""}
${clustersWGSL(clusters, uv)}
// The two sides of a pixel of the view for each unit of the way from the eye, first to this point and from there along d.
// They turn with the ray, like the picture in a mirror.
fn pixelFrom(start: vec3f, d: vec3f) -> mat2x3f {
  let x = params.worldFromClip[0].xyz;
  let y = params.worldFromClip[1].xyz;
  let view = normalize(start*params.perspective - params.eye);
  // The way is longer than the depth towards the edge of the picture. (A probe can also be beside the camera.)
  let size = 2.0*max(0.4,abs(dot(view,normalize(cross(x,y)))))/vec2f(textureDimensions(depth));
  let h = d - view;
  let k = h*(2.0/max(dot(h,h),1e-12));
  return mat2x3f((x - k*dot(h,x))*size.x,(k*dot(h,y) - y)*size.y);
}
// (An orthographic camera has pixels of one size.)
fn pixelGrowth(way: f32) -> f32 { return select(1.0,way,params.perspective != 0.0); }
// The pixel at the current hit, and what it covers of uv0 there.
var<private> rayPixel: mat2x3f;
var<private> uvPixel: mat2x2f;
fn mapAt(slot: f32, uv: vec2f, transform: bool) -> vec4f { return mapGrad(slot,uv,transform,uvPixel,vec2f(0)); }
`;

// Avoid inlining every surface program a second time inside a projection
// query. Ordinary decals only evaluate the very small standard material.
export const shadeWGSL = (name: string, cases: string) => /* wgsl */ `
fn ${name}(i: MatIn, row: MaterialRow, m: Material) -> HitMaterial {
  let layer = standardSurface(i, row, m);
  ${cases ? `
  let base = layer.value;
  var o = base;
  var coat = layer.coat;
  var fx = layer.fx;
  var localEnv = layer.localEnv;
  switch u32(${row.program}) {
    ${cases}
    default: {}
  }
  // (A program can also bring no direction at all.)
  if (!(dot(o.normal,o.normal) > 0.0)) { o.normal = i.n; }
  if (!(dot(fx.coatNormal,fx.coatNormal) > 0.0)) { fx.coatNormal = i.n; }
  return HitMaterial(o, saturate(coat), localEnv, fx);` : "return layer;"}
}`;

/** How the tables and the materials of the scene shape the shading of a hit. */
export interface PathLayout {
  /** The cases of the switches over the programs of surfaces, decals, volumes, lights and the final color. */
  surfaces: string;
  decalSurfaces: string;
  volumes: string;
  lights: string;
  directs: string;
  outputs: string;
  /** Some lamps project something. */
  pictures: boolean;
  reflection: ReturnType<typeof reflectionWGSL>;
  candidates: Candidates;
  /** Other candidates than soft particles. */
  solidCandidates: boolean;
  decals: boolean;
  layers: boolean;
  particles: boolean;
  soft: boolean;
  /** An object of a batch can be less opaque than its material. */
  fades: boolean;
  physicalFlags: number;
  sceneFog: boolean;
  localMedia: number;
  finiteLightSpecular: boolean;
  sharesRadiance: boolean;
  bounces: number;
  /** Reflections go as far as diffuse light. */
  reflected: boolean;
}

// Without room for all of them the farthest ones wait for the next query. On the diagonal of a quad a ray meets both of
// its triangles, equally far or almost.
const holdSheet = /* wgsl */ `if (${isLayer("resolved.row")} && inWorldSpace(resolved.row)) {
          let triangle = c.primitive_index | select(0u,0x80000000u,c.front_face);
          let room = layerBudget - sheets;
          var at = holds;
          while (at > 0u && held[at-1u].t > c.t) { at--; }
          let sheet = HeldSheet(c.t,c.instance_custom_data,c.geometry_index,triangle,c.barycentrics);
          if ((at > 0u && sameQuad(held[at-1u],sheet)) || (at < holds && sameQuad(held[at],sheet))) { continue; }
          more = more || holds == room;
          if (at == room) { continue; }
          holds = min(holds+1u,room);
          for (var k = holds-1u; k > at; k--) { held[k] = held[k-1u]; }
          held[at] = sheet;
          continue;
        }`;

/** Follows a ray through the scene and brings back its light, for every effect that traces for light. */
export function pathsWGSL(layout: PathLayout, use: PathUse, queued = false) {
  const {
    surfaces, decalSurfaces, volumes, lights: lightCases, directs: directCases, outputs: outputCases, pictures, candidates, solidCandidates,
    decals, layers, particles, soft, fades, physicalFlags, sceneFog, localMedia, finiteLightSpecular, sharesRadiance, bounces, reflected,
  } = layout;
  const receivers = use === "receivers";
  // Neither the shortcuts of the reflections nor their counters are for any other ray.
  const reflection = receivers ? layout.reflection : reflectionWGSL("hardware", false);
  const continued = sharesRadiance || bounces > 1, stacks = layers && particles, ownSkies = !!(physicalFlags & environments);
  return /* wgsl */ `
${finiteLightSpecular ? diskWGSL : ""}
${soft ? softParticleGap(solidCandidates) : ""}
${shadeWGSL("surface", surfaces)}
${outputCases ? `fn finalColor(i: MatIn, row: MaterialRow, m: Material, litOutput: vec4f) -> vec4f {
  let hit = i;
  switch u32(${row.program}) {
    ${outputCases}
    default: { return litOutput; }
  }
}` : ""}
${decals ? shadeWGSL("decalSurface", decalSurfaces) : ""}

${physicalLighting(physicalFlags)}
${lightListsWGSL}
${lightWalkWGSL}${pictures ? lampPicturesWGSL : ""}
${physicalFlags & modelLighting ? modelFunctions : ""}
${lightCases ? `
fn lightTerm(i: MatIn, program: u32, m: Material) -> mat2x3f {
  var base: MatOut;
  base.base = vec3f(1);
  base.emissive = vec3f(1);
  var o = base;
  switch program {
    ${lightCases}
    default: {}
  }
  return mat2x3f(o.base, o.emissive);
}` : ""}
${directCases ? `
struct DirectResponse { diffuse: vec3f, specular: vec3f }
fn directModel(hit: MatIn, m: Material, program: u32, rtSurface: MatOut, rtLightDirection: vec3f,
    rtLightColor: vec3f, previous: DirectResponse) -> DirectResponse {
  var rtResponse = previous;
  switch program {
    ${directCases}
    default: {}
  }
  return rtResponse;
}` : ""}

// Evaluate the same GGX distribution, Smith visibility and Fresnel functions
// used by the path tracer. Bound the width at a finite light's angular radius.
fn lighting(p: vec3f, m: MatOut, ng: vec3f, view: vec3f, f0: vec3f, coat: vec2f, baseWeight: f32,
    fx: PhysicalHit, tangent: vec3f, transmit: f32, open: f32, flags: u32${directCases || lightCases ? ", point: MatIn" : ""}${directCases ? ", props: Material, program: u32" : ""}) -> vec4f {
  let n = m.normal;
  ${directCases ? "var custom: DirectResponse;" : ""}
  ${physicalFlags & modelLighting ? `let model = u32(${model.model});
  if (model == MATCAP) { return vec4f(m.base * captureColor(fx.model,n,view),1); }
  if (model == NORMAL_VIEW) { return vec4f(normalColor(n,view),1); }
  if (model == SHADOW_MASK && (flags & ${hitFlags.receivesShadow}u) == 0u) { return vec4f(m.base,0); }
  var unshadowed = 1.0;` : ""}
  let nov = max(1e-4, dot(view, n));
  let diffuse = m.base * (1.0-m.metallic) * (1.0-transmit) / PI;
  let f90 = mix(m.specular,1.0,m.metallic);
  // Later bounces take on the color of a metal. What the surface of a dielectric reflects does not reach its diffuse
  // layer.
  let bounced = 1.0 + f0*laterBounces(m.roughness,nov);
  let clear = dielectricBase(m,fx);
  let sheenV = clothAlbedo(fx.sheenRoughness,nov);
  let ownLights = flags >> ${lightListShift}u;
  let list = lightList(ownLights);
  var ambient = vec3f(0);
  if (open > 0.0) { ambient = open * ambientIrradiance(n,list); }
  let matte = diffuse * roughShare(fx.diffuseRoughness,m.base,nov) * bodyOpen(fx,m.base*(1.0-m.metallic));
  let indirectDiffuse = matte*underCloth(fx,sheenV) + fx.sheen*(sheenV*saturate(fx.ao)/PI);
  let diffuseWeight = 1.0-fx.backdrop.a;
  let irradianceWeight = baseWeight * indirectDiffuse * diffuseWeight;
  var light = irradianceWeight * (fx.irradiance + ambient) + baseWeight * fx.backdrop.rgb * fx.backdrop.a;
  // Some models take light from behind the triangle too.
  let wraps = ${physicalFlags & modelLighting ? `model == TOON || model == SSS || model == SHADOW_MASK${directCases ? " || model == DIRECT_MODEL" : ""}` : "false"};
  // A mesh that receives no shadows does not get its own either.
  let receives = f32((flags >> 9u) & 1u);
  var walk = walkLights(list,p);
  for (var at = nextLight(&walk); at != NO_LIGHT; at = nextLight(&walk)) {
    ${lightCases ? "var" : "let"} lamp = ${lampAt(pictures, "at", "p")};
    ${lightCases ? "var" : "let"} kind = lightKind(lamp);
    ${lightCases ? `if (kind == IRRADIANCE_LIGHT || kind == RADIANCE_LIGHT) {
      let term = lightTerm(point,u32(lamp.position.x),properties[u32(lamp.position.y)]);
      if (kind == IRRADIANCE_LIGHT) {
        light += irradianceWeight * term[0];
        continue;
      }
      lamp.color = term[0];
      lamp.position = term[1];
      lamp.kind = DISTANT_LIGHT;
      kind = DISTANT_LIGHT;
    }` : ""}
    var radius = lamp.radius;
    // Keep bindings stable while a light is switched off. A conventional
    // lobe contributes exactly zero here, including any cast shadow. A
    // catcher still needs its mask and a custom direct model may use the
    // direction alone, so both must retain the original invocation.
    if (all(lamp.color == vec3f(0))${physicalFlags & modelLighting ? " && model != SHADOW_MASK" : ""}${directCases ? " && model != DIRECT_MODEL" : ""}) { continue; }
    let delta = towardsLight(lamp,p);
    let dist = max(length(delta), 0.0001);
    var l = delta / dist;
    var attenuation = 1.0;
    if (kind == AREA_LIGHT) {
      ${physicalFlags & modelLighting ? "if (model != 0u && model != SSS) { continue; }" : ""}
      let vector = rectangleIrradiance(lamp,p);
      attenuation = length(vector);
      if (attenuation < 1e-7) { continue; }
      l = vector/attenuation;
      radius = .5*dist*sqrt(attenuation/PI);
    } else if (kind == LOCAL_LIGHT) {
      attenuation = lightFalloff(lamp, dist, dot(l,lamp.direction));
    }
    let nol = max(0.0, dot(n,l));
    let col = saturate(dot(fx.coatNormal,l));
    // A triangle that faces away from a light lies in its own shadow. Without shadows only the shading normal counts.
    let shade = lamp.shadow * receives;
    let behind = dot(ng,l) <= 0.0;
    let frontLit = max(nol,coat.x*col) > 0.0 && !(behind && shade >= 1.0);
    if (attenuation > 0.0 && (frontLit || wraps)) {
      let limit = select(params.shadowDistance, lampDistance(dist, radius, vec2f(0)), kind != DISTANT_LIGHT);
      var visibility = vec3f(1);
      if (behind && !wraps) {
        visibility = vec3f(0);
      } else if (shade > 0.0) {
        visibility = lightVisibility(p + select(ng,-ng,behind) * params.normalBias, l, limit, lightCasters(lamp));
      }
      ${physicalFlags & modelLighting ? `if (model == SHADOW_MASK) {
        // ShadowMaskModel keeps the receiver color and multiplies the
        // per-light shadow masks. No BRDF, irradiance or ambient fill.
        unshadowed *= mix(1.0,visibility.r,saturate(shade));
        continue;
      }` : ""}
      ${directCases ? `if (model == DIRECT_MODEL) {
        let color = lamp.color * attenuation * mix(vec3f(1), visibility, shade);
        custom = directModel(point,props,program,m,l,color,custom);
        continue;
      }` : ""}
      let h = unitOr(view + l,n);
      ${finiteLightSpecular ? `let disk = kind == LOCAL_LIGHT && radius > 0.0 && dot(fx.grain,fx.grain) < 1e-6 &&
        fx.retro <= 0.0 && ownLights == 0u;
      let spread = select(radius / dist, 0.0, disk);` : "let spread = radius / dist;"}
      let a = clamp(max(m.roughness*m.roughness, spread), 0.035, 1.0);
      var response = vec3f(0);
      ${physicalFlags & modelLighting ? `if (model == TOON) {
        response = diffuse * diffuseWeight * toonIrradiance(fx.model,dot(n,l));
      } else if (model == PHONG || model == LAMBERT) {
        response = diffuse * diffuseWeight * nol;
        if (model == PHONG) { response += phongLobe(fx,n,h,view) * m.specular * nol; }
      } else` : ""} if (frontLit && nol > 0.0) {
        var spec = specularBRDF(f0,f90,fx,n,tangent,view,l,h,a,nov,nol);
        ${finiteLightSpecular ? `if (disk) {
          spec *= diskSpecularWeight(a,saturate(dot(n,h)),saturate(dot(view,h)),dot(n,view),dist*dist,radius);
        }` : ""}
        if (fx.retro > 0.0) {
          let v = reflect(-view,n);
          let retro = specularBRDF(f0,f90,fx,n,tangent,v,l,unitOr(v+l,n),a,nov,nol);
          spec = mix(spec,retro,saturate(fx.retro));
        }
        response = diffuse * diffuseWeight * roughDiffuse(fx.diffuseRoughness,m.base,nov,nol,dot(view,l)) *
          (1.0-f_schlick(clear,vec3f(f90),saturate(dot(view,h)))) + spec*bounced;
        if (any(fx.sheen > vec3f(0))) {
          response = response*underCloth(fx,max(sheenV,clothAlbedo(fx.sheenRoughness,nol))) +
            cloth(fx,saturate(dot(n,h)),nov,nol);
        }
        response *= baseWeight*nol;
      }
      ${physicalFlags & modelLighting ? "if (model == SSS) { response += subsurface(fx,n,view,l) * diffuseWeight * baseWeight; }" : ""}
      if (frontLit && coat.x > 0.0 && col > 0.0) {
        let ca = clamp(max(coat.y * coat.y, spread), 0.035, 1.0);
        let cov = max(1e-4,dot(view,fx.coatNormal));
        let cnh = saturate(dot(fx.coatNormal,h));
        let vh = saturate(dot(view,h));
        let lobe = d_ggx(ca*ca,cnh) * smithVisibility(ca*ca,cov,col) * f_schlick(vec3f(0.04),vec3f(1),vh).x;
        ${finiteLightSpecular ? "let weight = diskSpecularWeight(ca,cnh,vh,dot(fx.coatNormal,view),dist*dist,select(0.0,radius,disk));" : ""}
        response += vec3f(col * coat.x * lobe${finiteLightSpecular ? " * weight" : ""});
      }
      light += response * lamp.color * attenuation * mix(vec3f(1), visibility, shade);
    }
  }
  ${physicalFlags & modelLighting ? "if (model == SHADOW_MASK) { return vec4f(m.base,1.0-unshadowed); }" : ""}
  ${directCases ? `if (model == DIRECT_MODEL) {
    return vec4f(mix(custom.diffuse,fx.backdrop.rgb,fx.backdrop.a)+custom.specular,1);
  }` : ""}
  return vec4f(light,1);
}

${gradientWGSL}
fn environment(d: vec3f) -> vec3f {
  let local = params.environmentRotation * d;
  let tint = skyMultiplier(d);
  let radiance = tint * params.environmentIntensity;
  if (params.environment < 0.0) { return cubeAt(params.environment, vec3f(-local.x, local.yz), 0.0).rgb * radiance; }
  let st = env_uv(vec3f(local.z, local.y, -local.x));
  return mapLevel(params.environment, vec2f(st.x,1.0-st.y), false, 0.0).rgb * radiance;
}

// Everything a ray can find beyond the geometry. A traced lobe replaces all
// of Three's indirect light, so this is the only place that adds it. The
// lights are those of the surface the ray left.
fn distantRadiance(d: vec3f, lights: u32) -> vec3f {
  let ambient = ambientRadiance(d,lightList(lights));
  if (params.environment == 0.0) { return ambient; }
  return environment(d) + ambient;
}

${decals ? decalsWGSL : ""}
${reflection.code}
${sharesRadiance && receivers && reflection.lightsHits ? screenLightWGSL : ""}
${continued || ownSkies ? indirectLighting(!!(physicalFlags & modelLighting)) : ""}
${ownSkies ? environmentsWGSL : ""}
${sceneFog || localMedia ? mediaWGSL(sceneFog,localMedia,volumes,pictures) : ""}
${physicalFlags & spectral ? "var<private> splitSpectrum: bool;" : ""}
${continued ? `var<private> diffuseSeed: u32;
fn pathSeed(cell: vec2u, sampleSlot: u32, mirror: bool) -> u32 {
  let spacing = select(diffuseStride, reflectionStride, mirror);
  let logical = cell / u32(spacing / stride);
  return hash_hp(logical.x ^ (logical.y << 16u) ^ (sampleSlot * 0x9e3779b9u));
}` : ""}
${sharesRadiance ? `// Opaque lit surfaces share their light between rays. A narrow lobe or a nearby hit needs more detail than a cell holds.
fn shares(row: MaterialRow) -> bool {
  return ${row.unlit} <= 0.5 && (u32(${row.flags}) & ${hitFlags.blends}u) == 0u${layers ? ` && ${layer.blend} < ${blendModes.normal}.0` : ""};
}
// The light that leaves a surface towards the ray, and one in w if its cell knows it.
fn sharedLight(row: MaterialRow, p: vec3f, ng: vec3f, d: vec3f) -> vec4f {
  let light = hitLight(p, ng, d, false);
  if (pathTrains || light.w == 0.0) {
    markCell(findCell(p, ng, d, true, false), pathMarks | ASKS_LEAVING, p, ng, ${lightsOf("row")});
  }
  countLookup(light.w > 0.0);
  return light;
}` : ""}
${queued && sharesRadiance ? `// The same for the first hit of a ray, with the air in front of it.
fn sharedAtHit(resolved: ResolvedHit, bary: vec2f, t: f32, origin: vec3f, d: vec3f) -> vec4f {
  let p = origin + d * t;
  if (!shares(resolved.row) || t * pathSpread <= cellWidth(p)) { return vec4f(0); }
  let ng = readSurface(resolved, bary, p, d, 1u).input.ng;
  let light = sharedLight(resolved.row, p, ng, d);
  ${sceneFog && !localMedia ? `let props = ${materialOf("resolved.row")};
  let air = mediumSegment(origin + d * rayStart, p, 0.0, (u32(${props.flags}) & ${materialFlags.noFog}u) == 0u);
  return vec4f(air.rgb + air.w * light.rgb, light.w);` : "return light;"}
}` : ""}
${stacks ? `${queued ? "" : surfaceIntersection}
const WORLD = mat4x3f(1,0,0, 0,1,0, 0,0,1, 0,0,0);
// A billboard on the way of a ray. The highest bit of the triangle is its side.
struct HeldSheet { t: f32, slot: u32, geometry: u32, triangle: u32, bary: vec2f }
fn sameQuad(a: HeldSheet, b: HeldSheet) -> bool {
  return a.triangle/2u == b.triangle/2u && a.geometry == b.geometry && a.slot == b.slot;
}` : ""}
fn spectralPath(start: vec3f, dir: vec3f, segments: u32, specularRay: bool, sharp: bool, band: f32) -> vec4f {${reflection.before}
  var result = vec3f(0);
  var throughput = vec3f(1);
  var origin = start;
  var d = dir;
  // The way of the light from the start of this ray to the eye.
  var walked = distance(params.eye,start);
  var step = 0u;
  var firstHit = 0.0;
  ${sharesRadiance ? `// Until the path bends it can start or end at a distance.
  var begin = max(pathFrom, rayStart);
  var stops = pathStops;
  var reach = pathEnd();` : "var begin = rayStart; let reach = params.secondaryDistance;"}
  var lights = ${sharesRadiance ? "pathLights" : "0u"};
  // Layer crossings and refractions do not consume the specular bounce budget.
  ${layers ? "var sheets = 0u; var lastSheet = -1.0; let layerBudget = params.transparentLayers;" : ""}
  ${stacks ? `// Billboards in one plane that the ray meets from behind: where they end, and what the path had in front of them.
  var stackEnd = -1.0;
  var stackLight = vec3f(0);
  var stackThroughput = vec3f(0);
  // One query finds all of them up to the next surface, nearest first. The path meets them in turn, and then the surface.
  var held: array<HeldSheet,${layerCapacity}>;
  var holds = 0u;
  var more = false;
  ${queued ? `var taken = select(1u,0u,resumes);
  var solid = firstIntersection;` : `var taken = 1u;
  var solid: SurfaceIntersection;`}` : ""}
  let crossingBudget = params.transmissionCrossings;
  var crossings = 0u;
  ${sceneFog || localMedia ? "var travelled = 0.0;" : ""}
  for (var ix = 0u; ix < segments + crossingBudget${layers ? " + layerBudget" : ""}${stacks ? " + 1u" : ""}; ix++) {
    ${layers ? "let passed = max(begin, lastSheet);" : ""}
    ${stacks ? `// One that turns out to be clear does not use up a layer, so that there can be room for more.
    if (taken > holds || (taken == holds && more && sheets < layerBudget)) {
    holds = 0u;
    taken = 0u;
    more = false;` : queued ? "var hit = firstIntersection; if (ix > 0u || !resumes) {" : ""}
    var q: ray_query;
    ${reflection.event("pathQueries")}
    ${layers ? `let pathMask = select(select(4u,16u,crossings>=crossingBudget),
      select(32u,2u,crossings>=crossingBudget),sheets>=layerBudget);
    let mirrored = select(0u,${mirrorMask}u,sharp && sheets < layerBudget);` :
      candidates === "solid" ? "let pathMask = 4u;" : "let pathMask = select(4u,16u,crossings>=crossingBudget);"}
    ${layers ? `// A blended sheet does not bend the ray. Advance tMin on the
    // original ray instead of nudging a rounded world position, which
    // can hit the same sheet twice at large distances or grazing angles.
    let advance = max(max(1e-5,params.normalBias*0.05),passed*2.3841858e-7);
    let lower = select(begin,min(passed + advance,reach),lastSheet>=0.0);
    lastSheet = -1.0;` : ""}
    ${traceQuery("q", layers ? "pathMask | mirrored" : "pathMask", "reach", "d", candidates, false, layers, "pathMask", layers ? "lower" : "begin", "pixelFrom(start,d) * pixelGrowth(walked + c.t)",
      receivers ? "DRAWN_SIDES" : use === "probes" ? "pathSides" : "", stacks ? holdSheet : "")}
    ${stacks || queued ? `let next = rayQueryGetCommittedIntersection(&q);
    ${stacks ? "solid" : "hit"} = SurfaceIntersection(next.kind,next.t,next.instance_custom_data,next.geometry_index,next.primitive_index,
      next.barycentrics,next.front_face,next.object_to_world,next.world_to_object);
    }` : "let hit = rayQueryGetCommittedIntersection(&q);"}
    ${stacks ? `var hit = solid;
    if (taken < holds && (solid.kind == 0u || held[taken].t < solid.t)) {
      let s = held[taken];
      hit = SurfaceIntersection(1u,s.t,s.slot,s.geometry,s.triangle & 0x7fffffffu,s.bary,s.triangle >= 0x80000000u,WORLD,WORLD);
    } else {
      taken = holds;
      lastSheet = -1.0;
    }
    taken++;
    if (hit.t > stackEnd && all(abs(throughput) < vec3f(0.001))) { break; }` : ""}
    ${localMedia ? `// Evaluate the bounded field once, including on a sky ray.
    // Keep the march outside both branches, before loading the surface.
    ${sceneFog ? `var inFog = false;
    if (hit.kind != 0u) {
      let met = resolveHit(hit.instance_custom_data,hit.geometry_index,hit.primitive_index).row;
      inFog = (u32(${materialIn(materialOf("met")).flags}) & ${materialFlags.noFog}u) == 0u;
    }` : ""}
    let endpoint = origin+d*select(hit.t,reach,hit.kind==0u);
    let air = mediumSegment(origin+d*${layers ? "passed" : "begin"},endpoint,travelled,${sceneFog ? "inFog" : "false"}${volumes && ",sharp"});
    result += throughput * air.rgb;
    throughput *= air.w;` : ""}
    if (hit.kind == 0u) {
      result += throughput * ${use === "probes" ? "farLight(d,lights,reach < params.secondaryDistance)" : "distantRadiance(d,lights)"};
      break;
    }
    if (ix == 0u) { firstHit = min(hit.t, 65504.0);${use === "probes" ? " pathSlot = hit.instance_custom_data;" : ""} }
    let resolved = resolveHit(hit.instance_custom_data, hit.geometry_index, hit.primitive_index);
    var row = resolved.row;${reflection.hit}
    let p = origin + d * hit.t;
    rayFront = hit.front_face;
    rayModel = hit.object_to_world;
    rayInverse = hit.world_to_object;
    rayPixel = pixelFrom(start,d) * pixelGrowth(walked + hit.t);
    ${soft ? "var" : "let"} h = readSurface(resolved, hit.barycentrics, p, d, step+1u);
    ${soft ? `if (isMarked(${particle.stride}) && (u32(${particle.kind}) & ${particleFlags.soft}u) != 0u) { h.input.power = nextOpaqueDistance(p,d); }` : ""}
    let ng = h.input.ng;
    let props = ${materialOf("row")};
    ${sharesRadiance ? `// A mesh that only shows its back is turned round for the rays, unless its rows are a group's (gather.ts).
    let hides = u32(${props.flags}) >> ${Math.log2(materialFlags.hidesBack)}u;
    let kept = hides == 2u && (DRAWN_SIDES == 0u || isMarked(${hitIn("materials[hit.instance_custom_data]").normals}));
    if (stops && ${row.transmission} <= 0.0 && hides != 0u && hit.front_face == kept) {
      pathBehind = true;
      break;
    }` : ""}
    ${sceneFog && !localMedia ? `// The air in front of a surface belongs to the ray. The cache holds
    // what leaves the surface, so this comes before any use of it.
    let air = mediumSegment(origin+d*${layers ? "passed" : "begin"},p,travelled,(u32(${props.flags}) & ${materialFlags.noFog}u) == 0u);
    result += throughput * air.rgb;
    throughput *= air.w;` : ""}
    ${sceneFog ? (layers ? "travelled += hit.t - passed;" : "travelled += hit.t - begin;") : ""}
    ${sharesRadiance ? `// One that has to be shaded only shares the indirect light that arrives.${queued ? " One that resumes has asked already." : ""}
    let cacheable = shares(row);
    if (cacheable && !pathShades${queued ? " && (ix > 0u || !resumes)" : ""} && hit.t * pathSpread > cellWidth(p)) {
      let light = sharedLight(row, p, ng, d);
      if (light.w > 0.0) {
        result += throughput * light.rgb;
        break;
      }
    }
` : ""}
    let layer = surface(h.input, h.row, props);
    let finish = ${decals ? "projected(p, ng, -d, layer, step+1u)" : "layer"};
    ${sharesRadiance || ownSkies ? "var" : "let"} m = finish.value;
    let coat = finish.coat;
    ${physicalFlags & thinFilm ? "var" : "let"} fx = finish.fx;
    let tangent = h.input.t*fx.grain.x + h.input.b*fx.grain.y;
    let nov = saturate(dot(-d, m.normal));
    ${physicalFlags & thinFilm ? "fx.thin = thinFilm(m,fx,nov);" : ""}
    let coatF = coat.x * f_schlick(vec3f(0.04), vec3f(1), saturate(dot(-d,fx.coatNormal))).x;
    let baseWeight = 1.0 - coatF;
    let sheet = ${layers ? isLayer("row") : "false"};
    var coverage = 1.0;
    if (sheet || ${hasFlags("row", hitFlags.blends)}) {
      setChannels(row,resolved.triangle,hit.barycentrics);
      let vertexAlpha = ${fades ? "instanceOpacity(row)" : `select(1.0,-1.0-${row.ior},sheet && ${row.ior} < 0.0)`};
      coverage = saturate(vertexAlpha * m.opacity * h.input.custom.a * ${props.opacity} * mapAt(${props.alphaMap},h.uv,true).r);
      ${layers ? `if (sheet) {
        lastSheet = hit.t;
        ${stacks ? `// Found while there was a layer left. The next query leaves such surfaces out.
        if (sheets >= layerBudget) { continue; }` : ""}
        if (coverage <= 0.0 && ${layer.blend} < ${blendModes.custom}.0) { continue; }
      }` : ""}
    }
    // Continue through primary transmission and sheets, stopping at
    // the first scattering event. A window can hide a bright source.
    ${!receivers ? "" : "if (step == 0u && specularRay) { noteEmitter(hit.instance_custom_data, hit.primitive_index, p, throughput * coverage * baseWeight * m.emissive); }"}
    // Share lighting and its shadow queries across opaque and layered hits
    // so drivers only inline the secondary material program once.
    ${sharesRadiance ? "var" : "let"} f0 = specularBase(m,fx);
    let transmission = select(saturate(fx.transmission * (1.0-m.metallic)),0.0,sheet);
    ${sharesRadiance ? `// A mirror looks different to every ray.
    let polished = coat.x > 0.0 || (m.roughness < 0.25 && max(f0.r,max(f0.g,f0.b)) > 0.1)${ownSkies && physicalFlags & modelLighting ? ` || (${props.environment} > 0.0 && ${model.model} > 0.0)` : ""};
    let stores = pathShades && cacheable && !polished && transmission <= 0.0;
    // Rays from all directions read a cell. Spread the gloss over all of them,
    // or it keeps the highlight that one direction happens to see.
    if (stores${physicalFlags & modelLighting ? ` && ${model.model} == 0.0` : ""}) {
      let energy = glossEnergy(clamp(m.roughness,0.02,1.0),clamp(nov,1e-4,1.0));
      let clear = glossShare(filmed(dielectricBase(m,fx),fx.thin[0],fx,nov),m.specular,energy);
      let metal = glossShare(filmed(saturate(m.base),fx.thin[1],fx,nov),1.0,energy);
      m.base = mix(m.base * (1.0-clear) + clear,metal,saturate(m.metallic));
      m.metallic = 0.0;
      m.specular = 0.0;
      f0 = vec3f(0);
    }` : ""}
    ${ownSkies ? `let around = ownEnvironment(props,m,fx,coat,coatF,nov,transmission,d,h.uv,lightList(${lightsOf("row")}),finish.localEnv);
    if (${row.unlit} > 0.5) { m.emissive = m.emissive*around.scale + around.light; }` : ""}
    ${continued ? `// The first segment selects the budget. The material at this hit
    // selects the next lobe. A diffuse receiver can see the environment
    // reflected in a metal wall, even with one primary reflection segment.
    let standard = coat.x == 0.0 && fx.backdrop.a == 0.0 && nov > 0.0${physicalFlags & modelLighting ? ` && ${model.model} == 0.0` : ""};
    ${physicalFlags & modelLighting ? `let model = u32(${model.model});` : ""}
    let matte = ${physicalFlags & modelLighting ? "model == 0u || model == LAMBERT || model == PHONG || model == SSS" : "true"};
    let solid = !sheet && transmission <= 0.0 && coverage >= 1.0${ownSkies ? " && !around.alone" : ""};
    let scatters = matte && !specularRay;
    let onward = step + 1u < segments && ${reflected ? `(!specularRay || step + 1u < ${bounces}u)` : "!specularRay"} && solid && (standard || scatters)${sharesRadiance ? " && !stores" : ""};` : ""}
    ${sharesRadiance ? `var arriving = vec4f(0);
    var response = vec3f(0);` : ""}
    var lit = vec4f(0.0,0.0,0.0,1.0);
    if (${row.unlit} <= 0.5) {
      // Ambient light fills a surface where the path ends. A path that
      // carries on finds it at the far end, behind any occluder.
      ${sharesRadiance ? "var" : "let"} fill = ${continued ? `select(1.0,0.0,onward${ownSkies ? " || around.alone" : ""})` : ownSkies ? "select(1.0,0.0,around.alone)" : "1.0"};
      ${sharesRadiance ? `// The cache knows how much of it gets here, and what other surfaces add.
      if (cacheable && !(onward && standard)${ownSkies ? " && !around.alone" : ""}) {
        ${receivers && reflection.lightsHits ? "if (specularRay) { arriving = screenLight(p, d); }" : ""}
        // A cell reaches behind the surface that the ray left if that is
        // nearer than about half of it.
        if (arriving.w == 0.0 && (stores || hit.t > 0.5 * cellWidth(p))) {
          arriving = hitLight(p, ng, d, true);
          if (pathMarks != 0u && (pathTrains || arriving.w == 0.0)) { markCell(findCell(p, ng, d, true, true), pathMarks | ASKS_ARRIVING, p, ng, ${lightsOf("row")}); }
        }
      }
      if (stores && arriving.w == 0.0${ownSkies ? " && !around.alone" : ""}) { arriving = vec4f(ambientIrradiance(ng, lightList(${lightsOf("row")})) / PI, 1.0); }
      if (arriving.w > 0.0) { fill = 0.0; }` : ""}
      lit = lighting(p,m,ng,-d,f0,coat,baseWeight,fx,tangent,transmission,fill,u32(${row.flags})${directCases || lightCases ? ",h.input" : ""}${directCases ? `,props,u32(${hitIn("h.row").program})` : ""});
      ${sharesRadiance ? `if (arriving.w > 0.0) {
        // Rays bring the light of a lobe too.
        let continues = step + 1u < segments && !onward && transmission <= 0.0 && coverage >= 1.0;
        response = evenResponse(m,fx,coatF,nov,transmission,
          vec3f(select(1.0,0.0,onward),
            select(1.0,0.0,continues && m.roughness <= 0.22),
            select(1.0,0.0,continues && coat.x > 0.0 && coat.y <= 0.22) * glossOpen(fx,saturate(dot(-d,fx.coatNormal)),coat.y)));
        if (!stores) { lit += vec4f(response * arriving.rgb,0.0); }
      }` : ""}
      ${ownSkies ? "lit = vec4f(lit.rgb*around.scale + around.light,lit.a);" : ""}
    }
    ${layers ? `if (sheet) {
      // An additive emitter leaves the background untouched.
      let additive = ${layer.blend} >= ${blendModes.additive}.0 && ${layer.blend} < ${blendModes.node}.0;
      var radiance = baseWeight * m.emissive + lit.rgb;
      var alpha = coverage * lit.a;
      var added = vec3f(0);
      var weight = vec3f(1);
      ${outputCases ? `let adjusted = finalColor(h.input,h.row,props,vec4f(radiance,alpha));
      radiance = adjusted.rgb;
      alpha = saturate(adjusted.a);` : ""}
      if (customLayer(${layer.blend})) {
        let blend = customBlend(${layer.blend},radiance,alpha);
        added = blend.added;
        weight = blend.weight;
      }
      else if (${layer.blend} >= ${blendModes.subtract}.0) { weight = max(vec3f(0),1.0-alpha*radiance); }
      else if (${layer.blend} >= ${blendModes.multiply}.0) { weight = mix(vec3f(1),radiance,alpha); }
      else {
        added = alpha * radiance;
        if (!additive) { weight = vec3f(1.0-alpha); }
      }
      ${stacks ? `let behind = billboardBehind(row,resolved.triangle,d);
      if (behind) {
        // The camera draws the last one of them over the others. So it goes in front of what the ray met before.
        if (hit.t > stackEnd) {
          stackLight = result;
          stackThroughput = throughput;
          stackEnd = hit.t + ${LAYERS}.0*max(max(2e-5,params.normalBias*0.1),2e-6*hit.t) / max(abs(dot(d,ng)),0.05);
        }
        result = stackLight + stackThroughput*added + weight*(result-stackLight);
      } else {
        result += throughput * added;
      }` : "result += throughput * added;"}
      throughput *= weight;
      sheets++;
      ${reflection.event("transparentLayers")}
      if (all(abs(throughput) < vec3f(0.001))${stacks ? " && !behind" : ""}) { ${reflection.event("attenuatedStops")} break; }
      continue;
    }` : ""}
    ${outputCases ? `var radiance = baseWeight*m.emissive;
    if (${row.unlit} > 0.5) {
      result += throughput * coverage * finalColor(h.input,h.row,props,vec4f(radiance,coverage)).rgb;
      break;
    }` : `result += throughput * coverage * baseWeight * m.emissive;
    if (${row.unlit} > 0.5) { break; }`}
    let shaded = lit.rgb;
    ${outputCases ? `let adjusted = finalColor(h.input,h.row,props,vec4f(radiance+shaded,coverage));
    if (${hasFlags("row", hitFlags.blends)}) { coverage = saturate(adjusted.a); }
    result += throughput * coverage * adjusted.rgb;` : "result += throughput * coverage * shaded;"}
    if (transmission > 0.0 || coverage < 1.0) {
      if (crossings >= crossingBudget) { break; }
      crossings++;
      walked += hit.t;
      ${reflection.event("transmissionCrossings")}
      var ior = fx.ior;
      ${physicalFlags & spectral ? `if (fx.dispersion > 0.0 && transmission*coverage > 0.0 && specularRay) {
        splitSpectrum = true;
        ior = max(1.0,ior + band*(ior-1.0)*fx.dispersion*0.025);
      }` : ""}
      let eta = select(1.0/ior, ior, hit.front_face);
      let normal = select(ng,m.normal,dot(m.normal,-d)>1e-4 && dot(ng,m.normal)>0.0);
      let fresnel = fresnel_dielectric(saturate(dot(-d,normal)), eta);
      var next = refract(d, normal, 1.0/eta);
      if (dot(next,next) > 0.1 && dot(next,ng) > 0.0) { next = refract(d,ng,1.0/eta); }
      if (dot(next,next) < 0.1 && coverage > 0.0 && transmission > 0.0) {
        d = reflect(d,ng);
        origin = p + ng * params.normalBias;
      } else {
        // Carry uncovered background and transmission on one continuation
        // ray. Zero coverage must leave both color and direction unchanged.
        var transmitted = baseWeight * transmission * (1.0-fresnel) * select(vec3f(1.0),m.base,hit.front_face);
        if (fx.attenuation.w > 0.0) {
          let thickness = max(0.0,fx.thickness)/max(length(rayInverse*vec4f(next,0)),1e-6);
          let lengthInGlass = select(select(${layers ? "hit.t - passed" : "hit.t"},0.0,hit.front_face),
            select(0.0,thickness,hit.front_face), ${hasFlags("row", hitFlags.thick)});
          transmitted *= pow(clamp(fx.attenuation.rgb,vec3f(0.0001),vec3f(1)),vec3f(lengthInGlass/fx.attenuation.w));
        }
        throughput *= mix(vec3f(1),transmitted,coverage);
        if (all(abs(throughput)<vec3f(0.0001))) { ${reflection.event("attenuatedStops")} break; }
        d = unitOr(mix(d,next,coverage*transmission),d);
        origin = p - ng * params.normalBias;
      }
      begin = 0.0;${sharesRadiance ? " reach = params.secondaryDistance; stops = false;" : ""}
      continue;
    }
    step++;
    walked += hit.t;
    lights = ${lightsOf("row")};
    ${continued ? `if (onward) {
      let pair = sobol_pair(params.frame, hash_hp(diffuseSeed ^ step));
      if (standard) {
        let bounce = indirectSample(m,fx,saturate(f0),-d,pair);
        throughput *= bounce.weight;
        if (dot(ng,bounce.direction) <= 0.0 || all(abs(throughput) < vec3f(0.001))) { break; }
        ${reflected ? reflection.event("reflectedSegments") : ""}
        d = bounce.direction;
        ${sharesRadiance ? "pathSpread = max(pathSpread, m.roughness * m.roughness);" : ""}
        origin = p + ng * params.normalBias;
        continue;
      }
      // Keep the cosine estimate for layered and non-standard diffuse
      // hits. Their reflection paths still use the lobes below.
      if (scatters) {
        let weight = baseWeight * (1.0 - m.metallic) * (1.0 - fx.backdrop.a) *
          bodyOpen(fx,m.base*(1.0-m.metallic)) * roughShare(fx.diffuseRoughness,m.base,nov);
        throughput *= weight * saturate(m.base) * (1.0 - saturate(f0))${ownSkies ? " * around.scale" : ""};
        if (all(abs(throughput) < vec3f(0.001))) { break; }
        let phi = 2.0 * PI * pair.y;
        let xy = sqrt(pair.x) * vec2f(cos(phi), sin(phi));
        d = basis(m.normal) * vec3f(xy, sqrt(max(0.0, 1.0 - pair.x)));
        ${sharesRadiance ? "pathSpread = 1.0;" : ""}
        if (dot(ng, d) <= 0.0) { break; }
        origin = p + ng * params.normalBias;
        continue;
      }
    }` : ""}
    // One continuation ray shared by the two lobes.
    let gloss = glossShare(filmed(f0,fx.thin[2],fx,nov),mix(m.specular,1.0,m.metallic),glossEnergy(clamp(m.roughness,0.02,1.0),nov));
    let baseSpec = baseWeight * underCloth(fx,clothAlbedo(fx.sheenRoughness,nov)) * gloss * creased(glossOpen(fx,nov,m.roughness),f0);
    let coatSpec = vec3f(coatF * glossOpen(fx,saturate(dot(-d,fx.coatNormal)),coat.y));
    let baseRay = step < segments && m.roughness <= 0.22;
    let coatRay = step < segments && coat.x > 0.0 && coat.y <= 0.22;
    ${sharesRadiance ? `if (stores) {
      pathShaded = Shaded(max(result, vec3f(0)), response, true);
      break;
    }` : ""}
    if (${ownSkies ? "around.alone || " : ""}(!baseRay && !coatRay)) { break; }
    throughput *= select(vec3f(0),baseSpec,baseRay) + select(vec3f(0),coatSpec,coatRay);
    if (all(abs(throughput)<vec3f(0.0001))) { ${reflection.event("attenuatedStops")} break; }
    ${reflection.event("reflectedSegments")}
    d = reflect(d, select(m.normal,fx.coatNormal,coatRay && (!baseRay || coatSpec.x > max(baseSpec.r,max(baseSpec.g,baseSpec.b)))));
    origin = p + ng * params.normalBias;
  }
  return vec4f(result, firstHit);
}

// Whether a ray shows a sharp reflection, with the effects that belong in one. A rougher surface shares the light of
// these rays with its diffuse lobe, which is not to have any from there.
fn isSharp(mirror: bool, spread: f32) -> bool { return mirror && spread < ${sharpGloss * sharpGloss}; }

// One ordinary path for all non-dispersive hits, even in a scene that
// contains glass. Split only a specular path that actually crossed a prism.
fn incoming(start: vec3f, dir: vec3f, segments: u32, specularRay: bool, sharp: bool) -> vec4f {
  ${physicalFlags & spectral ? `splitSpectrum = false;
  var rgb = vec4f(0);
  for (var lane = 0u; lane < 3u; lane++) {
    let band = select(0.0,select(-1.0,1.0,lane==2u),lane!=0u);
    let color = spectralPath(start,dir,segments,specularRay,sharp,band);
    if (lane == 0u) {
      if (!splitSpectrum) { return color; }
      rgb = color;
    } else if (lane == 1u) {
      ${reflection.event("spectralRays")}
      rgb.r = color.r;
    }
    else {
      ${reflection.event("spectralRays")}
      rgb.b = color.b;
    }
  }
  return rgb;` : "return spectralPath(start,dir,segments,specularRay,sharp,0.0);"}
}
`;
}
