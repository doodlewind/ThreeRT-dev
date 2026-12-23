// Pixi 3D materials as the engine's. The path tracer lights them itself, so what a material has for the raster
// lighting alone (light maps, occlusion strength) has no part in it.

import { type BaseMaterial3D, Material3D, PhongMaterial } from "@pixi/3d";
import type { Texture } from "pixi.js";
import { linearRgb } from "./color.ts";
import { note, type MaterialDesc, type PixiPathEngine } from "./engine.ts";
import { IDENTITY_UV, type TextureSync, type UvTransform } from "./textures.ts";

/**
 * A material that shows what Pixi draws, this frame: `animated` keeps the live view from blending the picture with the
 * ones before it. Parameters: the emission and the base colour, each with 1 in its last lane where the picture scales
 * it, and for either which of the picture's two textures has this frame's. The other still has the last one: the engine reads
 * a changed material as it was too, to measure what changed at a pixel, and that reading finds the picture as it was
 * (without it, an edge moving in the picture leaves lines behind it). Then how much more than it shows the picture
 * lights with (`PathOptions.pictureLight`), and 1 while the picture is one that Pixi draws again.
 */
export const LIVE_FUNCTION = {
  id: "pixi_live",
  code: `fn mf_pixi_live(i: MatIn, m: Material, base: MatOut) -> MatOut {
    var o = base;
    let glow = m.mp[0];
    let tint = m.mp[1];
    let more = m.mp[2];
    if glow.w > 0.5 { o.emissive = glow.rgb * msample_color(m, i, select(0u, 2u, more.x > 0.5), i.uv, exp2(i.uvd)).rgb * i.power * select(more.z, 1.0, i.near); }
    if tint.w > 0.5 { o.base = tint.rgb * msample_color(m, i, select(1u, 3u, more.y > 0.5), i.uv, exp2(i.uvd)).rgb; }
    o.animated = more.w > 0.5;
    return o;
}
`,
};

type Slots = Record<string, Texture | undefined>;

/** The part of a UV transform the engine has: scale and offset. */
export function uvOf(material: BaseMaterial3D): UvTransform {
  const m = material.uvTransform;
  if (!m) return IDENTITY_UV;
  if (Math.abs(m.b) > 1e-6 || Math.abs(m.c) > 1e-6) note("a rotated uvTransform is drawn without its rotation");
  return { scale: [m.a, m.d], offset: [m.tx, m.ty] };
}

/** The colour that `distance` in a medium leaves of white light (Pixi's Beer-Lambert: `color` at `at`). */
export function absorption(color: [number, number, number], at: number, distance: number): [number, number, number] {
  if (!(at < 1e9) || distance <= 0) return [1, 1, 1];
  return color.map((c) => Math.max(c, 1e-4) ** (distance / Math.max(at, 1e-6))) as [number, number, number];
}

export class MaterialSync {
  private readonly bound = new Map<BaseMaterial3D, { id: number; key: string; frame: number }>();
  /** See `PathOptions.pictureLight`. */
  pictureLight = 1;

  private frame = 0;
  private hasLive = false;

  private readonly engine: PixiPathEngine;
  private readonly textures: TextureSync;
  private readonly nextId: () => number;

  constructor(engine: PixiPathEngine, textures: TextureSync, nextId: () => number) {
    this.engine = engine;
    this.textures = textures;
    this.nextId = nextId;
  }

  begin(): void {
    this.frame++;
  }

  /** The engine's material for `material`, as it is this frame. */
  sync(material: BaseMaterial3D): number {
    let entry = this.bound.get(material);
    if (entry?.frame === this.frame) return entry.id;
    const desc = this.describe(material);
    const key = JSON.stringify(desc);
    if (!entry) {
      entry = { id: this.nextId(), key: "", frame: 0 };
      this.bound.set(material, entry);
    }
    entry.frame = this.frame;
    if (entry.key !== key) {
      entry.key = key;
      this.engine.material(entry.id, desc);
    }
    return entry.id;
  }

