// The material visible from a secondary ray can be off screen. Select its
// lighting from the Three material, independently of the camera's receiver.
import * as T from "three/webgpu";
import type { HitTextures } from "../textures/surface.ts";
import type { CompiledNodeMaterial } from "../../../types.ts";
import { lightModel, materialAt, materialIn } from "./layout.ts";

export type HitModel = "standard" | "physical" | "lambert" | "phong" | "toon" | "matcap" | "sss" | "normal" | "shadow" | "direct" | "unlit" | "fallback";
const tags = { standard:0, physical:0, lambert:1, phong:2, toon:3, matcap:4, sss:5, normal:6, shadow:7, direct:8, unlit:0, fallback:0 } as const;
// Shader variant bit, distinct from the map and dispersion bits in hybrid-physical.
export const modelLighting = 16;
export const directLighting = 32;

type ModelFields = T.Material & {
  isMeshBasicMaterial?: boolean; isMeshStandardMaterial?: boolean; isMeshPhysicalMaterial?: boolean;
  isMeshLambertMaterial?: boolean; isMeshPhongMaterial?: boolean; isMeshToonMaterial?: boolean;
  isMeshNormalMaterial?: boolean; isShadowMaterial?: boolean;
  isMeshMatcapMaterial?: boolean; isPointsMaterial?: boolean; isSpriteMaterial?: boolean;
  specular?: T.Color; shininess?: number; specularMap?: T.Texture | null;
  gradientMap?: T.Texture | null; matcap?: T.Texture | null;
};

// A derived material still exposes its parent's isMesh* flags. Do not
// silently claim that user-defined lighting is evaluated by a built-in BRDF.
const lightingModels = new Set([
  T.NodeMaterial, T.MeshBasicNodeMaterial, T.MeshLambertNodeMaterial,
  T.MeshPhongNodeMaterial, T.MeshToonNodeMaterial, T.MeshStandardNodeMaterial,
  T.MeshPhysicalNodeMaterial, T.MeshSSSNodeMaterial, T.ShadowNodeMaterial,
].map(C => C.prototype.setupLightingModel));

// Only the model hook can be evaluated independently of Three's camera
// lighting stack. An overridden setupLighting can replace that stack.
export function customLighting(material: T.Material) {
  const base = material instanceof T.NodeMaterialInstance ? material.nodeMaterial : material;
  return base instanceof T.NodeMaterial && base.lights && base.setupLighting === T.NodeMaterial.prototype.setupLighting &&
    !lightingModels.has(base.setupLightingModel) ? base : undefined;
}

export function hitModel(material: T.Material, fn?: CompiledNodeMaterial, delegated = false): HitModel {
  if (fn?.shown) return "unlit";
  if (fn?.directLighting) return "direct";
  const base = material instanceof T.NodeMaterialInstance ? material.nodeMaterial : material;
  if (base instanceof T.NodeMaterial && ((!delegated && base.setupLighting !== T.NodeMaterial.prototype.setupLighting) ||
      !lightingModels.has(base.setupLightingModel))) return "fallback";
  const m = material as ModelFields;
  if (m.isMeshBasicMaterial || m.isSpriteMaterial || m.isPointsMaterial) return "unlit";
  if (m.isMeshNormalMaterial) return "normal";
  if (m.isShadowMaterial) return "shadow";
  if (m.isMeshMatcapMaterial) return "matcap";
  if (m.isMeshPhongMaterial) return "phong";
  if (m.isMeshToonMaterial) return "toon";
  if (m.isMeshLambertMaterial) return "lambert";
  if (m.isMeshPhysicalMaterial) return fn?.used.includes("thicknessColorNode") ? "sss" : "physical";
  if (m.isMeshStandardMaterial) return "standard";
  return "fallback";
}

export function modelMap(model: HitModel, material: T.Material) {
  const m = material as ModelFields;
  if (model==="phong") return m.specularMap;
  if (model==="matcap") return m.matcap;
  if (model==="toon") return m.gradientMap;
}

export const modelMapNames = { phong:"specularMap", matcap:"matcap", toon:"gradientMap" };

