// The environment that a material brings of its own. In front of the camera three.js lights the material with it, and
// nothing in the scene blocks it. A hit reads the same textures by the same rules.
import * as T from "three/webgpu";
import { environmentTexture, prefiltered } from "../../../three-compat.ts";
import type { HitTextures } from "../textures/surface.ts";
import { ownsEnvironment, tracedSky } from "../../shared/receiver.ts";
import { environmentAt, environmentIn, EnvironmentProperties, materialIn } from "./layout.ts";
import type { HitModel } from "./models.ts";

/** Shader variant bit, beside those of physical.ts and models.ts. */
export const environments = 64;

type Fields = T.Material & {
  envMap?: T.Texture | null; envMapIntensity?: number; envMapRotation?: T.Euler;
  combine?: T.Combine; reflectivity?: number; refractionRatio?: number; specularMap?: T.Texture | null;
};
const combines: Partial<Record<T.Combine, number>> = { [T.MultiplyOperation]: 1, [T.MixOperation]: 2, [T.AddOperation]: 3 };
const turn = new T.Matrix4(), unturned = new T.Euler();

/** Writes the environment of a material to a block of its parameters. `computed`: a node of the material finds it at the
 * hit. False if a hit cannot read it, undefined without one. */
export function environmentBlock(material: T.Material, model: HitModel, computed: boolean, renderer: T.WebGPURenderer, scene: T.Scene | null,
    textures: Pick<HitTextures, "add">, row: Float32Array) {
  const m = material as Fields, { envMap } = m, texture = environmentTexture(m);
  if (!texture && !computed) return;
  row.fill(0, 0, EnvironmentProperties.size / 4);
  // A node takes the strength and the turn of the scene.
  const shared = !envMap && !!scene;
  const { elements: r } = turn.makeRotationFromEuler((shared && (scene.environment || scene.environmentNode) ? scene.environmentRotation : m.envMapRotation) ?? unturned).transpose();
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) row[environmentAt.turnX + 4 * i + j] = r[4 * i + j]!;
  if (model === "standard" || model === "physical" || model === "sss") {
    row[environmentAt.intensity] = (shared ? scene.environmentIntensity : m.envMapIntensity) ?? 1;
    if (computed) return true;
    if (!ownsEnvironment(material, tracedSky(scene, true))) return;
    const map = prefiltered(texture!, renderer);
    row[environmentAt.map] = map ? textures.add(map.texture) : 0;
    row[environmentAt.roughest] = map?.last ?? 0;
    return !!row[environmentAt.map];
  }
  if (model === "direct") return false;
  if (model !== "lambert" && model !== "phong" && !(material as T.MeshBasicMaterial).isMeshBasicMaterial) return;
  if (!texture) return false;
  row[environmentAt.map] = textures.add(texture);
  row[environmentAt.combine] = combines[m.combine!] ?? 0;
  row[environmentAt.reflectivity] = m.reflectivity ?? 1;
  row[environmentAt.refractionRatio] = texture.mapping === T.CubeRefractionMapping || texture.mapping === T.EquirectangularRefractionMapping ? m.refractionRatio ?? 0.98 : 0;
  row[environmentAt.specularMap] = m.specularMap ? textures.add(m.specularMap) : 0;
  return !!(row[environmentAt.map] && row[environmentAt.combine]);
}

const props = materialIn("props"), e = environmentIn("e");
export const environmentsWGSL = /* wgsl */ `
// What comes from the environment of a material: \`light\` is added to the other light, which takes \`scale\`. With \`alone\`
// it stands for all light from around, so that no ray goes on.
struct OwnEnvironment { alone: bool, scale: vec3f, light: vec3f }
fn ownMap(e: Material, direction: vec3f, level: f32) -> vec3f {
  let l = mat3x3f(${e.turnX},${e.turnY},${e.turnZ}) * direction;
  if (${e.map} < 0.0) { return cubeAt(${e.map},vec3f(-l.x,l.yz),level).rgb; }
  let st = env_uv(vec3f(l.z,l.y,-l.x));
  return mapLevel(${e.map},vec2f(st.x,1.0-st.y),false,level).rgb;
}
// What ambient and hemisphere lights bring along a direction, as wide as the lobe of a roughness.
fn ambientGloss(direction: vec3f, roughness: f32, list: LightList) -> vec3f {
  let a = roughness * roughness;
  let t = 2.0*a / (a+1.0);
  var light = list.ambient;
  for (var i = 1u; i <= list.skies; i++) {
    let hemisphere = skyLight(list.first - i);
    let up = dot(direction,hemisphere.direction);
    light += mix(hemisphere.ground,hemisphere.sky,0.5 + 0.5*up/sqrt(max(1e-8,up*up + t*t*(1.0-up*up))));
  }
  return light / PI;
}
// The light of one lobe. A rough surface gathers it from around its normal rather than its mirror direction.
fn ownGloss(e: Material, ray: vec3f, n: vec3f, rough: f32, list: LightList, node: vec4f) -> vec3f {
  let r = clamp(rough,0.0525,1.0);
  let direction = normalize(mix(ray,n,r*r*r*r));
  var light = node.rgb;
  if (node.w == 0.0) { light = ownMap(e,direction,${e.roughest}*r*(2.0-r)); }
  return light*${e.intensity} + ambientGloss(direction,r,list);
}
fn ownEnvironment(props: Material, m: MatOut, fx: PhysicalHit, coat: vec2f, coatF: f32, nov: f32, transmit: f32, d: vec3f, uv: vec2f, list: LightList, node: vec4f) -> OwnEnvironment {
  if (${props.environment} <= 0.0) { return OwnEnvironment(false,vec3f(1),vec3f(0)); }
  let e = properties[u32(${props.environment})];
  let combine = u32(${e.combine});
  if (combine > 0u) {
    var share = ${e.reflectivity};
    if (${e.specularMap} > 0.0) { share *= mapAt(${e.specularMap},uv,true).r; }
    let color = ownMap(e,select(reflect(d,m.normal),refract(d,m.normal,${e.refractionRatio}),${e.refractionRatio} > 0.0),0.0);
    if (combine == 1u) { return OwnEnvironment(false,mix(vec3f(1),color,share),vec3f(0)); }
    return OwnEnvironment(false,vec3f(select(1.0,1.0-share,combine == 2u)),color*share);
  }
  if (node.w == 0.0 && ${e.map} == 0.0) { return OwnEnvironment(false,vec3f(1),vec3f(0)); }
  // At the full roughness there is only the normal, and light from everywhere around it.
  let diffuse = ownGloss(e,m.normal,m.normal,1.0,list,node);
  var gloss = ownGloss(e,reflect(d,m.normal),m.normal,m.roughness,list,node);
  if (fx.retro > 0.0) { gloss = mix(gloss,ownGloss(e,-d,m.normal,m.roughness,list,node),saturate(fx.retro)); }
  var clear = vec3f(0);
  if (coat.x > 0.0) {
    // A rough coat reflects less at a flat angle than the smooth one that the base is seen through.
    let cov = clamp(dot(-d,fx.coatNormal),1e-4,1.0);
    let share = coat.x * glossShare(vec3f(0.04),1.0,glossEnergy(clamp(coat.y,0.02,1.0),cov)).x;
    clear = ownGloss(e,reflect(d,fx.coatNormal),fx.coatNormal,coat.y,list,node) *
      (min(1.0,share/max(1e-6,coatF)) * glossOpen(fx,cov,coat.y));
  }
  return OwnEnvironment(true,vec3f(1),evenLight(m,fx,coatF,nov,transmit,diffuse,gloss,clear));
}
`;