  private describe(material: BaseMaterial3D): MaterialDesc {
    const uv = uvOf(material);
    const slots = material.textures as Slots;
    const map = this.textures.sync(slots.baseColor, true, uv);
    const desc: MaterialDesc = {
      name: material.label ?? `material_${material.uid}`,
      color: linearRgb(material.baseColor),
      opacity: material.alpha,
      metalness: 0,
      roughness: 1,
      emissive: [0, 0, 0],
      emissiveIntensity: 1,
      doubleSided: material.doubleSided,
    };
    if (map && !map.live) desc.map = map.id;
    if (material.alphaMode === "mask") desc.alphaTest = material.alphaCutoff;
    if (material.alphaMode === "blend") desc.transparent = true;
    if (material.vertexColors) desc.vertexColors = true;
    if (!material.lit) desc.unlit = true;

    let glow: Texture | undefined;
    if (material instanceof Material3D) {
      this.physical(material, desc, slots, uv);
      glow = slots.emissive;
    } else if (material instanceof PhongMaterial) {
      // (The exponent of a Blinn-Phong highlight as wide as a GGX one.)
      desc.roughness = (2 / (Math.max(material.shininess, 0) + 2)) ** 0.25;
      this.normal(desc, slots, uv, material.normalScale);
      if (material.emissive) desc.emissive = linearRgb(material.emissive.color, material.emissive.strength);
      glow = slots.emissive;
    } else if (material.lit) {
      note(`${material.constructor.name} is drawn as a diffuse surface of its base colour`);
    }
    const emissive = this.textures.sync(glow, true, uv);
    if (emissive && !emissive.live) desc.emissiveMap = emissive.id;

    if (map?.live || emissive?.live) {
      if (!this.hasLive) {
        this.hasLive = true;
        this.engine.shader(LIVE_FUNCTION.id, LIVE_FUNCTION.code, "");
      }
      const shown = desc.unlit && map?.live;
      const glowing = shown ? map : emissive?.live ? emissive : map!;
      const tinting = !shown && map?.live ? map : glowing;
      const parts = shown ? [...desc.color, 1, 0, 0, 0, 0] : [...desc.emissive, emissive?.live ? 1 : 0, ...desc.color, map?.live ? 1 : 0];
      const changed = glowing.live!.changed || tinting.live!.changed;
      desc.shader = {
        id: LIVE_FUNCTION.id,
        params: [...parts, glowing.live!.at, tinting.live!.at, this.pictureLight, changed ? 1 : 0],
        textures: [glowing.live!.ids[0], tinting.live!.ids[0], glowing.live!.ids[1], tinting.live!.ids[1]],
      };
      if (shown) {
        // An unlit picture shows as it is, which to the path tracer is a surface that emits it and reflects nothing.
        desc.emissive = desc.color;
        desc.color = [0, 0, 0];
        delete desc.unlit;
      }
    }
    return desc;
  }

  private physical(material: Material3D, desc: MaterialDesc, slots: Slots, uv: UvTransform): void {
    desc.metalness = material.metallic;
    desc.roughness = material.roughness;
    desc.ior = material.ior;
    const surface = this.textures.sync(slots.metallicRoughness, false, uv);
    if (surface) desc.roughnessMap = desc.metalnessMap = surface.id;
    const occlusion = this.textures.sync(slots.occlusion, false, uv);
    if (occlusion) desc.aoMap = occlusion.id;
    this.normal(desc, slots, uv, material.normalScale);
    const { emissive, specular, transmission, clearcoat } = material;
    if (emissive) desc.emissive = linearRgb(emissive.color, emissive.strength);
    if (specular) desc.specularIntensity = specular.factor;
    if (clearcoat) {
      desc.clearcoat = clearcoat.factor;
      desc.clearcoatRoughness = clearcoat.roughness;
    }
    if (transmission) {
      desc.transmission = transmission.factor;
      const tint = absorption(linearRgb(transmission.attenuationColor), transmission.attenuationDistance, transmission.thickness);
      desc.color = desc.color.map((c, i) => c * tint[i]!) as typeof desc.color;
      // (glTF's volume: without a thickness the surface is a pane, not a solid.)
      if (transmission.thickness <= 0) desc.thinWalled = true;
      const map = this.textures.sync(slots.transmission, false, uv);
      if (map) desc.transmissionMap = map.id;
    }
    if (material.sheen) note("sheen is not traced");
    if (material.iridescence) note("iridescence is not traced");
    if (material.anisotropy) note("anisotropic highlights are drawn round");
  }

  private normal(desc: MaterialDesc, slots: Slots, uv: UvTransform, scale: number): void {
    const map = this.textures.sync(slots.normal, false, uv);
    if (!map) return;
    desc.normalMap = map.id;
    if (scale !== 1) desc.normalScale = [scale, scale];
  }
}
