// The camera and its reflection guide use Three's resolved surface variables.
// No scene lighting or post-processing is evaluated in the guide pass.
import * as T from "three/webgpu";
import {
  cameraViewMatrix,
  clearcoat,
  clearcoatNormalView,
  clearcoatRoughness,
  deltaTime,
  diffuseContribution,
  EnvironmentBRDF,
  F_Schlick,
  float,
  frameId,
  materialClearcoatRoughness,
  materialRoughness,
  metalness,
  mix,
  normalView,
  normalWorld,
  positionViewDirection,
  roughness,
  specularColorBlended,
  specularF90,
  time,
  vec2,
  vec3,
  vec4,
  wgslFn,
} from "three/tsl";
import { sourceGraph } from "./source.ts";
import { flow } from "../../three-compat.ts";

type Surface = T.MeshPhysicalNodeMaterial & T.MeshPhysicalMaterial;

/** The least roughness that three.js draws. */
const MIRROR = 0.045;

export function packNormal(n: T.Node<"vec3">) {
  const upper = n.xy.div(n.abs().dot(vec3(1)).max(1e-8));
  const signs = vec2(n.x.greaterThanEqual(0).select(1, -1), n.y.greaterThanEqual(0).select(1, -1));
  return n.z.lessThan(0).select(upper.yx.abs().oneMinus().mul(signs), upper);
}

// The roughness that the material has, though three.js draws nothing smoother than 0.045: see reflectionSurface. The scalar
// path has no material attachment or derivatives.
export function receiverRoughness(material: T.Material) {
  if (
    (material as T.MeshBasicMaterial).isMeshBasicMaterial ||
    (material as T.MeshBasicNodeMaterial).isMeshBasicNodeMaterial
  )
    return -1;
  const m = material as Surface;
  return Math.max(0, Math.min(m.roughness ?? 1, 1));
}

/** What the shading of a surface does with the traced visibility of a light. */
export const lightUse = {
  /** Multiplies it by a reflection that ends where the light turns behind the surface or out of reach. */
  front: 0,
  /** Also has light from behind the surface, within the reach of the light. */
  both: 1,
  /** May read it by itself: a shadow catcher, a shadow hook, a lighting model or light nodes of the game. */
  raw: 2,
  /** As `front`. What the lamps of a prepared scene give it is known (stillLit). */
  known: 3,
} as const;

// Three's own materials, as they are. A subclass or a replaced method can do anything.
const shading = new Map<unknown, number>([
  T.MeshStandardMaterial, T.MeshPhysicalMaterial, T.MeshLambertMaterial, T.MeshPhongMaterial,
  T.MeshStandardNodeMaterial, T.MeshPhysicalNodeMaterial, T.MeshLambertNodeMaterial, T.MeshPhongNodeMaterial,
].map(kind => [kind, lightUse.front]));
for (const kind of [T.MeshToonMaterial, T.MeshToonNodeMaterial, T.MeshSSSNodeMaterial]) shading.set(kind, lightUse.both);
const setups = ["setup", "setupVariants", "setupLighting", "setupLightingModel"] as const;

export function usesLight(material: T.Material, object?: T.Object3D): number {
  const m = material as Surface;
  if (m.receivedShadowNode || m.receivedShadowPositionNode) return lightUse.raw;
  const use = shading.get(material.constructor);
  if (use === undefined) return lightUse.raw;
  if (!m.isNodeMaterial) return use;
  if (m.lightsNode || m.outputNode || m.fragmentNode || m.contextNode || updatesMaterial(object) ||
      m.onBeforeRender !== T.Material.prototype.onBeforeRender) return lightUse.raw;
  const own = material.constructor.prototype as Surface;
  for (const name of setups) if (m[name] !== own[name]) return lightUse.raw;
  return material instanceof T.MeshSSSNodeMaterial && !material.useSSS ? lightUse.front : use;
}

