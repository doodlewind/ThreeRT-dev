// Hybrid-only material extension. Keep the shared path tracer MatOut ABI
// independent of the ray-query lighting and transmission approximations.
import * as THREE from "three/webgpu";
import type { Surface } from "../../scene/sections.ts";
import { hitIn, lightModel, materialAt as at, materialFlags, materialIn, MaterialVectors } from "./layout.ts";
import { modelLighting, modelSurface } from "./models.ts";
import type { HitTextures } from "../textures/surface.ts";

/** A color or a direction in a row, without an array for it. */
export function storeVec3(row: Float32Array, at: number, x: number, y: number, z: number) {
  row[at] = x;
  row[at + 1] = y;
  row[at + 2] = z;
}

export const physicalMaps = [
  "specularIntensityMap", "specularColorMap", "diffuseRoughnessMap", "sheenColorMap", "sheenRoughnessMap",
  "iridescenceMap", "iridescenceThicknessMap", "anisotropyMap", "clearcoatNormalMap", "bumpMap",
  "aoMap", "lightMap", "transmissionMap", "thicknessMap",
] as const;

// A scene without extended maps should never pay for the extra texture
// switches. Numeric values, transforms and map *contents* are not variants.
const finishMaps = 1, detailMaps = 2, volumeMaps = 4;
export const spectral = 8, thinFilm = 128;
type Maps = Pick<HitTextures, "add">;
/** The slot of a map, unless a node of the material takes its place. */
function mapSlot(textures: Maps, used: readonly string[] | undefined, t: THREE.Texture | null | undefined, node: string) {
  return t && !used?.includes(node) ? textures.add(t) : 0;
}

