// What the camera pass takes from the rays. Three draws the picture with its own materials, and this context of node
// overrides gives them the traced shadows, occlusion and indirect light in place of what Three would have computed.
import * as THREE from "three/webgpu";
import { ambientOcclusion, clearcoatRoughness, context, diffuseColor, Fn, float, int, ivec2, mix, normalWorld, normalWorldGeometry, output, roughness, screenCoordinate, textureLoad, uniform, vec3, vec4 } from "three/tsl";
import type { LightVolume } from "../lighting/light-volume.ts";
import type { VolumetricFog } from "../lighting/volumetric-fog.ts";
import type { RayGrid } from "../settings/options.ts";
import { directLights } from "../lights/highlights.ts";
import type { LightLoops } from "../lights/light-loop.ts";
import type { DirectLight, LightWriter } from "../lights/lights.ts";
import type { HitMedia } from "../materials/media.ts";
import type { MeshletVelocity } from "./meshlet.ts";
import { KeepLookup } from "./overrides.ts";
import { carriesMap, keepStrength, noteSky, ownStrength, sharesSky } from "./own-sky.ts";
import type { PaneReflections } from "./panes.ts";
import { gatheredRadiance, mapRadiance, ownsEnvironment, probesUnderCoat, reflectivePane, takesAirLight, tracedSky, type Sky } from "../view/receiver.ts";
import type { Surface } from "../scene/sections.ts";
import type { ShadowMask } from "../lighting/shadow-mask.ts";
import type { SkyTint } from "./sky-tint.ts";
import type { SpecularAA } from "./specular-aa.ts";
import type { TextureBias } from "./texture-bias.ts";
import { leanVaryings } from "./varyings.ts";
import type { VisibilityVariant } from "../view/program.ts";
import { shadowLightCapacity } from "../view/view.ts";
import { flow, mapSkips, skippableMap, type Builder, type Context, type LightingHooks, type SkipsMap } from "../../three-compat.ts";

export function acceptsLighting(material: THREE.Material) {
  return (
    !material.transparent &&
    !(material as THREE.MeshBasicMaterial).isMeshBasicMaterial &&
    !(material as THREE.MeshBasicNodeMaterial).isMeshBasicNodeMaterial
  );
}

/** Whether a draw needs shadow maps beside the traced shadows. */
export function separateShadows(object: THREE.Object3D, material: THREE.Material, receives: boolean) {
  return object.receiveShadow && (!receives || !acceptsLighting(material) || !!(material as Surface).lightsNode);
}

// Three resolves shadow overrides while building shaders. Cached draws skip it.
// Remember reads for the whole lifetime of the cached shaders, including
// frames when the affected mesh is hidden. Invalidate on either transition.
class ShadowContext {
  readonly node: Context;
  private enabled = false;
  private used = false;

  constructor(make: (rasterShadows: () => boolean) => Context) {
    this.node = make(() => {
      this.used = true;
      return this.enabled;
    });
  }

  update(enabled: boolean) {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (this.used) {
      this.node.needsUpdate = true;
      this.used = false;
    }
  }
}

// Selection can change with the camera even when the receiver is static.
// r188 refreshes only shared uniforms on otherwise unchanged draws.
const shadowSlot = () => uniform(-1, "int").setGroup(THREE.TSL.renderGroup);

type Overrides = NonNullable<LightingHooks["overrideNodes"]>;