/** The width of the lobe in the prepass, with the use of light in the steps of two above it. Negative without a receiver. */
export function packReceiver(material: T.Material, object?: T.Object3D) {
  const width = receiverRoughness(material);
  if (width < 0) return width;
  const use = usesLight(material, object);
  return width + 2 * (use === lightUse.front && material.userData.stillLit ? lightUse.known : use);
}
export const unpackReceiver = /* wgsl */ `
fn lobeWidth(packed: f32) -> f32 { return packed - 2.0 * floor(0.5 * max(packed, 0.0)); }
fn lightUse(packed: f32) -> u32 {
  let usage = u32(0.5 * max(packed, 0.0));
  return select(usage, ${lightUse.front}u, usage == ${lightUse.known}u);
}
fn lightKnown(packed: f32) -> bool { return u32(0.5 * max(packed, 0.0)) == ${lightUse.known}u; }
`;

export function updatesMaterial(object?: T.Object3D) {
  const before = object?.onBeforeRender;
  // A batch has one of its own, which only notes that the list of its draws changes.
  return !!before && before !== T.Object3D.prototype.onBeforeRender && before !== T.BatchedMesh.prototype.onBeforeRender;
}

function standardVariants(m: Surface, object?: T.Object3D) {
  if (
    !m.isMeshStandardMaterial ||
    m.fragmentNode ||
    m.contextNode ||
    updatesMaterial(object) ||
    m.onBeforeRender !== T.Material.prototype.onBeforeRender
  )
    return false;
  if (!m.isNodeMaterial) return true;
  const proto = m.isMeshPhysicalMaterial ? T.MeshPhysicalNodeMaterial.prototype : T.MeshStandardNodeMaterial.prototype;
  return m.setup === proto.setup && m.setupVariants === proto.setupVariants;
}

// The zero proof needs only the width and layer contract. Three's
// setupSpecular hook can change F0, but every finite F0 is multiplied by
// (1 - roughness). Replaying a nonzero response needs the full contract.
function standardResponse(m: Surface) {
  if (!m.isNodeMaterial) return true;
  const proto = m.isMeshPhysicalMaterial ? T.MeshPhysicalNodeMaterial.prototype : T.MeshStandardNodeMaterial.prototype;
  return (
    m.setupNormal === proto.setupNormal &&
    m.setupSpecular === proto.setupSpecular &&
    m.setupDiffuseColor === proto.setupDiffuseColor &&
    (!m.isMeshPhysicalMaterial || m.setupClearcoatNormal === T.MeshPhysicalNodeMaterial.prototype.setupClearcoatNormal)
  );
}

// This only describes the additional term in the camera's getOutput hook.
// A custom variant may assign a different roughness even on a standard material.
export function zeroReflection(material: T.Material, object?: T.Object3D) {
  const m = material as Surface;
  return unitRoughness(m) && standardVariants(m, object);
}

function unitRoughness(m: Surface) {
  return m.roughness === 1 && !m.roughnessMap && !m.roughnessNode && !hasCoat(m);
}

/** The environment the rays bring, if any. "unseen" if the scene has one they cannot read. */
export type Sky = T.Texture | null | "unseen";

// A scene node takes precedence over the environment texture in Three.
export function tracedSky(scene: T.Scene | null, traced: boolean): Sky {
  if (scene?.environmentNode?.isNode) return "unseen";
  if (!scene?.environment) return null;
  if (!traced) return "unseen";
  return scene.environmentIntensity > 0 ? scene.environment : null;
}

/** Whether a material has an environment the rays do not bring. Only standard materials take light from one. */
export function ownsEnvironment(material: T.Material, sky: Sky) {
  const m = material as Surface;
  return !!m.isMeshStandardMaterial && (!!m.envNode || sky === "unseen" || (!!m.envMap && m.envMap !== sky));
}

/** How strong the material has the sky of the scene, relative to the scene. 0 if its map is another one, or if either has none. */
export function skyRatio(material: T.Material | null, scene: T.Scene | null) {
  const { envMap, envMapIntensity } = material as Surface;
  if (!envMap || envMap !== scene?.environment || !(scene.environmentIntensity > 0)) return 0;
  return Math.max(envMapIntensity / scene.environmentIntensity, 0);
}

export function cameraReflection(material: T.Material, sky: Sky) {
  const m = material as Surface;
  return !!m.isMeshStandardMaterial && !m.transparent && !ownsEnvironment(m, sky);
}

// The prepass is another render. Replaying a viewport copy, an application
// update callback or an entire pass can change the scene before the real
// camera draw. Check exposed graph dependencies without executing Fn bodies.
const repeatable = new WeakMap<T.Node, { version: number; revision: number; safe: boolean }>();
function canRepeat(graph: T.Node, revision: number) {
  const known = repeatable.get(graph);
  if (known && known.version === graph.version && known.revision === revision) return known.safe;
  return inspect(graph, revision);
}