export function physicalProperties(m: Surface, p: Float32Array, textures: Maps, used?: readonly string[]) {
  const sheen = m.sheen ?? 0;
  const strength = m.anisotropy ?? 0;
  const rotation = m.anisotropyRotation ?? 0;
  const film = m.iridescence ?? 0;
  const glass = m.transmission || used?.includes("transmissionNode");
  const bump = !m.normalMap && !used?.includes("normalNode") ? m.bumpMap : null;
  storeVec3(p, at.specularColor, m.specularColor?.r ?? 1, m.specularColor?.g ?? 1, m.specularColor?.b ?? 1);
  p[at.diffuseRoughness] = m.diffuseRoughness ?? 0;
  p[at.specularIntensityMap] = mapSlot(textures, used, m.specularIntensityMap, "specularIntensityNode");
  p[at.specularColorMap] = mapSlot(textures, used, m.specularColorMap, "specularColorNode");
  p[at.diffuseRoughnessMap] = mapSlot(textures, used, m.diffuseRoughnessMap, "diffuseRoughnessNode");
  p[at.retroreflectivity] = m.retroreflectivity ?? 0;
  storeVec3(p, at.sheenColor, (m.sheenColor?.r ?? 0) * sheen, (m.sheenColor?.g ?? 0) * sheen, (m.sheenColor?.b ?? 0) * sheen);
  p[at.sheenRoughness] = m.sheenRoughness ?? 1;
  p[at.anisotropy] = Math.cos(rotation) * strength;
  p[at.anisotropy + 1] = Math.sin(rotation) * strength;
  p[at.sheenColorMap] = sheen ? mapSlot(textures, used, m.sheenColorMap, "sheenNode") : 0;
  p[at.sheenRoughnessMap] = sheen || used?.includes("sheenNode") ? mapSlot(textures, used, m.sheenRoughnessMap, "sheenRoughnessNode") : 0;
  p[at.iridescence] = film;
  p[at.iridescenceIOR] = m.iridescenceIOR ?? 1.3;
  p[at.iridescenceThicknessMinimum] = m.iridescenceThicknessMinimum ?? 100;
  p[at.iridescenceThicknessMaximum] = m.iridescenceThicknessMaximum ?? 400;
  p[at.iridescenceMap] = film ? mapSlot(textures, used, m.iridescenceMap, "iridescenceNode") : 0;
  p[at.iridescenceThicknessMap] = film || used?.includes("iridescenceNode")
    ? mapSlot(textures, used, m.iridescenceThicknessMap, "iridescenceThicknessNode") : 0;
  p[at.anisotropyMap] = strength ? mapSlot(textures, used, m.anisotropyMap, "anisotropyNode") : 0;
  p[at.objectSpaceNormalMap] = Number(m.normalMapType === THREE.ObjectSpaceNormalMap);
  p[at.clearcoatNormalScale] = m.clearcoatNormalScale?.x ?? 1;
  p[at.clearcoatNormalScale + 1] = m.clearcoatNormalScale?.y ?? 1;
  p[at.clearcoatNormalMap] = m.clearcoat || used?.includes("clearcoatNode") ? mapSlot(textures, used, m.clearcoatNormalMap, "clearcoatNormalNode") : 0;
  p[at.bumpMap] = mapSlot(textures, used, bump, "normalNode");
  p[at.aoMap] = mapSlot(textures, used, m.aoMap, "aoNode");
  p[at.aoMapIntensity] = m.aoMapIntensity ?? 1;
  p[at.lightMap] = textures.add(m.lightMap);
  p[at.lightMapIntensity] = m.lightMapIntensity ?? 1;
  p[at.transmissionMap] = glass ? mapSlot(textures, used, m.transmissionMap, "transmissionNode") : 0;
  p[at.thicknessMap] = glass ? mapSlot(textures, used, m.thicknessMap, "thicknessNode") : 0;
  p[at.thickness] = m.thickness ?? 0;
  p[at.dispersion] = m.dispersion ?? 0;
  p[at.bumpScale] = m.bumpScale ?? 1;
  p[at.flags] = (m.fog === false ? materialFlags.noFog : 0) |
    (m.side === THREE.DoubleSide ? 0 : m.side === THREE.BackSide ? materialFlags.hidesFront : materialFlags.hidesBack);
  return (p[at.specularIntensityMap] || p[at.specularColorMap] || p[at.diffuseRoughnessMap] || p[at.sheenColorMap] || p[at.sheenRoughnessMap] ||
      p[at.iridescenceMap] || p[at.iridescenceThicknessMap] || p[at.anisotropyMap] ? finishMaps : 0) |
    (p[at.clearcoatNormalMap] || p[at.bumpMap] || p[at.aoMap] || p[at.lightMap] ? detailMaps : 0) |
    (p[at.transmissionMap] || p[at.thicknessMap] ? volumeMaps : 0) |
    (glass && (p[at.dispersion] || used?.includes("dispersionNode")) ? spectral : 0) |
    (film || used?.includes("iridescenceNode") ? thinFilm : 0);
}

/** Whether what physicalProperties found needs the texture coordinates of the surface. */
export function physicalCoordinates(m: Surface, flags: number, used?: readonly string[]) {
  return !!((flags & ~(spectral | thinFilm)) || m.anisotropy || used?.includes("anisotropyNode"));
}

export const physicalTypes = /* wgsl */ `
struct PhysicalHit {
  model: vec4f, scatter: vec4f, scatterParams: vec4f,
  specular: vec3f, diffuseRoughness: f32, retro: f32,
  sheen: vec3f, sheenRoughness: f32,
  grain: vec2f, film: vec3f, thin: mat3x3f,
  coatNormal: vec3f, ao: f32, irradiance: vec3f, backdrop: vec4f,
  keep: bool, cut: f32, drop: bool, shadowKeep: bool, shadowDrop: bool, shadowInk: vec4f,
  ior: f32, transmission: f32, thickness: f32, attenuation: vec4f, dispersion: f32,
}
fn unitOr(v: vec3f, fallback: vec3f) -> vec3f {
  let n2 = dot(v,v);
  return select(fallback, v * inverseSqrt(max(1e-12,n2)), n2 > 1e-12);
}
`;