/** What a renderer has been set up with. */
export interface CameraLightingSetup {
  /** The shadows and the occlusion. */
  mask: ShadowMask;
  /** The diffuse and the specular light. */
  outputs: readonly THREE.Texture[];
  /** The light of the probes for the base under a clear coat. */
  gloss: THREE.Texture;
  fog?: VolumetricFog;
  panes?: PaneReflections;
  air?: LightVolume;
  skyTint: SkyTint;
  media: HitMedia;
  writer: LightWriter;
  loops?: LightLoops;
  /** Where the picture can be enlarged. */
  textures?: TextureBias;
  shadows: boolean;
  occlusion: boolean;
  stillOcclusion: boolean;
  diffuse: boolean;
  specular: boolean;
  /** Varyings that visible triangles do without. */
  lean: boolean;
  /** From this roughness on there are no rays. */
  reflectionLimit?: THREE.Node<"float">;
  diffuseVisibility: THREE.Node<"float">;
  specularVisibility: THREE.Node<"float">;
  /** Whether the rays have light for a draw. */
  receives(object: THREE.Object3D, material: THREE.Material): boolean;
  /** Whether they know the clear coat of a draw. */
  seesCoat(object: THREE.Object3D, material: THREE.Material): boolean;
  batch(object: THREE.Object3D): ReturnType<Parameters<MeshletVelocity["install"]>[1]>;
}

/** What a frame brings with it. */
export interface CameraLightingFrame {
  /** The application's own context. */
  original: Context;
  /** The lights with a traced shadow, and all that can get one. */
  lights: readonly DirectLight[];
  candidates: readonly DirectLight[];
  variant: VisibilityVariant;
  grid: RayGrid;
  /** The rays of a surface with a clear coat are for the coat, and the probes light a rougher base. */
  coatsApart: boolean;
  /** Rays that miss see the environment. */
  environment: boolean;
  /** Glass can get its reflection from the rays, whether or not there is any now. */
  glass: boolean;
  /** The same for the light in the air. */
  air: boolean;
  /** One draw can hold surfaces with and without light from the rays. */
  mixed: boolean;
  meshlets: boolean;
  directSpecular: boolean;
  specularAA?: SpecularAA;
  velocity?: MeshletVelocity;
}

/** Raster shadow maps and application overrides bind each lamp in the graph.
 * Otherwise a uniform selects its layer, and lamps can trade places freely. */
export function routesShadows(original: Context) {
  return !flow(original).overrideNodes;
}

/** The two contexts of a kind of view. */
interface Kind {
  original: Context;
  key: string;
  traced: ShadowContext;
  raster: ShadowContext;
  slots?: ReturnType<typeof shadowSlot>[];
}

/** So many of them stay. Three makes new shaders for a new context, even if it says the same. */
const KINDS = 4;

/** What the draws of a view get. */
interface LightingState {
  kind?: Kind;
  lights: readonly DirectLight[];
  mixed: boolean;
  /** While the camera pass draws. */
  drawing: boolean;
}

export class CameraLighting {
  private readonly setup: CameraLightingSetup;
  /** The last one used comes first. */
  private readonly kinds: Kind[] = [];
  /** A compile puts its own here. */
  state: LightingState = CameraLighting.idle();

  static idle(): LightingState {
    return { lights: [], mixed: false, drawing: false };
  }

  constructor(setup: CameraLightingSetup) {
    this.setup = setup;
  }

  // A light with a layer needs no shadow map for the surfaces that read the layer.
  private readonly skipsMap: SkipsMap = (light, { object, material }) => {
    const { drawing, mixed, lights } = this.state;
    return drawing && !mixed && lights.includes(light as DirectLight) && !!object && !!material &&
      acceptsLighting(material) && this.setup.receives(object, material);
  };

  /** For surfaces that need the shadow maps. */
  get raster() {
    return this.state.kind!.raster.node;
  }