function inspect(graph: T.Node, revision: number) {
  const seen = new Set<T.Node>();
  function visit(n: T.Node): boolean {
    if (n === time || n === deltaTime || n === frameId || seen.has(n)) return true;
    seen.add(n);
    if (
      n.updateBeforeType !== "none" ||
      n.updateAfterType !== "none" ||
      (n.updateType !== "none" && Object.hasOwn(n, "update"))
    )
      return false;
    for (const child of n.getChildren()) if (!visit(child)) return false;
    return true;
  }
  let safe = false;
  try {
    safe = visit(graph);
  } catch {
    return false;
  }
  repeatable.set(graph, { version: graph.version, revision, safe });
  return safe;
}

// What a standard material reads anew at each pixel for its gloss.
function mappedGloss(m: Surface) {
  return (
    m.roughnessMap ||
    m.roughnessNode ||
    m.metalnessMap ||
    m.metalnessNode ||
    (m.metalness !== 0 && (m.map || m.colorNode || m.vertexColors)) ||
    m.normalMap ||
    m.bumpMap ||
    m.normalNode ||
    m.clearcoat ||
    m.clearcoatNode ||
    m.specularIntensityMap ||
    m.specularColorMap ||
    m.specularIntensityNode ||
    m.specularColorNode ||
    m.iorNode
  );
}

/** The limit of a sharp reflection. Of a rougher surface it is too blurred to be worth rays of its own. */
export const sharpGloss = 0.4;

/** A see-through surface that takes its reflection from the rays, where they have one. It says nothing about the
 * roughness, which can change without a new shader. */
export function reflectivePane(material: T.Material, sky: Sky) {
  const m = material as Surface;
  return !!m.isMeshStandardMaterial && !m.fragmentNode && !m.lightsNode && m.depthTest && m.colorWrite &&
    (m.transmission > 0 || !!m.transmissionNode || (m.transparent && m.blending === T.NormalBlending)) &&
    !ownsEnvironment(m, sky);
}

/** A see-through surface whose indirect light can come from the air around it. */
export function takesAirLight(material: T.Material, sky: Sky) {
  const m = material as Surface & T.MeshPhongMaterial & T.MeshLambertMaterial & T.MeshToonMaterial;
  return (m.isMeshStandardMaterial || m.isMeshPhongMaterial || m.isMeshLambertMaterial || m.isMeshToonMaterial) &&
    (m.transparent || m.transmission > 0 || !!m.transmissionNode) && !m.fragmentNode && !m.lightsNode && !ownsEnvironment(m, sky);
}

/** Whether it has sharp spots now, and whether only its pixels can tell where. */
export function sharpPane(material: T.Material, object?: T.Object3D): "all" | "some" | undefined {
  const m = material as Surface;
  if (m.opacity <= 0) return;
  const covers = m.map || m.alphaMap || m.vertexColors || m.colorNode || m.opacityNode || m.alphaTestNode || m.maskNode;
  if ((covers || mappedGloss(m)) && standardVariants(m, object) && standardResponse(m) && repeatableInputs(m) &&
      (!m.isNodeMaterial || coverageNodes.every(slot => !m[slot] || canRepeat(m[slot], m.version)))) {
    if (m.roughnessMap || m.roughnessNode || m.clearcoat > 0 || m.clearcoatNode || m.roughness < sharpGloss) return "some";
  } else if (receiverRoughness(m) < sharpGloss) return "all";
}

// Camera reception is independent of how other rays shade this same mesh.
export type ReflectionInput = "none" | "zero" | "scalar" | "surface" | "fallback";

export function reflectionInput(
  material: T.Material,
  sky: Sky = null,
  object?: T.Object3D
): ReflectionInput {
  const m = material as Surface;
  if (!cameraReflection(m, sky) || m.fragmentNode) return "none";
  if (m.contextNode && flow(m.contextNode).getOutput) return "none";
  if (!standardVariants(m, object)) return "fallback";
  if (unitRoughness(m)) return "zero";
  if (!standardResponse(m)) return "fallback";
  if (!mappedGloss(m)) return "scalar";
  return repeatableInputs(m) ? "surface" : "fallback";
}

