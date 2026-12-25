import * as T from "three/webgpu";
import {
  clearcoatNormalView, clearcoatRoughness, normalView, positionViewDirection,
  renderGroup, roughness, uniform, vec3, wgslFn,
} from "three/tsl";
import { LoopedLights, localSource, loops, type LightLoop, type Solid, type TracedShadow } from "./light-loop.ts";
import { sourceRadius } from "./lights.ts";
import type { Builder } from "../../three-compat.ts";

type Direct = Parameters<T.LightsNode["setupDirectLight"]>[2];
type Reflected = Parameters<T.LightingModel["direct"]>[0]["reflectedLight"];

// Average the isotropic GGX distribution over a disk in projected half-vector
// space. Return the ratio to the point-light distribution so the original
// Fresnel, visibility, attenuation and diffuse terms stay intact. The camera
// and the ray shaders share this function. Reflections floor alpha at 0.035,
// so below a roughness of about 0.19 their highlights are wider.
export const diskWGSL = /* wgsl */ `
fn diskSpecularWeight(alpha: f32, nh: f32, vh: f32, nv: f32, distance2: f32, radius: f32) -> f32 {
  if (radius <= 0.0 || alpha >= 1.0) { return 1.0; }
  let a = max(1e-8, alpha * alpha);
  // Tangent axes of the projected emitter, parallel and perpendicular
  // to the incidence plane. At grazing angles their ratio approaches V.H.
  let r2 = radius * radius;
  let axes = (1.0 - a) * r2 / max(r2 + 4.0 * distance2 * vec2f(1.0, vh*vh), vec2f(1e-12));
  let radial = (1.0 - a) * (1.0 - nh * nh);
  let parallel = nv - nh * vh;
  let x = min(radial, (1.0 - a) * parallel * parallel / max(1.0 - vh*vh, 1e-7));
  let offset = vec2f(x, radial - x);

  // The projected GGX integral reduces to a positive root k of
  // a/k + sum(offset / (k + axes)) = 1. Start with the circular
  // solution matching the footprint at k=a, exact on either axis.
  let weights = offset * (a + axes.yx);
  let b = dot(weights, axes) / max(weights.x + weights.y, 1e-30);
  let d = a + radial;
  let h = d - b;
  let root = sqrt(h*h + 4.0*a*b);
  var k = 0.5 * (h + root);
  if (h < 0.0) { k = 2.0*a*b / (root - h); }

  // One bounded Halley step on k - a - sum(offset * k / (k + axes)).
  let inv = 1.0 / (k + axes);
  let g = k * (1.0 - dot(offset, inv)) - a;
  let slope = offset * axes * inv * inv;
  let dg = 1.0 - slope.x - slope.y;
  k = clamp(k - g*dg / max(dg*dg - g*dot(slope,inv), 1e-16), a, d);

  let widths = k + axes;
  let ratio = k / widths;
  return d*d / (sqrt(widths.x * widths.y) * (a + dot(offset,ratio*ratio)));
}
`;
type Scalar = T.Node<"float">;
const diskWeight = wgslFn(diskWGSL) as unknown as
  (alpha: Scalar, nh: Scalar, vh: Scalar, nv: Scalar, distance2: Scalar, radius: Scalar) => Scalar;

// Nodes with equal hashes are shared. A light list must not stand in for
// the standard one it replaces.
class DiskLights extends T.LightsNode {
  fallback = 0;

  override getHash(builder: T.NodeBuilder) {
    return "disk-" + super.getHash(builder);
  }

  override setupDirectLight(builder: T.NodeBuilder, node: T.Node, data: Direct) {
    const { lightingModel } = builder.context as { lightingModel: T.PhysicalLightingModel };
    if (!(node instanceof T.AnalyticLightNode) || !localSource(node.light) ||
        lightingModel.constructor !== T.PhysicalLightingModel || lightingModel.anisotropy || lightingModel.retroreflection) {
      return super.setupDirectLight(builder, node, data);
    }

    const light = node.light;
    const radius = uniform(0).setGroup(renderGroup).onRenderUpdate(() => sourceRadius(light, this.fallback));
    addDisk(builder, data, node.getLightVector(builder) as T.Node<"vec3">, radius, node);
  }
}

