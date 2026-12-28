// Hybrid-only material extension. Keep the shared path tracer MatOut ABI
// independent of the ray-query lighting and transmission approximations.
import * as THREE from "three/webgpu";
import type { Surface } from "../scene/sections.ts";
import { modelLighting, modelSurface } from "./models.ts";
import type { HitTextures } from "../scene/surface.ts";

export const propertyFloats = 104; // last vec4 addresses optional parameter blocks

// Write each WGSL vector into the upload row without allocating a JS array.
export function storeVec4(row: Float32Array, offset: number, x: number, y: number, z: number, w: number) {
  row[offset] = x;
  row[offset + 1] = y;
  row[offset + 2] = z;
  row[offset + 3] = w;
}

export const physicalMaps = [
  "specularIntensityMap", "specularColorMap", "diffuseRoughnessMap", "sheenColorMap", "sheenRoughnessMap",
  "iridescenceMap", "iridescenceThicknessMap", "anisotropyMap", "clearcoatNormalMap", "bumpMap",
  "aoMap", "lightMap", "transmissionMap", "thicknessMap",
] as const;

// A scene without extended maps should never pay for the extra texture
// switches. Numeric values, transforms and map *contents* are not variants.
const finishMaps = 1, detailMaps = 2, volumeMaps = 4;
export const spectral = 8;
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
  storeVec4(p, 56, m.specularColor?.r ?? 1, m.specularColor?.g ?? 1, m.specularColor?.b ?? 1, m.diffuseRoughness ?? 0);
  storeVec4(p, 60,
    mapSlot(textures, used, m.specularIntensityMap, "specularIntensityNode"),
    mapSlot(textures, used, m.specularColorMap, "specularColorNode"),
    mapSlot(textures, used, m.diffuseRoughnessMap, "diffuseRoughnessNode"),
    m.retroreflectivity ?? 0
  );
  storeVec4(p, 64,
    (m.sheenColor?.r ?? 0) * sheen,
    (m.sheenColor?.g ?? 0) * sheen,
    (m.sheenColor?.b ?? 0) * sheen,
    m.sheenRoughness ?? 1
  );
  storeVec4(p, 68,
    Math.cos(rotation) * strength,
    Math.sin(rotation) * strength,
    sheen ? mapSlot(textures, used, m.sheenColorMap, "sheenNode") : 0,
    sheen || used?.includes("sheenNode") ? mapSlot(textures, used, m.sheenRoughnessMap, "sheenRoughnessNode") : 0
  );
  storeVec4(p, 72,
    film,
    m.iridescenceIOR ?? 1.3,
    m.iridescenceThicknessMinimum ?? 100,
    m.iridescenceThicknessMaximum ?? 400
  );
  storeVec4(p, 76,
    film ? mapSlot(textures, used, m.iridescenceMap, "iridescenceNode") : 0,
    film || used?.includes("iridescenceNode") ? mapSlot(textures, used, m.iridescenceThicknessMap, "iridescenceThicknessNode") : 0,
    strength ? mapSlot(textures, used, m.anisotropyMap, "anisotropyNode") : 0,
    Number(m.normalMapType === THREE.ObjectSpaceNormalMap)
  );
  storeVec4(p, 80,
    m.clearcoatNormalScale?.x ?? 1,
    m.clearcoatNormalScale?.y ?? 1,
    m.clearcoat || used?.includes("clearcoatNode") ? mapSlot(textures, used, m.clearcoatNormalMap, "clearcoatNormalNode") : 0,
    mapSlot(textures, used, bump, "normalNode")
  );
  storeVec4(p, 84, mapSlot(textures, used, m.aoMap, "aoNode"), m.aoMapIntensity ?? 1, textures.add(m.lightMap), m.lightMapIntensity ?? 1);
  storeVec4(p, 88,
    glass ? mapSlot(textures, used, m.transmissionMap, "transmissionNode") : 0,
    glass ? mapSlot(textures, used, m.thicknessMap, "thicknessNode") : 0,
    m.thickness ?? 0,
    m.dispersion ?? 0
  );
  storeVec4(p, 92, 0, 0, m.bumpScale ?? 1,
    // Then twice the side that nobody sees: one for the back, two for the front.
    Number(m.fog === false) + (m.side === THREE.DoubleSide ? 0 : m.side === THREE.BackSide ? 4 : 2));
  return (p[60] || p[61] || p[62] || p[70] || p[71] || p[76] || p[77] || p[78] ? finishMaps : 0) |
    (p[82] || p[83] || p[84] || p[86] ? detailMaps : 0) | (p[88] || p[89] ? volumeMaps : 0) |
    (glass && (p[91] || used?.includes("dispersionNode")) ? spectral : 0);
}