function repeatableInputs(m: Surface) {
  if (!m.isNodeMaterial) return true;
  for (const slot of m.isMeshPhysicalMaterial ? physicalNodes : nodes) {
    if (m[slot] && !canRepeat(m[slot], m.version)) return false;
  }
  return true;
}

// Albedo is independent of the light list and of reflection eligibility.
// A fully rough dielectric still needs its base color and coverage inputs.
export function supportsAlbedo(material: T.Material, object?: T.Object3D) {
  const kind = material.constructor;
  if (kind !== T.MeshStandardMaterial && kind !== T.MeshPhysicalMaterial &&
      kind !== T.MeshStandardNodeMaterial && kind !== T.MeshPhysicalNodeMaterial) return false;
  const m = material as Surface;
  if (m.transparent || !m.colorWrite || (m.blending !== T.NormalBlending && m.blending !== T.NoBlending) ||
      m.onBeforeCompile !== T.Material.prototype.onBeforeCompile || !standardVariants(m, object) ||
      !standardResponse(m)) return false;
  // The proxy replays the isotropic base and clearcoat only.
  if (m.isMeshPhysicalMaterial && (m.transmission || m.transmissionNode || m.iridescence || m.iridescenceNode ||
      m.sheen || m.sheenNode || m.anisotropy || m.anisotropyNode || m.retroreflectivity || m.retroreflectivityNode ||
      m.diffuseRoughness || m.diffuseRoughnessNode)) return false;
  if (!m.isNodeMaterial) return true;
  const proto = m.isMeshPhysicalMaterial ? T.MeshPhysicalNodeMaterial.prototype : T.MeshStandardNodeMaterial.prototype;
  if (!m.lights || m.lightsNode || m.outputNode || m.mrtNode || m.backdropNode || m.backdropAlphaNode ||
      m.vertexNode || m.geometryNode || m.depthNode || m.setupLightingModel !== proto.setupLightingModel ||
      m.setupLighting !== proto.setupLighting || m.setupOutput !== proto.setupOutput ||
      m.setupPosition !== proto.setupPosition || m.setupVertex !== proto.setupVertex) return false;
  for (const slot of ["positionNode", "maskNode", "alphaTestNode", "opacityNode"] as const) {
    if (m[slot] && !canRepeat(m[slot], m.version)) return false;
  }
  return repeatableInputs(m);
}

const packAlbedo = wgslFn<[T.Node<"vec4">, T.Node<"vec4">]>(/* wgsl */ `
fn packMaterialAlbedo(base: vec4f, reflected: vec4f) -> vec2u {
  return vec2u(pack4x8unorm(base), pack4x8unorm(reflected));
}
`);

// Use the directional single-scattering response of the environment BRDF,
// without scene radiance, exposure or AO. The high byte distinguishes a
// valid black surface from an unavailable guide.
export function materialAlbedo(material: T.Material): T.Node<"uvec2"> {
  const m = material as Surface;
  let diffuse = diffuseContribution as unknown as T.Node<"vec3">;
  // The public BRDF typings omit the vector width of these RGB results.
  let reflected = EnvironmentBRDF({
    dotNV: normalView.dot(positionViewDirection).saturate(),
    specularColor: specularColorBlended,
    specularF90,
    roughness,
  }) as unknown as T.Node<"vec3">;
  if (hasCoat(m)) {
    const dotNV = clearcoatNormalView.dot(positionViewDirection).saturate();
    const f0 = vec3(0.04), f90 = float(1);
    const fresnel = F_Schlick({ dotVH: dotNV, f0, f90 }) as unknown as T.Node<"vec3">;
    const coat = EnvironmentBRDF({
      dotNV, specularColor: f0, specularF90: f90, roughness: clearcoatRoughness,
    }) as unknown as T.Node<"vec3">;
    // The coat dims everything below it, diffuse light included.
    const transmitted = fresnel.mul(clearcoat).oneMinus();
    diffuse = diffuse.mul(transmitted);
    reflected = reflected.mul(transmitted).add(coat.mul(clearcoat));
  }
  // setupVariants already applied (1 - metalness) to diffuseContribution.
  return packAlbedo(vec4(diffuse, metalness), vec4(reflected, 1)) as T.Node<"uvec2">;
}