  /** The context for the frame. `rasterShadows` tells whether the application has shadow maps. */
  update(frame: CameraLightingFrame, rasterShadows: boolean) {
    const { original, variant, candidates } = frame, { state, kinds } = this;
    state.lights = frame.lights;
    state.mixed = frame.mixed;
    // Moving a car or switching on a lamp can change the set every frame.
    // Route visibility by uniform: a light without a layer, of which there are
    // some only beyond the capacity of a view, has its shadow map, or its base
    // colour if the application uses none.
    const routed = candidates.length > 0 && frame.lights.length > 0 && routesShadows(original);
    const lights = routed ? candidates : frame.lights;
    const poses = frame.velocity?.finish();
    const key = [
      original.version, frame.environment, this.setup.media.cameraCount, variant.volumetricFog, frame.glass, frame.grid.reflection, frame.air, variant.colored, variant.lightSlots,
      variant.interleavedGI, variant.screenProbes, frame.coatsApart, routed, !!poses, frame.meshlets, frame.mixed, !!frame.specularAA, frame.directSpecular, ...lights.map(light => light.id),
    ].join();
    const known = kinds.findIndex(kind => kind.original === original && kind.key === key);
    const kind = known < 0 ? { original, key, ...this.build(frame, this.setup.shadows ? lights.slice() : [], routed, !!poses) } : kinds[known];
    if (known) {
      if (known > 0) kinds.splice(known, 1);
      kinds.unshift(kind);
      kinds.length = Math.min(kinds.length, KINDS);
    }
    state.kind = kind;
    kind.slots?.forEach((slot, i) => { slot.value = frame.lights.indexOf(candidates[i]); });
    kind.traced.update(rasterShadows);
    kind.raster.update(rasterShadows);
    return kind.traced.node;
  }

  // Context sources in r188 supply incident light and its coverage.
  // Retain the material BRDF and any application-provided lighting.
  private build(frame: CameraLightingFrame, lights: readonly DirectLight[], routed: boolean, moves: boolean): Omit<Kind, "original" | "key"> {
    const { setup } = this, { variant } = frame, sparse = variant.interleavedGI;
    const hooks = flow(frame.original);
    const receiver = frame.mixed ? uniform(0).onObjectUpdate(({ object, material }) =>
      setup.receives(object!, material!) ? 1 : 0).greaterThan(0) : null;
    const accepts = (b: Builder) => acceptsLighting(b.material) && (!!receiver || setup.receives(b.object, b.material));
    const [diffuse, specular, gloss] = [...setup.outputs.slice(0, 2), setup.gloss].map(t => textureLoad(t, ivec2(screenCoordinate)));
    const traced = (b: Builder) => accepts(b) && !ownsEnvironment(b.material, skyOf(b, frame.environment));
    const surface = { receiver, accepts, traced, mask: setup.mask.first };

    const slots = routed ? lights.map(shadowSlot) : undefined;
    const shadows = this.shadowOverrides(frame, lights, surface, slots);
    const indirect = indirectLight(hooks, surface, frame.environment, variant.screenProbes, setup.reflectionLimit);
    const { diffuseVisibility, specularVisibility } = setup;
    const underCoat = (b: Builder) => frame.coatsApart && setup.seesCoat(b.object, b.material)
      ? mix(specular.rgb, gloss.rgb, probesUnderCoat).mul(specularVisibility) : undefined;
    const make = (rasterShadows: () => boolean) => {
      const overrides = shadows.create(hooks.overrideNodes as Overrides | undefined, rasterShadows);
      if (moves) frame.velocity!.install(overrides, object => setup.batch(object));
      return context({
        ...hooks,
        // To the bit where the G-buffer has them.
        invariant: true,
        ...((shadows.used || moves) && { overrideNodes: overrides }),
        ...(setup.textures && { getTextureBias: setup.textures.getTextureBias }),
        ...(setup.occlusion && !sparse && { ao: indirect.occlusion }),
        // For the light that a prepared scene has of its own (stillLit).
        ...(setup.stillOcclusion && { stillOpen: (b: Builder) => accepts(b) ? setup.mask.first.ab : undefined }),
        ...(setup.diffuse && !sparse && { indirectDiffuse: indirect.diffuse(diffuse.rgb.mul(diffuseVisibility)) }),
        ...(sparse && {
          indirectDiffuse: indirect.diffuse(diffuse.rgb.mul(diffuseVisibility, relief)),
          indirectSpecular: indirect.openGloss(diffuse.rgb),
        }),
        ...(setup.specular && { indirectSpecular: indirect.specular(specular.rgb.mul(specularVisibility), underCoat) }),
        getOutput: this.composition(frame, hooks.getOutput, merged =>
          shadows.used && merged !== overrides ? shadows.create(merged as Overrides, rasterShadows) : undefined),
      });
    };
    return { traced: new ShadowContext(make), raster: new ShadowContext(make), slots };
  }