const row = hitIn("row"), m = materialIn("m"), fxModel = lightModel.fields("fx.model");
export const physicalSurface = (flags: number, fades = false) => /* wgsl */ `
  var fx = PhysicalHit(${lightModel.of("m")}, vec4f(0,0,0,0.1), vec4f(0,0.1,2,10),
    ${m.specularColor}, ${m.diffuseRoughness}, ${m.retroreflectivity},
    ${m.sheenColor}, ${m.sheenRoughness}, ${m.anisotropy}, ${MaterialVectors.part("iridescence", "iridescenceIOR", "iridescenceThicknessMaximum").of("m")}, mat3x3f(vec3f(0),vec3f(0),vec3f(0)), i.n, 1.0, vec3f(0), vec4f(0), true, ${m.alphaTest}, false, true, false, vec4f(0),
    ${fades ? "refraction(row)" : `max(1.0,${row.ior})`}, select(0.0, ${row.transmission}, ${row.transmission} <= 1.0),
    ${m.thickness}, ${MaterialVectors.part("attenuationColor", "attenuationDistance").of("m")}, ${m.dispersion});
  ${flags & modelLighting ? modelSurface : ""}
  ${flags & finishMaps ? `
  if (${m.specularIntensityMap} > 0.0) { base.specular *= mapAt(${m.specularIntensityMap},coords,true).a; }
  if (${m.specularColorMap} > 0.0) { fx.specular *= mapAt(${m.specularColorMap},coords,true).rgb; }
  if (${m.diffuseRoughnessMap} > 0.0) { fx.diffuseRoughness *= mapAt(${m.diffuseRoughnessMap},coords,true).r; }
  if (${m.sheenColorMap} > 0.0) { fx.sheen *= mapAt(${m.sheenColorMap},coords,true).rgb; }
  if (${m.sheenRoughnessMap} > 0.0) { fx.sheenRoughness *= mapAt(${m.sheenRoughnessMap},coords,true).a; }
  if (${m.iridescenceMap} > 0.0) { fx.film.x *= mapAt(${m.iridescenceMap},coords,true).r; }
  if (${m.iridescenceThicknessMap} > 0.0) { fx.film.z = mix(${m.iridescenceThicknessMinimum}, ${m.iridescenceThicknessMaximum}, mapAt(${m.iridescenceThicknessMap},coords,true).g); }
  if (${m.anisotropyMap} > 0.0) {
    let a = mapAt(${m.anisotropyMap},coords,true).rgb;
    let dir = a.xy*2.0 - 1.0;
    fx.grain = mat2x2f(fx.grain,vec2f(-fx.grain.y,fx.grain.x)) * dir * (a.b/max(length(dir),1e-6));
  }` : ""}
  ${flags & detailMaps ? `
  if (${m.clearcoatNormalMap} > 0.0) {
    let tn = mapAt(${m.clearcoatNormalMap},coords,true).rgb * 2.0 - 1.0;
    fx.coatNormal = mappedNormal(i, row, tn * vec3f(${m.clearcoatNormalScale},1.0));
  }
  if (${m.bumpMap} > 0.0) {
    // Three.js takes how much higher the next pixel is, not the slope of the map.
    let rise = mapRise(${m.bumpMap},coords) * ${m.bumpScale};
    let x = unitOr(rtPixelDelta(i,0u),vec3f(0));
    let y = unitOr(rtPixelDelta(i,1u),vec3f(0));
    let area = dot(x,cross(y,i.n));
    base.normal = unitOr(abs(area)*i.n - (cross(y,i.n)*rise.x + cross(i.n,x)*rise.y) * sign(area) * select(1.0,-1.0,fromBehind(i)), i.n);
  }
  if (${m.aoMap} > 0.0) { fx.ao = mix(1.0, mapAt(${m.aoMap},coords,true).r, ${m.aoMapIntensity}); }
  if (${m.lightMap} > 0.0) { fx.irradiance = mapAt(${m.lightMap},coords,true).rgb * ${m.lightMapIntensity}; }` : ""}
  ${flags & volumeMaps ? `
  if (${m.transmissionMap} > 0.0) { fx.transmission *= mapAt(${m.transmissionMap},coords,true).r; }
  if (${m.thicknessMap} > 0.0) { fx.thickness *= mapAt(${m.thicknessMap},coords,true).g; }` : ""}
`;