function lobes(material: T.Material) {
  const grazing = normalView.dot(positionViewDirection).saturate().oneMinus().pow(5);
  const f0 = specularColorBlended as unknown as T.Node<"vec3">;
  const fresnel = f0.add(f0.oneMinus().mul(grazing));
  const base = fresnel.mul(roughness.oneMinus());
  if (!hasCoat(material)) return { base };
  const edge = clearcoatNormalView.dot(positionViewDirection).saturate().oneMinus().pow(5);
  const weight = clearcoat.saturate().mul(edge.mul(0.96).add(0.04));
  return { base: base.mul(weight.oneMinus()), coat: weight.mul(clearcoatRoughness.oneMinus()) };
}

/** A material with a second layer that reflects by itself. */
export function hasCoat(material: T.Material) {
  const m = material as Surface;
  return m.clearcoat > 0 || !!m.clearcoatNode;
}

/** Whether `reflectionSurface` has nodes of the material in it. */
export function ownGloss(material: T.Material) {
  const { roughnessNode, clearcoatRoughnessNode } = material as Surface;
  return !!roughnessNode || !!clearcoatRoughnessNode;
}

/** Change the light a gloss and a clear coat reflect, before Three evaluates either BRDF. */
export function mapRadiance(builder: T.NodeBuilder, change: (incoming: T.Node<"vec3">) => T.Node<"vec3">) {
  for (const target of gatheredRadiance(builder)) target.assign(change(target));
}

/** What the lights and the environment add up in, for the gloss and for the clear coat of a material that has one. */
export function gatheredRadiance(builder: T.NodeBuilder) {
  const ctx = builder.context as {
    radiance: T.Node<"vec3">;
    lightingModel?: { clearcoatRadiance?: T.Node<"vec3"> | null };
  };
  const coat = ctx.lightingModel?.clearcoatRadiance;
  return coat ? [ctx.radiance, coat] : [ctx.radiance];
}

// Every active lobe is as wide as the hemisphere.
export function fullyRough(material: T.Material) {
  const base = roughness.equal(1);
  return hasCoat(material)
    ? base.and(clearcoat.lessThanEqual(0).or(clearcoatRoughness.equal(1))) : base;
}

// Below 0.045 three.js draws every surface alike, for the sake of its environment map. At fifty metres that lobe is half a metre
// wide. The rays follow the material: a pane of glass shows the windows across the street.
const ownWidth = (drawn: T.Node<"float">, node: T.Node | null | undefined, material: T.Node<"float">) =>
  drawn.sub(float(MIRROR).sub(node ? float(node as T.Node<"float">) : material).max(0)).max(0);

/** Where a pixel has a clear coat, its rays are for the coat. A base about as smooth as the coat shares them, and the
 * rougher it is, the more of its light is that of the probes: all of it from a difference of 0.2. A coat of 0.3 begins to
 * need the probes itself. They have a single lobe for each pixel, so it shares that with its base. */
const coated = clearcoat.greaterThan(0).and(clearcoatRoughness.lessThan(0.3));
export const probesUnderCoat = coated.select(roughness.sub(clearcoatRoughness).div(0.2).saturate(), float(0));

// How much the rays count, with the roughness of the base above it: see lobeStrength and glossLobe in guide.ts.
const packUnderCoat = (strength: T.Node<"float">, base: T.Node<"float">) =>
  strength.saturate().add(base.saturate().mul(62).round().add(1).mul(2));

// The lobe of the rays. Two layers have one each if the base has the light of the probes instead. Otherwise they share
// one estimate of the incoming light. Preserve a pure lobe exactly. For a mixture use the relative peak response to
// guide its direction and spread. Never use rounded half-floats to prove a zero.
export function reflectionSurface(material: T.Material, apart = false) {
  const { base, coat } = lobes(material);
  const peak = base.abs().r.max(base.abs().g).max(base.abs().b);
  let n = normalWorld;
  const { roughnessNode, clearcoatRoughnessNode } = material as Surface;
  let width: T.Node<"float"> = ownWidth(roughness, roughnessNode, materialRoughness);
  let strength: T.Node<"float"> = peak.saturate();
  if (coat) {
    const coatNormal = clearcoatNormalView.transformNormalByInverseViewMatrix(cameraViewMatrix);
    const coatWidth = ownWidth(clearcoatRoughness, clearcoatRoughnessNode, materialClearcoatRoughness);
    const both = peak.add(coat), part = coat.div(both.max(1e-8)), fraction = apart ? coated.select(float(1), part) : part;
    n = mix(n, coatNormal, fraction);
    strength = both.saturate();
    if (apart) strength = coated.select(packUnderCoat(peak.mul(probesUnderCoat.oneMinus()).add(coat), roughness), strength);
    width = mix(width, coatWidth, fraction);
  }
  return vec4(packNormal(n), width, fullyRough(material).select(float(-1), strength));
}