  /** Puts the traced shadows in place of Three's, finds its lights a loop or a highlight of their own size, and gives
   * a pane its reflections. */
  private shadowOverrides(frame: CameraLightingFrame, lights: readonly DirectLight[], { accepts, traced, receiver }: Receivers, slots: Kind["slots"]) {
    const { mask, writer, loops, panes, air, fog, skyTint, diffuseVisibility, specularVisibility } = this.setup, { skipsMap } = this;
    const { variant, grid, specularAA: aa, directSpecular } = frame, sparse = variant.interleavedGI;
    const received = (b: Builder, factor: THREE.Node<"vec3">) => {
      const m = b.material as THREE.Material & { receivedShadowNode?: (v: THREE.Node<"vec3">) => THREE.Node<"vec3"> };
      return typeof m.receivedShadowNode === "function" ? vec3(m.receivedShadowNode(factor)) : factor;
    };
    const direct = { radius: writer.finiteLightSpecular ? writer.lampRadius : undefined, visible: directSpecular, filter: aa };
    // The light list of a material is where its lighting can change as a whole.
    const lists = !!aa || !directSpecular || !!loops || direct.radius !== undefined || frame.glass || frame.air || frame.environment || sparse || !!variant.lightSlots;
    const loop = loops && {
      of: (list: THREE.LightsNode) => loops.of(list),
      shadow: (b: Builder, slot: THREE.Node<"int">) => {
        if (!lights.length || !accepts(b)) return vec3(1);
        const energy = slot.lessThan(int(0)).select(vec3(1), received(b, mask.ofPlace(slot, variant)));
        return receiver ? receiver.select(energy, vec3(1)) : energy;
      },
      solid: (b: Builder) => !receiver && accepts(b),
    };
    const lean = this.setup.lean ? leanVaryings : undefined;
    // Then none of them is ever without a layer, and no material needs their shadow maps. Each one takes a sampler, and
    // on Metal a material has 16.
    const allTraced = lights.length <= shadowLightCapacity;

    // Shadow nodes are allocated lazily by Three. Resolve at build
    // time without mutating lights shared with other cameras.
    const create = (entries: Overrides | undefined, rasterShadows: () => boolean): Overrides => new class extends Map<THREE.Node, ((b: Builder) => THREE.Node) | null> {
      override get(node: THREE.Node) {
        const known = super.get(node);
        if (known !== undefined) return known;
        const resolve = lean?.get(node) ?? this.light(node) ?? this.shadow(node) ?? this.fog(node);
        if (resolve) this.set(node, resolve);
        return resolve;
      }

      private light(node: THREE.Node) {
        if (!lists || !(node instanceof THREE.LightsNode)) return;
        return (b: Builder): THREE.Node => {
          // All of it looks for one, because a change of its roughness makes no new shader.
          const sky = skyOf(b, frame.environment), carries = frame.environment && carriesMap(b.material);
          const pane = frame.glass && reflectivePane(b.material, sky), airy = frame.air && takesAirLight(b.material, sky);
          if (pane || airy) keepStrength(b, () => {
            if (pane) panes!.light(b, grid.reflection === 2, specularVisibility);
            // The last one comes first, so that a ray counts for more.
            if (airy) air!.light(b, diffuseVisibility, specularVisibility);
          });
          // Where Three's environment map still gives the gloss, it shows the sky the rays see.
          const solid = traced(b);
          if (frame.environment && (pane || airy || (solid && (sparse || carries)))) skyTint.apply(b, given(b, pane || airy ? null : receiver));
          if (carries && (pane || airy || solid)) noteSky(b);
          if (variant.lightSlots && b.object.receiveShadow) mask.readSlots(b);
          // Comparing a shadow map needs uniform control flow.
          const list = directLights(b, node, { ...direct, loop: loop && !rasterShadows() ? loop : undefined });
          // The new list is final. Looked up in its turn, it would change the same material once more.
          return new KeepLookup(list, entries => create(new Map(entries as Overrides).set(list, null), rasterShadows));
        };
      }

      // three.js mixes this color into every material that the fog hides.
      private fog(node: THREE.Node) {
        const { object, property } = node as THREE.Node & { object?: Partial<THREE.Fog & THREE.FogExp2>; property?: string };
        if (!variant.volumetricFog || property !== "color" || !(object?.isFog || object?.isFogExp2)) return;
        return () => fog!.inFront(object as THREE.Fog);
      }

      private shadow(node: THREE.Node) {
        const shadow = node as THREE.Node & { isShadowNode?: boolean; light: DirectLight };
        if (!shadow.isShadowNode) return;
        const i = lights.indexOf(shadow.light);
        return (b: Builder) => {
          // Asking makes the material depend on the application's switch.
          const fallback = () => rasterShadows() ? node as THREE.Node<"vec3"> : vec3(1);
          if (i < 0 || !accepts(b)) return fallback();
          const slot = slots?.[i];
          let energy = received(b, slot ? mask.ofPlace(slot, variant) : mask.ofLight(i, variant));
          if ((!slot || allTraced) && !receiver) return energy;
          const map = fallback();
          if (slot) {
            if (map === node) {
              mapSkips.add(skipsMap);
              skippableMap(node);
            }
            energy = slot.lessThan(int(0)).select(map, energy);
          }
          return receiver ? receiver.select(energy, map) : energy;
        };
      }
    }(entries);
    return { create, used: lights.length > 0 || lists || !!lean || variant.volumetricFog };
  }