// What a thin film on a surface reflects at an angle.
const filmLighting = /* wgsl */ `
// The color of two waves that meet after ways of a different length (in nm), as the eye sees it.
fn filmWaves(path: f32, shift: vec3f) -> vec3f {
  let phase = path * 2.0*PI*1.0e-9;
  let spread = phase*phase;
  let wide = vec3f(5.4856e-13,4.4201e-13,5.2481e-13) * sqrt(2.0*PI*vec3f(4.3278e9,9.3046e9,6.6121e9)) *
    cos(vec3f(1.6810e6,1.7953e6,2.2084e6)*phase + shift) * exp(-spread*vec3f(4.3278e9,9.3046e9,6.6121e9));
  let red = 9.7470e-14 * sqrt(2.0*PI*4.5282e9) * cos(2.2399e6*phase + shift.x) * exp(-4.5282e9*spread);
  return mat3x3f(3.2404542,-0.9692660,0.0556434, -1.5371385,1.8760108,-0.2040259, -0.4985314,0.0415560,1.0572252) *
    ((wide + vec3f(red,0,0)) / 1.0685e-7);
}
fn filmColor(f0: vec3f, cosine: f32, film: vec3f) -> vec3f {
  let ior = mix(1.0,film.y,smoothstep(0.0,0.03,film.z));
  let below = 1.0 - (1.0-cosine*cosine)/(ior*ior);
  if (below < 0.0) { return vec3f(1); }
  let inner = sqrt(below);
  let outer = (ior-1.0)/(ior+1.0);
  let top = f_schlick(vec3f(outer*outer),vec3f(1),cosine).x;
  let through = 1.0 - top;
  let root = sqrt(clamp(f0,vec3f(0),vec3f(0.9999)));
  let base = (1.0+root)/(1.0-root);
  let step = (base-ior)/(base+ior);
  let bottom = f_schlick(step*step,vec3f(1),inner);
  let turn = PI*select(1.0,0.0,ior < 1.0) + select(vec3f(0),vec3f(PI),base < vec3f(ior));
  let path = 2.0*ior*film.z*inner;
  let both = clamp(top*bottom,vec3f(1e-5),vec3f(0.9999));
  let rest = through*through*bottom/(1.0-both);
  let first = (rest-through)*sqrt(both);
  return max(top + rest + 2.0*(first*filmWaves(path,turn) + first*sqrt(both)*filmWaves(2.0*path,2.0*turn)),vec3f(0));
}
// On the part of the surface that is a dielectric, on the one that is a metal, and on both.
fn thinFilm(m: MatOut, fx: PhysicalHit, nov: f32) -> mat3x3f {
  var clear = vec3f(0);
  var metal = vec3f(0);
  let share = saturate(m.metallic);
  for (var part = 0u; part < 2u && fx.film.x > 0.0; part++) {
    if (select(1.0-share,share,part == 1u) <= 0.0) { continue; }
    let color = filmColor(select(dielectricBase(m,fx),m.base,part == 1u),nov,fx.film);
    if (part == 0u) { clear = color; } else { metal = color; }
  }
  return mat3x3f(clear,metal,mix(clear,metal,share));
}
`;