/** Whether what physicalProperties found needs the texture coordinates of the surface. */
export function physicalCoordinates(m: Surface, flags: number, used?: readonly string[]) {
  return !!((flags & ~spectral) || m.anisotropy || used?.includes("anisotropyNode"));
}

export const physicalFields = /* wgsl */ `
  spec: vec4f, specMaps: vec4f, sheen: vec4f, grain: vec4f, film: vec4f, filmMaps: vec4f,
  relief: vec4f, baked: vec4f, glass: vec4f, bump: vec4f, model: vec4f
`;

export const physicalTypes = /* wgsl */ `
struct PhysicalHit {
  model: vec4f, scatter: vec4f, scatterParams: vec4f,
  specular: vec3f, diffuseRoughness: f32, retro: f32,
  sheen: vec3f, sheenRoughness: f32,
  grain: vec2f, film: vec3f,
  coatNormal: vec3f, ao: f32, irradiance: vec3f, backdrop: vec4f,
  keep: bool, cut: f32, drop: bool, shadowKeep: bool, shadowDrop: bool, shadowInk: vec4f,
  ior: f32, transmission: f32, thickness: f32, attenuation: vec4f, dispersion: f32,
}
fn unitOr(v: vec3f, fallback: vec3f) -> vec3f {
  let n2 = dot(v,v);
  return select(fallback, v * inverseSqrt(max(1e-12,n2)), n2 > 1e-12);
}
`;

export const physicalSurface = (flags: number, fades = false) => /* wgsl */ `
  var fx = PhysicalHit(m.model, vec4f(0,0,0,0.1), vec4f(0,0.1,2,10),
    m.spec.rgb, m.spec.w, m.specMaps.w,
    m.sheen.rgb, m.sheen.a, m.grain.xy, m.film.xyw, i.n, 1.0, vec3f(0), vec4f(0), true, m.coverage.y, false, true, false, vec4f(0),
    ${fades ? "refraction(row)" : "max(1.0,row.optics.w)"}, select(0.0, row.optics.z, row.optics.z <= 1.0),
    m.glass.z, m.attenuation, m.glass.w);
  ${flags & modelLighting ? modelSurface : ""}
  ${flags & finishMaps ? `
  if (m.specMaps.x > 0.0) { base.specular *= mapAt(m.specMaps.x,coords,true).a; }
  if (m.specMaps.y > 0.0) { fx.specular *= mapAt(m.specMaps.y,coords,true).rgb; }
  if (m.specMaps.z > 0.0) { fx.diffuseRoughness *= mapAt(m.specMaps.z,coords,true).r; }
  if (m.grain.z > 0.0) { fx.sheen *= mapAt(m.grain.z,coords,true).rgb; }
  if (m.grain.w > 0.0) { fx.sheenRoughness *= mapAt(m.grain.w,coords,true).a; }
  if (m.filmMaps.x > 0.0) { fx.film.x *= mapAt(m.filmMaps.x,coords,true).r; }
  if (m.filmMaps.y > 0.0) { fx.film.z = mix(m.film.z, m.film.w, mapAt(m.filmMaps.y,coords,true).g); }
  if (m.filmMaps.z > 0.0) {
    let a = mapAt(m.filmMaps.z,coords,true).rgb;
    let dir = a.xy*2.0 - 1.0;
    fx.grain = mat2x2f(fx.grain,vec2f(-fx.grain.y,fx.grain.x)) * dir * (a.b/max(length(dir),1e-6));
  }` : ""}
  ${flags & detailMaps ? `
  if (m.relief.z > 0.0) {
    let tn = mapAt(m.relief.z,coords,true).rgb * 2.0 - 1.0;
    fx.coatNormal = mappedNormal(i, row, tn * vec3f(m.relief.xy,1.0));
  }
  if (m.relief.w > 0.0) {
    // Three.js takes how much higher the next pixel is, not the slope of the map.
    let rise = mapRise(m.relief.w,coords) * m.bump.z;
    let x = unitOr(rtPixelDelta(i,0u),vec3f(0));
    let y = unitOr(rtPixelDelta(i,1u),vec3f(0));
    let area = dot(x,cross(y,i.n));
    base.normal = unitOr(abs(area)*i.n - (cross(y,i.n)*rise.x + cross(i.n,x)*rise.y) * sign(area) * select(1.0,-1.0,fromBehind(i)), i.n);
  }
  if (m.baked.x > 0.0) { fx.ao = mix(1.0, mapAt(m.baked.x,coords,true).r, m.baked.y); }
  if (m.baked.z > 0.0) { fx.irradiance = mapAt(m.baked.z,coords,true).rgb * m.baked.w; }` : ""}
  ${flags & volumeMaps ? `
  if (m.glass.x > 0.0) { fx.transmission *= mapAt(m.glass.x,coords,true).r; }
  if (m.glass.y > 0.0) { fx.thickness *= mapAt(m.glass.y,coords,true).g; }` : ""}
`;

