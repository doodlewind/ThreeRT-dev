// Most meshes of a scene are rigid, opaque and the same as in the last frame. What rays and camera need of such a mesh is
// kept as a plan, together with everything of the mesh, its geometry and its material that the plan rests on.
import * as THREE from "three/webgpu";
import type { Sky } from "../shared/receiver.ts";
import { geometryIssue, hitMaterial, materialIssue, rayCutout, type Surface, transmits } from "./sections.ts";

/** What of the options a plan rests on. */
export interface PlanSettings {
  shadows: boolean;
  bounce: boolean;
  occlusion: boolean;
  traceReflections?: boolean;
}

export interface OpaquePlan<D> extends PlanSettings {
  geometry: THREE.BufferGeometry;
  material: Surface;
  /** The drawn material, where hits have one of their own. */
  shown: Surface;
  shownVer: number;
  shownSide: THREE.Side;
  pos: THREE.BufferAttribute;
  posCount: number;
  index: THREE.BufferAttribute | null;
  idxVer: number;
  idxCount: number;
  drStart: number;
  drCount: number;
  matVer: number;
  side: THREE.Side;
  roughness: number;
  metalness: number;
  clearcoat: number;
  map: THREE.Texture | null;
  roughnessMap: THREE.Texture | null;
  metalnessMap: THREE.Texture | null;
  normalMap: THREE.Texture | null;
  bumpMap: THREE.Texture | null;
  envMap: THREE.Texture | null;
  specularIntensityMap: THREE.Texture | null;
  specularColorMap: THREE.Texture | null;
  vertexColors: boolean;
  castShadow: boolean;
  receiveShadow: boolean;
  sky: Sky;
  /** `userData.threeRTTraced`. */
  traced: unknown;
  /** Met by rays without being drawn. */
  shadowOnly: boolean;
  /** The camera reads its surface for reflections. */
  reflectionSurface: boolean;
  draw: D;
}

/** A material that is only drawn: the checks of the cached plan that its hits' own material does not cover. */
function plainlyDrawn(m: Surface) {
  return m.visible && !m.transparent && m.depthWrite && m.depthTest && m.colorWrite && !m.stencilWrite && !m.polygonOffset &&
    m.blending === THREE.NormalBlending && !m.receivedShadowPositionNode && !m.castShadowNode &&
    !m.userData.threeRTComposite && !m.userData.threeRTDecal && m.onBeforeRender === THREE.Material.prototype.onBeforeRender;
}

/** The fast way through a steady frame. It checks every property of a geometry and a material that can be written, every flag
 * and every entry of `userData` that has a say, and gives a plan up at the first one that is different. */
export class OpaquePlans<D> {
  private plans = new WeakMap<THREE.Mesh, OpaquePlan<D>>();

  clear() { this.plans = new WeakMap(); }