export const physicalLighting = (flags: number) => /* wgsl */ `
${flags & thinFilm ? filmLighting : ""}
// The color at normal incidence, or the one that a thin film would need for what it reflects here.
fn filmed(f0: vec3f, thin: vec3f, fx: PhysicalHit, nov: f32) -> vec3f {
  ${flags & thinFilm ? `let x = 1.0 - nov;
  let edge = min(x*x*x*x*x,0.9999);
  return mix(f0,(thin-edge)/(1.0-edge),saturate(fx.film.x));` : "return f0;"}
}
fn facetColor(f0: vec3f, f90: f32, cosine: f32, fx: PhysicalHit) -> vec3f {
  let color = f_schlick(f0,vec3f(f90),cosine);
  return ${flags & thinFilm ? "mix(color,fx.thin[2],saturate(fx.film.x))" : "color"};
}

// Masking and shadowing of the facets, correlated by height, divided by 4 (n.v)(n.l).
fn smithVisibility(a2: f32, nov: f32, nol: f32) -> f32 {
  return 0.5 / max(nol*sqrt(mix(nov*nov,1.0,a2)) + nov*sqrt(mix(nol*nol,1.0,a2)),1e-6);
}

fn specularBRDF(f0: vec3f, f90: f32, fx: PhysicalHit, n: vec3f, tangent: vec3f,
    v: vec3f, l: vec3f, h: vec3f, a: f32, nov: f32, nol: f32) -> vec3f {
  let F = facetColor(f0,f90,saturate(dot(v,h)),fx);
  let noh = saturate(dot(n,h));
  let strength2 = saturate(dot(fx.grain,fx.grain));
  if (strength2 < 1e-6) {
    return F * d_ggx(a*a,noh) * smithVisibility(a*a,nov,nol);
  }
  // Elliptical GGX in the rotated tangent frame, with height-correlated Smith visibility.
  let t = unitOr(tangent - n*dot(n,tangent),basis(n)[0]);
  let b = cross(n,t);
  let widths = vec2f(mix(a,1.0,strength2),a);
  let wh = vec3f(vec2f(dot(h,t),dot(h,b))/widths,noh);
  let k = dot(wh,wh);
  let D = 1.0 / max(PI*widths.x*widths.y*k*k,1e-8);
  let vv = length(vec3f(widths*vec2f(dot(v,t),dot(v,b)),nov));
  let vl = length(vec3f(widths*vec2f(dot(l,t),dot(l,b)),nol));
  return F * (0.5*D / max(nol*vv + nov*vl,1e-6));
}

// Charlie distribution and Neubelt visibility for fabric. The directional
// reflectance approximation also removes energy from the underlying layer.
fn cloth(fx: PhysicalHit, noh: f32, nov: f32, nol: f32) -> vec3f {
  let inv = 1.0 / max(fx.sheenRoughness*fx.sheenRoughness,0.005);
  let D = (2.0+inv) * pow(max(1.0-noh*noh,0.0078125),0.5*inv) / (2.0*PI);
  return fx.sheen * D / max(4.0*(nov+nol-nov*nol),1.0);
}
fn clothAlbedo(roughness: f32, nov: f32) -> f32 {
  let r = saturate(roughness);
  let k = 1.0/(r+0.1);
  return saturate(exp((-1.9362+1.0678*r+0.4573*r*r-0.8469*k)*saturate(nov) - 0.6014+0.5538*r-0.4670*r*r-0.1255*k));
}

// What the layers below the fibers of a fabric keep of the light.
fn underCloth(fx: PhysicalHit, albedo: f32) -> f32 {
  return 1.0 - saturate(max(fx.sheen.r,max(fx.sheen.g,fx.sheen.b))*albedo);
}

// A diffuse layer of rough facets with all bounces between them, relative to a smooth one.
struct RoughLayer { single: f32, mean: f32, later: vec3f }
fn roughLayer(r: f32, color: vec3f) -> RoughLayer {
  let single = 1.0/(1.0+r*(0.5-2.0/(3.0*PI)));
  let mean = single*(1.0+r*(2.0/3.0-28.0/(15.0*PI)));
  let c = saturate(color);
  return RoughLayer(single,mean,c*mean/max(1.0-c*(1.0-mean),vec3f(1e-7)));
}
fn roughAlbedo(r: f32, single: f32, c: f32) -> f32 {
  let x = 1.0 - saturate(c);
  return single*(1.0+r*x*(0.0571085289+x*(0.491881867+x*(-0.332181442+x*0.0714429953))));
}
// For light from one direction.
fn roughDiffuse(r: f32, color: vec3f, nov: f32, nol: f32, vol: f32) -> vec3f {
  if (r <= 0.0) { return vec3f(1); }
  let layer = roughLayer(r,color);
  let s = vol - nov*nol;
  let along = select(s,s/max(max(nov,nol),1e-7),s > 0.0);
  let later = layer.later*(1.0-roughAlbedo(r,layer.single,nov))*(1.0-roughAlbedo(r,layer.single,nol))/max(1.0-layer.mean,1e-7);
  return layer.single*(1.0+r*along) + later;
}
// For even light.
fn roughShare(r: f32, color: vec3f, nov: f32) -> vec3f {
  if (r <= 0.0) { return vec3f(1); }
  let layer = roughLayer(r,color);
  let direct = roughAlbedo(r,layer.single,nov);
  return direct + layer.later*(1.0-direct);
}

// Baked occlusion for the light of a layer. Bright surfaces send light into their own creases.
fn creased(open: f32, color: vec3f) -> vec3f {
  let c = saturate(color);
  return max(vec3f(open),((open*(2.0404*c-0.3324) + 0.6417-4.7951*c)*open + 2.7552*c+0.6903)*open);
}
fn bodyOpen(fx: PhysicalHit, color: vec3f) -> vec3f {
  if (fx.ao >= 1.0) { return vec3f(1); }
  ${flags & modelLighting ? `if (${fxModel.model} > 0.0 && u32(${fxModel.model}) != SSS) { return vec3f(saturate(fx.ao)); }` : ""}
  return creased(saturate(fx.ao),color);
}
fn glossOpen(fx: PhysicalHit, nov: f32, rough: f32) -> f32 {
  if (fx.ao >= 1.0) { return 1.0; }
  let open = saturate(fx.ao);
  return saturate(open - 1.0 + pow(nov+open,exp2(-1.0-16.0*rough)));
}

fn dielectricBase(m: MatOut, fx: PhysicalHit) -> vec3f {
  let r = (fx.ior-1.0)/(fx.ior+1.0);
  return saturate(r*r*fx.specular)*m.specular;
}

fn specularBase(m: MatOut, fx: PhysicalHit) -> vec3f {
  return mix(dielectricBase(m,fx),m.base,saturate(m.metallic));
}

// Light can bounce between the facets of a rough surface several times before it leaves. For f0 = 1 this is what the
// later bounces add, as a share of the first. A fit to the energy of the GGX lobe: 1 + this is within 1.6% on average
// and 3.6% at most.
fn laterBounces(rough: f32, nov: f32) -> f32 {
  let r = saturate(rough);
  let v = saturate(nov);
  let fit = mat3x3f(0.6984,-1.2787,0.5815, -2.184,5.8716,-1.0402, 1.5421,-6.1015,3.9112);
  return max(0.0, dot(r*vec3f(1.0,r,r*r), fit*vec3f(1.0,v,v*v)));
}

// The share of evenly spread light that a GGX lobe reflects, with all bounces between its facets: first the parts of it
// that do not depend on the material.
fn glossEnergy(rough: f32, nv: f32) -> vec2f {
  // A fit to the same integral. With both the gloss of a dielectric is within 2% on average and 7% at most.
  let fit = mat3x4f(0.146,-2.1705,-7.86,5.4865, -7.5968,29.7212,-58.8061,31.6732, -5.9606,-38.9063,116.1778,-72.2507);
  let powers = rough*vec3f(1.0,rough,rough*rough);
  return vec2f(saturate(exp2(dot(vec4f(1.0,powers),fit*vec3f(1.0,nv,nv*nv)))),laterBounces(rough,nv));
}
fn glossShare(f0: vec3f, f90: f32, energy: vec2f) -> vec3f {
  // A bounce meets a facet at any angle: 1/21 is the mean of (1 - cosine)^5.
  return saturate(mix(f0,vec3f(f90),energy.x) / (1.0 + energy.y*(1.0-mix(f0,vec3f(1),1.0/21.0))));
}
`;