// Approximate a thin dielectric film with three representative wavelengths.
// Interfere the signed interface amplitudes before converting back to
// reflectance. Very thick films lose coherence over a finite RGB band.
export const physicalLighting = /* wgsl */ `
fn reflectedColor(f0: vec3f, f90: f32, cosine: f32, film: vec3f) -> vec3f {
  let regular = f_schlick(f0, vec3f(f90), cosine);
  if (film.x <= 0.0 || film.z <= 0.0) { return regular; }
  let n = max(film.y,1.0);
  let ct = sqrt(saturate(1.0 - (1.0-cosine*cosine)/(n*n)));
  let root = sqrt(clamp(f0,vec3f(0.0),vec3f(0.9999)));
  let substrate = (1.0+root)/(1.0-root);
  let r1 = -sqrt(fresnel_dielectric(cosine,n));
  let ratio = (n-substrate)/(n+substrate);
  let r2 = sign(ratio)*sqrt(f_schlick(ratio*ratio, vec3f(1), ct));
  let path = 2.0*n*ct*film.z;
  let phase = (2.0*PI*path)/vec3f(615,535,460);
  let crossTerm = 2.0*r1*r2*cos(phase)*exp(-0.0015*phase*phase);
  let both = r1*r1*r2*r2;
  let response = (r1*r1 + r2*r2 + crossTerm) / max(1.0 + both + crossTerm,vec3f(1e-6));
  return mix(regular,saturate(response),saturate(film.x)*smoothstep(0.0,5.0,film.z));
}

// Masking and shadowing of the facets, correlated by height, divided by 4 (n.v)(n.l).
fn smithVisibility(a2: f32, nov: f32, nol: f32) -> f32 {
  return 0.5 / max(nol*sqrt(mix(nov*nov,1.0,a2)) + nov*sqrt(mix(nol*nol,1.0,a2)),1e-6);
}

fn specularBRDF(f0: vec3f, f90: f32, fx: PhysicalHit, n: vec3f, tangent: vec3f,
    v: vec3f, l: vec3f, h: vec3f, a: f32, nov: f32, nol: f32) -> vec3f {
  let F = reflectedColor(f0, f90, saturate(dot(v,h)), fx.film);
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
  let D = (2.0+inv) * pow(max(1.0-noh*noh,0.0),0.5*inv) / (2.0*PI);
  return fx.sheen * D / max(4.0*(nov+nol-nov*nol),1e-5);
}
fn clothAlbedo(roughness: f32, nov: f32) -> f32 {
  let r = saturate(roughness);
  let rim = 1.0 - saturate(nov);
  return saturate(0.2*r*r + (1.0-0.55*r)*rim*rim*rim);
}

// Oren-Nayar rough diffuse. Keep the zero-roughness Lambert limit exact.
fn roughDiffuse(r: f32, nov: f32, nol: f32, vol: f32) -> f32 {
  let s = r*r;
  let A = 1.0 - 0.5*s/(s+0.33);
  let B = 0.45*s/(s+0.09);
  return A + B*max(0.0,vol-nov*nol)/max(nov,nol);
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
`;