  /** The plan of a mesh, unless any of what it rests on is not as it was. */
  find(o: THREE.Mesh, shadowOnly: boolean, settings: PlanSettings, sky: Sky): Readonly<OpaquePlan<D>> | undefined {
    const c = this.plans.get(o);
    if (c?.shadowOnly !== shadowOnly) return;
    const g = o.geometry;
    const shown = o.material as Surface;
    const m = hitMaterial(shown) as Surface;
    if (g !== c.geometry || shown !== c.shown || m !== c.material) return;
    if (shown !== m && (shown.version !== c.shownVer || shown.side !== c.shownSide || !plainlyDrawn(shown))) return;
    const { shadows, bounce, occlusion, traceReflections } = settings;
    if (
      c.shadows !== shadows ||
      c.bounce !== bounce ||
      c.occlusion !== occlusion ||
      c.traceReflections !== traceReflections
    ) return;
    if (
      g.drawRange.start !== c.drStart ||
      g.drawRange.count !== c.drCount ||
      g.getAttribute("position") !== c.pos ||
      !(c.pos.array instanceof Float32Array) ||
      c.pos.count !== c.posCount ||
      g.index !== c.index ||
      (c.index && (c.index.version !== c.idxVer || c.index.count !== c.idxCount || c.index.usage === THREE.DynamicDrawUsage)) ||
      g.morphAttributes.position?.length ||
      geometryIssue(o)
    )
      return;
    if (
      m.version !== c.matVer ||
      (m.isNodeMaterial && shown === m && !c.shadowOnly) ||
      materialIssue(m, bounce) ||
      rayCutout(m) ||
      transmits(m) ||
      m.colorNode ||
      m.fragmentNode ||
      m.opacityNode ||
      m.castShadowPositionNode ||
      !m.visible ||
      m.transparent ||
      !m.depthWrite ||
      !m.depthTest ||
      !m.colorWrite ||
      m.stencilWrite ||
      m.polygonOffset ||
      m.blending !== THREE.NormalBlending ||
      m.side !== c.side ||
      m.alphaMap ||
      m.roughness !== c.roughness ||
      m.metalness !== c.metalness ||
      m.clearcoat !== c.clearcoat ||
      m.map !== c.map ||
      m.roughnessMap !== c.roughnessMap ||
      m.metalnessMap !== c.metalnessMap ||
      m.normalMap !== c.normalMap ||
      m.bumpMap !== c.bumpMap ||
      m.envMap !== c.envMap ||
      m.specularIntensityMap !== c.specularIntensityMap ||
      m.specularColorMap !== c.specularColorMap ||
      m.vertexColors !== c.vertexColors ||
      m.userData.threeRTComposite === true ||
      m.userData.threeRTDecal ||
      m.onBeforeRender !== THREE.Material.prototype.onBeforeRender
    )
      return;
    if (
      o.castShadow !== c.castShadow ||
      o.receiveShadow !== c.receiveShadow ||
      o.userData.threeRTTraced !== c.traced ||
      o.userData.threeRTComposite === true ||
      o.userData.threeRTDecal ||
      o.onBeforeRender !== THREE.Object3D.prototype.onBeforeRender ||
      o.morphTargetInfluences?.length ||
      (o instanceof THREE.InstancedMesh && o.morphTexture) ||
      c.sky !== sky
    )
      return;
    return c;
  }

  /** Keeps what has been decided about a mesh with one opaque material in its own geometry, if every change of it shows. */
  keep(o: THREE.Mesh, material: THREE.Material, traced: THREE.Material, settings: PlanSettings, sky: Sky, shadowOnly: boolean,
      reflectionSurface: boolean, draw: D) {
    const m = traced as Surface, shown = material as Surface, { geometry: g } = o;
    const pos = g.getAttribute("position"), idx = g.index;
    if (
      // Nodes of a drawn material can call for the camera, which is known once they are compiled.
      (!m.isNodeMaterial || ((shadowOnly || shown !== m) && !m.colorNode && !m.opacityNode && !m.fragmentNode)) &&
      (shown === m || plainlyDrawn(shown)) &&
      m.onBeforeRender === THREE.Material.prototype.onBeforeRender &&
      !m.displacementMap &&
      !m.alphaMap &&
      pos instanceof THREE.BufferAttribute &&
      pos.array instanceof Float32Array &&
      !(pos instanceof THREE.StorageBufferAttribute) &&
      !(pos instanceof THREE.InstancedBufferAttribute) &&
      (!idx || idx.usage !== THREE.DynamicDrawUsage)
    ) this.plans.set(o, {
      shadows: settings.shadows, bounce: settings.bounce, occlusion: settings.occlusion, traceReflections: settings.traceReflections,
      traced: o.userData.threeRTTraced, shadowOnly, geometry: g, material: m, shown, shownVer: shown.version, shownSide: shown.side,
      pos, posCount: pos.count, index: idx, idxVer: idx?.version ?? 0, idxCount: idx?.count ?? 0,
      drStart: g.drawRange.start, drCount: g.drawRange.count, matVer: m.version, side: m.side,
      roughness: m.roughness, metalness: m.metalness, clearcoat: m.clearcoat,
      map: m.map, roughnessMap: m.roughnessMap, metalnessMap: m.metalnessMap, normalMap: m.normalMap, bumpMap: m.bumpMap, envMap: m.envMap,
      specularIntensityMap: m.specularIntensityMap, specularColorMap: m.specularColorMap, vertexColors: m.vertexColors,
      castShadow: o.castShadow, receiveShadow: o.receiveShadow, sky, reflectionSurface, draw,
    });
  }
}
