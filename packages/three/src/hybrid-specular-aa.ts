import * as T from "three/webgpu";
import {
  clearcoatNormalView, clearcoatRoughness, normalView, normalViewGeometry, renderGroup, roughness, uniform, uv,
} from "three/tsl";
import { receiverSource } from "./hybrid-receiver.ts";

type Mapped = T.MeshPhysicalNodeMaterial & T.MeshPhysicalMaterial;
type SamplingBuilder = {
  shaderStage: string;
  material?: T.Material;
  context?: { getUV?: unknown; forceUVContext?: boolean; getTextureLevel?: unknown };
};

export function specularMap(material: T.Material, map: T.Texture) {
  const m = receiverSource(material) as Mapped;
  if (!m.isMeshStandardMaterial || m.transparent || m.contextNode || m.fragmentNode || m.lightsNode) return false;
  // A procedural normal may read its own map at several unrelated scales.
  if (map !== m.roughnessMap && map !== m.clearcoatRoughnessMap &&
      !(map === m.normalMap && !m.normalNode) &&
      !(map === m.clearcoatNormalMap && !m.clearcoatNormalNode)) return false;
  // Packed coverage, colour and authored texture coordinates must not
  // inherit a different sampling rate from the specular input.
  return map !== m.map && map !== m.alphaMap && map !== m.emissiveMap &&
    map.mapping === T.UVMapping && !map.isRenderTargetTexture &&
    (map.minFilter === T.LinearMipmapLinearFilter || map.minFilter === T.LinearMipmapNearestFilter);
}

// Pixel variance of the perturbed normal, excluding the geometric
// variation already accounted for by the material's roughness model.
function variance(n: T.Node<"vec3">, scale: T.Node<"vec2">) {
  const dx = n.dFdx().mul(scale.x);
  const dy = n.dFdy().mul(scale.y);
  return dx.dot(dx).add(dy.dot(dy));
}

function filterWidth(width: T.Node<"float">, n: T.Node<"vec3">, scale: T.Node<"vec2">) {
  // A uniform pixel footprint has variance 1/12 along each axis. Add
  // twice this variance to projected GGX width, bounding discontinuities.
  const delta = variance(n, scale).sub(variance(normalViewGeometry, scale)).max(0).div(6).min(0.16 * 0.16);
  const a2 = width.pow2().pow2();
  const margin = a2.oneMinus();
  // Project, broaden and unproject without dividing by zero at unit roughness.
  const adjusted = a2.add(margin.mul(delta)).div(margin.mul(delta).add(1));
  width.assign(adjusted.sqrt().sqrt().max(width));
}

// Both passes sample the same footprint. Changing the actual reconstruction
// input size only updates the render-group uniform.
export class SpecularAA {
  private readonly scale = uniform(new T.Vector2(1,1)).setGroup(renderGroup);

  begin(width: number, height: number, displayWidth: number, displayHeight: number) {
    const x = Math.min(1, width / displayWidth), y = Math.min(1, height / displayHeight);
    this.scale.value.set(x,y);
    return x < 1 || y < 1;
  }

  /** Whether an application's context leaves the place for it. */
  static fits(hooks: object) {
    return !("getUV" in hooks || "getTextureGradient" in hooks || "getTextureLevel" in hooks);
  }

  filterMaterial(material: T.Material) {
    const m = receiverSource(material) as Mapped;
    if (!m.isMeshStandardMaterial || m.transparent || m.fragmentNode || m.contextNode ||
        m.lightsNode || m.anisotropy || m.anisotropyNode) return;
    const proto = m.isMeshPhysicalMaterial ? T.MeshPhysicalNodeMaterial.prototype : T.MeshStandardNodeMaterial.prototype;
    if (m.isNodeMaterial && (m.setupVariants !== proto.setupVariants || m.setupLighting !== proto.setupLighting ||
        m.setupLightingModel !== proto.setupLightingModel || m.setupNormal !== proto.setupNormal)) return;
    if (!m.normalNode && (m.normalMap || m.bumpMap)) filterWidth(roughness, normalView, this.scale);
    if ((m.clearcoat || m.clearcoatNode) && m.clearcoatNormalMap && !m.clearcoatNormalNode)
      filterWidth(clearcoatRoughness, clearcoatNormalView, this.scale);
  }

  // TextureNode applies its UV matrix after this hook. It bypasses the
  // hook entirely for explicit UVs, bias, gradients and mip levels.
  readonly getTextureGradient = (node: T.TextureNode, builder: SamplingBuilder) => {
    // A nested context can override the default UV even when uvNode is null.
    const ctx = builder.context;
    if (ctx?.getUV || ctx?.forceUVContext || ctx?.getTextureLevel) return null;
    if (builder.shaderStage !== "fragment" || !builder.material || !specularMap(builder.material, node.value)) return null;
    const coord = uv(node.value.channel);
    return [coord.dFdx().mul(this.scale.x), coord.dFdy().mul(this.scale.y)];
  };
}