// Only compiled for multi-segment GI. A path reaching a standard material
// has one continuation ray for both lobes, independent of its first lobe.
export const indirectLighting = (models: boolean) => /* wgsl */ `
struct IndirectSample { direction: vec3f, weight: vec3f }

// The share of evenly spread light that a GGX lobe reflects, with all bounces between its facets: first the parts of it
// that do not depend on the material.
fn glossEnergy(rough: f32, nv: f32) -> vec2f {
  let a004 = min((1.0-rough)*(1.0-rough),exp2(-9.28*nv))*(1.0-rough) + 0.0425-0.0275*rough;
  let later = laterBounces(rough,nv);
  return vec2f(saturate((1.04*a004 + 0.022*rough - 0.04)*(1.0+later)),later);
}
fn glossShare(f0: vec3f, energy: vec2f) -> vec3f {
  let f90 = vec3f(saturate(dot(f0,vec3f(50.0/3.0))));
  // A bounce meets a facet at any angle: 1/21 is the mean of (1 - cosine)^5.
  return saturate(mix(f0,f90,energy.x) / (1.0 + energy.y*(1.0-mix(f0,vec3f(1),1.0/21.0))));
}

// What a surface sends back of light that arrives evenly from all sides.
// open = 1 for each layer that no ray follows: diffuse, base and coat.
fn evenResponse(m: MatOut, fx: PhysicalHit, coatF: f32, nov: f32, transmit: f32, open: vec3f) -> vec3f {
  ${models ? `let model = u32(fx.model.x);
  if (model == MATCAP || model == NORMAL_VIEW || model == SHADOW_MASK || model == DIRECT_MODEL) { return vec3f(0); }
  let physical = model == 0u || model == SSS;` : "let physical = true;"}
  let body = open.x * m.base * (1.0-m.metallic) * (1.0-transmit) * (1.0-fx.backdrop.a);
  if (!physical) { return body * saturate(fx.ao); }
  let energy = glossEnergy(clamp(m.roughness,0.02,1.0),clamp(nov,1e-4,1.0));
  let clear = glossShare(dielectricBase(m,fx),energy);
  let gloss = mix(clear,glossShare(saturate(m.base),energy),saturate(m.metallic));
  let sheen = max(fx.sheen.r,max(fx.sheen.g,fx.sheen.b));
  let sheenV = clothAlbedo(fx.sheenRoughness,nov);
  let base = (body*(1.0-clear) + open.y*gloss) * (1.0-saturate(sheen*sheenV)) + open.x*fx.sheen*sheenV;
  return ((1.0-coatF)*base + open.z*coatF) * saturate(fx.ao);
}

fn indirectSample(m: MatOut, fx: PhysicalHit, f0: vec3f, view: vec3f, pair: vec2f) -> IndirectSample {
  let n = m.normal;
  let nv = clamp(dot(n,view),1e-4,1.0);
  let rough = clamp(m.roughness,0.02,1.0);
  let alpha = rough*rough;
  let a2 = alpha*alpha;

  let f90 = vec3f(saturate(dot(f0,vec3f(50.0/3.0))));
  let energy = glossEnergy(rough,nv);
  let albedo = glossShare(f0,energy);
  let diffuse = saturate(m.base)*(1.0-m.metallic)*(1.0-glossShare(dielectricBase(m,fx),energy));
  let ws = dot(albedo,vec3f(0.3,0.6,0.1));
  let wd = dot(diffuse,vec3f(0.3,0.6,0.1));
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
  let fresnel = f_schlick(f0,f90,saturate(dot(view,h)));
  let specular = distribution*smithVisibility(a2,nv,nl)*fresnel*(1.0+f0*energy.y);
  return IndirectSample(d,(diffuse/PI+specular)*(nl/max(pdf,1e-7)));
}
`;