// One light of a finite radius, for a standard lighting model.
function addDisk(builder: T.NodeBuilder, data: Direct, vector: T.Node<"vec3">, radius: Scalar, lightNode: T.Node) {
  const { lightingModel, reflectedLight } = builder.context as {
    lightingModel: T.PhysicalLightingModel;
    reflectedLight: Reflected;
  };
  const half = (data.lightDirection as T.Node<"vec3">).add(positionViewDirection).normalize();
  const weight = (width: Scalar, n: T.Node<"vec3">) => diskWeight(
    width.pow2(), n.dot(half).saturate(), positionViewDirection.dot(half).saturate(),
    n.dot(positionViewDirection), vector.dot(vector), radius);

  // Capture only this source's two specular contributions. Keep shared
  // accumulators on the original model and avoid mutating its light list.
  const coat = lightingModel.clearcoatSpecularDirect as T.Node<"vec3"> | null;
  const model: T.PhysicalLightingModel = coat ? Object.create(lightingModel) : lightingModel;
  const coatTerm = coat ? vec3(0).toVar() : null;
  if (coatTerm) model.clearcoatSpecularDirect = coatTerm;
  const directSpecular = vec3(0).toVar();
  model.direct({ ...data, lightNode, reflectedLight: { ...reflectedLight, directSpecular } }, builder);
  (reflectedLight.directSpecular as T.Node<"vec3">).addAssign(directSpecular.mul(weight(roughness, normalView)));
  if (coat && coatTerm) coat.addAssign(coatTerm.mul(weight(clearcoatRoughness, clearcoatNormalView)));
}

// A diagnostic view for the camera pass. Zero the standard direct
// accumulators after all sources (including area lights) have contributed,
// before indirect light and the layered BRDF are composed. Secondary
// lighting and the application's light list are independent of this view.
class HideDirectSpecular extends T.LightsNode {
  override getHash(builder: T.NodeBuilder) {
    return "hidden-" + super.getHash(builder);
  }

  override setupLights(builder: T.NodeBuilder, nodes: Parameters<T.LightsNode["setupLights"]>[1]) {
    super.setupLights(builder, nodes);
    const { lightingModel, reflectedLight } = builder.context as {
      lightingModel: T.PhysicalLightingModel;
      reflectedLight: Reflected;
    };
    if (lightingModel.constructor !== T.PhysicalLightingModel) return;
    (reflectedLight.directSpecular as T.Node<"vec3">).assign(vec3(0));
    (lightingModel.clearcoatSpecularDirect as T.Node<"vec3"> | null)?.assign(vec3(0));
    (lightingModel.sheenSpecularDirect as T.Node<"vec3"> | null)?.assign(vec3(0));
  }
}

// In a loop there is no light to name.
const NO_LIGHT = { light: {}, shadowNode: null } as unknown as T.Node;
function addPoint(builder: T.NodeBuilder, data: Direct) {
  const { lightingModel, reflectedLight } = builder.context as { lightingModel: T.LightingModel; reflectedLight: Reflected };
  lightingModel.direct({ ...data, lightNode: NO_LIGHT, reflectedLight }, builder);
}

// The camera's highlight settings. The radius is absent without finite lights.
export type DirectHighlights = {
  radius?: number;
  visible: boolean;
  /** Point and spot lights in one loop instead of a copy of the BRDF for each. */
  loop?: { of(list: T.LightsNode): LightLoop; shadow: TracedShadow; solid?: Solid };
  filter?: { filterMaterial(material: T.Material): void };
};

// Resolve the light graph of one material as its lighting starts. The light
// list stays shared with the other materials and cameras.
export function directLights(builder: Builder, lights: T.LightsNode, { radius, visible, loop, filter }: DirectHighlights) {
  const m = builder.material as T.MeshPhysicalNodeMaterial & T.MeshPhysicalMaterial;
  const model = (builder.context as { lightingModel?: T.LightingModel }).lightingModel;
  if (filter && model) {
    // The material has assigned its roughness. Adjust it before the model
    // derives the energy terms every lobe shares. Three makes one per build.
    const start = model.start;
    model.start = function (b: T.NodeBuilder) {
      filter.filterMaterial(m);
      start.call(this, b);
    };
  }
  if (!m.isMeshStandardMaterial || m.lightsNode || lights.constructor !== T.LightsNode) return lights;
  const proto = m.isMeshPhysicalMaterial ? T.MeshPhysicalNodeMaterial.prototype : T.MeshStandardNodeMaterial.prototype;
  if (m.isNodeMaterial && (m.setupLighting !== proto.setupLighting || m.setupLightingModel !== proto.setupLightingModel))
    return lights;
  const list = lights.getLights();
  if (!visible) return new HideDirectSpecular().setLights(list);
  if (loop && model?.constructor === T.PhysicalLightingModel && list.some(loops)) {
    const { anisotropy, retroreflection } = model as T.PhysicalLightingModel;
    const looped = new LoopedLights(), disk = radius !== undefined && !anisotropy && !retroreflection;
    looped.loop = loop.of(lights);
    looped.shadow = loop.shadow;
    looped.solid = loop.solid;
    looped.kind = disk ? "disk" : "";
    looped.add = (b, data, vector, size) => disk ? addDisk(b, data, vector, size, NO_LIGHT) : addPoint(b, data);
    return looped.setLights(list.filter(light => !loops(light)));
  }
  if (radius === undefined || !list.some(localSource)) return lights;
  const local = new DiskLights();
  local.fallback = radius;
  return local.setLights(list);
}