// Never per triangle or per instance. Phong also uses the specular color, with its own Fresnel calculation.
export function modelProperties(model: HitModel, material: T.Material, p: Float32Array, textures: Pick<HitTextures,"add">) {
  const tag = tags[model];
  if (!tag) return 0;
  p[materialAt.model] = tag;
  if (model==="phong") {
    const m = material as ModelFields;
    m.specular?.toArray(p,materialAt.specularColor);
    p[materialAt.shininess] = Math.max(1e-4,m.shininess ?? 30);
  }
  const map = modelMap(model,material);
  if (map && !(map as T.CubeTexture).isCubeTexture) {
    p[materialAt.modelMap] = textures.add(map);
    p[materialAt.modelMapNearest] = Number(map.magFilter === T.NearestFilter);
  }
  return modelLighting | (model === "direct" ? directLighting : 0);
}

const m = materialIn("m"), model = lightModel.fields("model");
export const modelSurface = /* wgsl */ `
  if (${m.model} == ${tags.phong}.0 && ${m.modelMap} > 0.0) {
    base.specular = modelTexture(${lightModel.of("m")},coords,true).r;
  }
`;

// Mapping is relative to the view of the hit. The camera's up axis
// preserves roll. A stable orthogonal frame covers rays along that axis.
export const modelFunctions = /* wgsl */ `
const LAMBERT = ${tags.lambert}u;
const PHONG = ${tags.phong}u;
const TOON = ${tags.toon}u;
const MATCAP = ${tags.matcap}u;
const SSS = ${tags.sss}u;

const NORMAL_VIEW = ${tags.normal}u;
const SHADOW_MASK = ${tags.shadow}u;
const DIRECT_MODEL = ${tags.direct}u;

fn hitNormalView(n: vec3f, v: vec3f) -> vec3f {
  let right = unitOr(cross(params.worldFromClip[1].xyz, v), basis(v)[0]);
  return vec3f(dot(n,right),dot(n,cross(v,right)),dot(n,v));
}

// packNormalToRGB is defined in sRGB, even with a linear working space.
fn normalColor(n: vec3f, v: vec3f) -> vec3f {
  let c = saturate(hitNormalView(n,v) * 0.5 + 0.5);
  return select(pow((c+0.055)/1.055,vec3f(2.4)),c/12.92,c <= vec3f(0.04045));
}

fn captureColor(model: vec4f, n: vec3f, v: vec3f) -> vec3f {
  let st = hitNormalView(n,v).xy*0.495 + 0.5;
  if (${model.modelMap} > 0.0) { return modelTexture(model,st,false).rgb; }
  return vec3f(mix(0.2,0.8,st.y));
}

fn toonIrradiance(model: vec4f, cosine: f32) -> f32 {
  let u = saturate(0.5*cosine+0.5);
  if (${model.modelMap} > 0.0) { return modelTexture(model,vec2f(u,0),false).r; }
  // The camera smooths the default step using fwidth. A ray has no quad.
  return select(0.7,1.0,u >= 0.7);
}

fn phongLobe(fx: PhysicalHit, n: vec3f, h: vec3f, v: vec3f) -> vec3f {
  let x = saturate(dot(h,v));
  let fresnel = mix(fx.specular,vec3f(1),exp2((-5.55473*x-6.98316)*x));
  let power = max(0.0001,${lightModel.fields("fx.model").shininess});
  let peak = pow(saturate(dot(n,h)),power);
  return fresnel * (peak * (power+2.0) / (8.0*PI));
}

// r187's MeshSSSNodeMaterial is an analytic, per-light translucency term
// on top of the physical model. Back lights need the signed light vector.
fn subsurface(fx: PhysicalHit, n: vec3f, v: vec3f, l: vec3f) -> vec3f {
  let away = -unitOr(l+n*fx.scatter.w,l);
  let strength = pow(saturate(dot(v,away)),max(0.0,fx.scatterParams.z));
  return fx.scatter.rgb * ((strength*fx.scatterParams.w + fx.scatterParams.x)*fx.scatterParams.y);
}
`;