  /** The last step of a material: what lies between the surface and the camera. */
  private composition({ variant }: CameraLightingFrame, own: ((input: THREE.Node<"vec4">, builder: Builder) => THREE.Node<"vec4">) | undefined,
    relookup: (merged: unknown) => Overrides | undefined) {
    const { media, fog } = this.setup;
    return (input: THREE.Node<"vec4">, builder: Builder) => {
      // A nested material context copies the map and loses lazy lookup.
      const merged = builder.context.overrideNodes;
      const lookup = merged && relookup(merged);
      if (lookup) builder.context.overrideNodes = lookup;
      const material = builder.material as THREE.MeshStandardMaterial & THREE.MeshStandardNodeMaterial;
      const { object, camera } = builder;
      let color = media.camera(input, object, material, camera);
      if (variant.volumetricFog) color = fog!.overSky(color, material);
      const result = own ? own(color, builder) : color;
      // Three resolves the shared output variable *before* getOutput.
      // With a custom outputNode, Three itself performs this write.
      if (builder.renderer.getMRT() && !material.outputNode && result !== input) output.assign(result);
      return result;
    };
  }

  dispose() {
    mapSkips.delete(this.skipsMap);
    this.kinds.length = 0;
    this.state = CameraLighting.idle();
  }
}

interface Receivers {
  /** Per draw, where one shader serves surfaces with and without light from the rays. */
  receiver: THREE.Node<"bool"> | null;
  accepts(b: Builder): boolean;
  /** Whether they supply the indirect light of a material too. */
  traced(b: Builder): boolean;
  /** The visibility of the first lights, and the share of the sky that is open. */
  mask: THREE.Node<"vec4">;
}

// The rays know the geometric normal. Outdoors the light comes from above: let a normal map lean into it.
const relief = normalWorld.y.sub(normalWorldGeometry.y).mul(0.6).add(1).clamp(0.4, 1.6);