// Only compiled for multi-segment GI. A path reaching a standard material
// has one continuation ray for both lobes, independent of its first lobe.
export const indirectLighting = (models: boolean) => /* wgsl */ `
struct IndirectSample { direction: vec3f, weight: vec3f }

// What a surface sends back of light that arrives evenly over the lobe of each layer: diffuse, base and coat.
fn evenLight(m: MatOut, fx: PhysicalHit, coatF: f32, nov: f32, transmit: f32, diffuse: vec3f, base: vec3f, coat: vec3f) -> vec3f {
  ${models ? `let model = u32(${fxModel.model});
  if (model == MATCAP || model == NORMAL_VIEW || model == SHADOW_MASK || model == DIRECT_MODEL) { return vec3f(0); }
  let physical = model == 0u || model == SSS;` : "let physical = true;"}
  let body = diffuse * m.base * (1.0-m.metallic) * (1.0-transmit) * (1.0-fx.backdrop.a);
  if (!physical) { return body * bodyOpen(fx,m.base); }
  let energy = glossEnergy(clamp(m.roughness,0.02,1.0),clamp(nov,1e-4,1.0));
  let clear = glossShare(filmed(dielectricBase(m,fx),fx.thin[0],fx,nov),m.specular,energy);
  let gloss = mix(clear,glossShare(filmed(saturate(m.base),fx.thin[1],fx,nov),1.0,energy),saturate(m.metallic)) *
    creased(glossOpen(fx,nov,m.roughness),specularBase(m,fx));
  let sheenV = clothAlbedo(fx.sheenRoughness,nov);
  let matte = body * roughShare(fx.diffuseRoughness,m.base,nov) * bodyOpen(fx,m.base*(1.0-m.metallic));
  let under = (matte*(1.0-clear) + base*gloss) * underCloth(fx,sheenV) + diffuse*fx.sheen*(sheenV*saturate(fx.ao));
  return (1.0-coatF)*under + coat*coatF;
}
// The same from all sides. open = 1 for each layer that no ray follows.
fn evenResponse(m: MatOut, fx: PhysicalHit, coatF: f32, nov: f32, transmit: f32, open: vec3f) -> vec3f {
  return evenLight(m,fx,coatF,nov,transmit,vec3f(open.x),vec3f(open.y),vec3f(open.z));
}

fn indirectSample(m: MatOut, fx: PhysicalHit, f0: vec3f, view: vec3f, pair: vec2f) -> IndirectSample {
  let n = m.normal;
  let nv = clamp(dot(n,view),1e-4,1.0);
  let rough = clamp(m.roughness,0.02,1.0);
  let alpha = rough*rough;
  let a2 = alpha*alpha;

  let f90 = mix(m.specular,1.0,m.metallic);
  let energy = glossEnergy(rough,nv);
  let albedo = glossShare(filmed(f0,fx.thin[2],fx,nv),f90,energy);
  let sheenV = clothAlbedo(fx.sheenRoughness,nv);
  let under = underCloth(fx,sheenV);
  let sheen = fx.sheen*(sheenV*saturate(fx.ao));
  let diffuse = saturate(m.base)*(1.0-m.metallic)*(1.0-glossShare(filmed(dielectricBase(m,fx),fx.thin[0],fx,nv),m.specular,energy)) *
    bodyOpen(fx,m.base*(1.0-m.metallic)) * under;
  let ws = dot(albedo,vec3f(0.3,0.6,0.1)) * under;
  let wd = dot(diffuse+sheen,vec3f(0.3,0.6,0.1));
  let p = select(clamp(ws/max(ws+wd,1e-6),0.05,1.0),1.0,wd <= 0.0);

  // Select and remap one component of the Sobol pair. Both lobes are
  // evaluated in the chosen direction, divided by the mixture density.
  let frame = basis(n);
  var d: vec3f;
  if (pair.x < p) {
    d = reflect(-view,sample_vndf(view,frame,alpha,pair.x/p,pair.y));
  } else {
    let phi = 2.0*PI*pair.y;
    let u = (pair.x-p)/max(1.0-p,1e-7);
    d = frame * vec3f(sqrt(u)*vec2f(cos(phi),sin(phi)),sqrt(max(0.0,1.0-u)));
  }
  let nl = dot(n,d);
  if (nl <= 0.0) { return IndirectSample(d,vec3f(0)); }
  let h = unitOr(view+d,n);
  let distribution = d_ggx(a2,saturate(dot(n,h)));
  // VNDF reflection PDF is D*G1/(4*N.V).
  let pdf = mix(nl/PI,distribution/(2.0*(nv+sqrt(mix(nv*nv,1.0,a2)))),p);
  let fresnel = facetColor(f0,f90,saturate(dot(view,h)),fx);
  let specular = distribution*smithVisibility(a2,nv,nl)*fresnel*(1.0+f0*energy.y) *
    creased(glossOpen(fx,nv,m.roughness),f0) * under;
  let matte = diffuse*roughDiffuse(fx.diffuseRoughness,m.base,nv,nl,dot(view,d)) + sheen;
  return IndirectSample(d,(matte/PI+specular)*(nl/max(pdf,1e-7)));
}
`;