const maps = ["map", "roughnessMap", "metalnessMap", "normalMap", "bumpMap"] as const;
const physicalMaps = [
  ...maps,
  "clearcoatMap",
  "clearcoatRoughnessMap",
  "clearcoatNormalMap",
  "specularIntensityMap",
  "specularColorMap",
] as const;
const nodes = ["colorNode", "roughnessNode", "metalnessNode", "normalNode"] as const;
const coverageNodes = ["opacityNode", "alphaTestNode", "maskNode"] as const;
const physicalNodes = [
  ...nodes,
  "clearcoatNode",
  "clearcoatRoughnessNode",
  "clearcoatNormalNode",
  "specularColorNode",
  "specularIntensityNode",
  "iorNode",
] as const;

// The proxy only binds maps needed by the reflection guide. Sampling
// exclusions (for example a map shared with emission) belong to the source.
const sources = new WeakMap<T.Material, T.Material>();
export function receiverSource(material: T.Material) {
  return sources.get(material) ?? material;
}

export function createReceiver(source: T.Material) {
  const proxy = (source as Surface).isMeshPhysicalMaterial
    ? new T.MeshPhysicalNodeMaterial()
    : new T.MeshStandardNodeMaterial();
  sources.set(proxy, source);
  return proxy;
}

// MaterialNode selects texture branches from the actual builder material.
// Bind the relevant slots on a local, unlit material, keeping the original
// texture objects, UV transforms and uniform nodes live across frames.
export function syncReceiver(target: T.MeshStandardNodeMaterial, source: T.Material, cutout: boolean, albedo = false) {
  const m = source as Surface,
    proxy = target as Surface;
  // At zero metalness the base colour drops out of specularColorBlended.
  // Coverage and arbitrary node graphs may still read it, including its alpha.
  // Retain bound attributes when animated metalness crosses zero again.
  const color = !!(
    albedo ||
    cutout ||
    m.isNodeMaterial ||
    m.metalness !== 0 ||
    proxy.map ||
    proxy.metalnessMap ||
    proxy.vertexColors
  );
  const vertexColors = color && m.vertexColors;
  let changed = proxy.vertexColors !== vertexColors || proxy.normalMapType !== m.normalMapType;
  proxy.color = m.color;
  proxy.vertexColors = vertexColors;
  proxy.roughness = m.roughness;
  proxy.metalness = m.metalness;
  proxy.normalScale = m.normalScale;
  proxy.bumpScale = m.bumpScale;
  proxy.normalMapType = m.normalMapType;
  const mapList = m.isMeshPhysicalMaterial ? physicalMaps : maps;
  for (let i = 0; i < mapList.length; i++) {
    const slot = mapList[i];
    const map = !color && (slot === "map" || slot === "metalnessMap") ? null : m[slot];
    if (proxy[slot] !== map) {
      proxy[slot] = map;
      changed = true;
    }
  }
  if (m.isNodeMaterial) {
    const nodeList = m.isMeshPhysicalMaterial ? physicalNodes : nodes;
    for (let i = 0; i < nodeList.length; i++) {
      const slot = nodeList[i];
      const raw = m[slot];
      const graph = raw ? sourceGraph(source, raw) : null;
      if (proxy[slot] !== graph) {
        Object.assign(proxy, { [slot]: graph });
        changed = true;
      }
    }
  }
  if (m.isMeshPhysicalMaterial) {
    proxy.clearcoat = m.clearcoat;
    proxy.clearcoatRoughness = m.clearcoatRoughness;
    proxy.clearcoatNormalScale = m.clearcoatNormalScale;
    proxy.ior = m.ior;
    proxy.specularColor = m.specularColor;
    proxy.specularIntensity = m.specularIntensity;
  }
  if (changed) proxy.needsUpdate = true;
}