/** What a crease leaves of the light, with what its walls throw to each other. Jimenez et al. 2016, "Practical Realtime
 * Strategies for Accurate Indirect Occlusion": the same fit that three.js uses for light that no ray has brought. */
function creased(open: THREE.Node<"float">, albedo: THREE.Node<"vec3">) {
  const a = albedo.mul(2.0404).sub(0.3324), b = albedo.mul(-4.7951).add(0.6417), c = albedo.mul(2.7552).add(0.6903);
  return a.mul(open).add(b).mul(open).add(c).mul(open).max(vec3(open));
}

/** The environment a shader can leave to the rays. Its own map can turn out to be the sky of the scene at each draw. */
function skyOf({ scene, material }: Builder, traced: boolean): Sky {
  return tracedSky(scene, traced) === "unseen" ? "unseen" : (traced && (material as Surface).envMap) || null;
}

/** Which draws have light from the rays. Null for all of them. */
function given(b: Builder, receiver: Receivers["receiver"]) {
  if (!carriesMap(b.material)) return receiver;
  return receiver ? receiver.and(sharesSky) : sharesSky;
}

/** Light from the rays for each lobe. Rays include all of its indirect light, so each has one source. Probes stand too
 * far apart to see what lies in a crease: the occlusion, from rays or from the material's own map, takes it from them.
 * Three keeps any receiver with an environment they can't see. */
function indirectLight(hooks: ReturnType<typeof flow>, { receiver, accepts, traced, mask }: Receivers, environment: boolean, probes: boolean, limit?: THREE.Node<"float">) {
  const source = <N extends "float" | "vec4">(node: (b: Builder) => THREE.Node<N>) => Fn(b => node(b as unknown as Builder))() as unknown as THREE.Node<N>;
  const ao = hooks.ao ?? float(1);
  return {
    occlusion: source<"float">(b => accepts(b) ? ao.mul(receiver ? receiver.select(mask.a, float(1)) : mask.a) : ao),
    diffuse: (rays: THREE.Node<"vec3">) => source<"vec4">(b => {
      const base = hooks.indirectDiffuse ?? vec4(0);
      if (!traced(b)) return base;
      const light = ownStrength(b, rays, "diffuse"), closed = probes && b.context.ambientOcclusion;
      const value = vec4(base.rgb.add(closed ? light.mul(creased(ambientOcclusion, diffuseColor.rgb)) : light), 1), where = given(b, receiver);
      return where ? where.select(value, base) : value;
    }),
    specular: (rays: THREE.Node<"vec3">, underCoat: (b: Builder) => THREE.Node<"vec3"> | undefined) => source<"vec4">(b => {
      if (traced(b)) {
        const where = given(b, receiver), gathered = gatheredRadiance(b as unknown as THREE.NodeBuilder);
        gathered.forEach((target, lobe) => {
          let light = ownStrength(b, (gathered.length > 1 && !lobe && underCoat(b)) || rays, lobe);
          // Before the rays end, so that no edge shows.
          if (limit) light = mix(light, hooks.softRadiance?.(b, target) ?? target, (lobe ? clearcoatRoughness : roughness).smoothstep(limit.mul(0.75), limit.mul(0.97)));
          target.assign(where ? where.select(light, target) : light);
        });
      }
      return hooks.indirectSpecular ?? vec4(0);
    }),
    // A gloss keeps the environment map where the interleaved rays saw the sky, and has the light of the surroundings
    // in place of the rest.
    openGloss: (surroundings: THREE.Node<"vec3">) => source<"vec4">(b => {
      if (environment && traced(b)) {
        const around = surroundings.div(Math.PI), where = given(b, receiver);
        mapRadiance(b as unknown as THREE.NodeBuilder, incoming => {
          const lit = mix(around, incoming, mask.a);
          return where ? where.select(lit, incoming) : lit;
        });
      }
      return hooks.indirectSpecular ?? vec4(0);
    }),
  };
}
