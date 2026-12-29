import * as THREE from "three/webgpu";
import { int, ivec2, screenCoordinate, textureLoad, vec3, wgslFn } from "three/tsl";
import type { Builder } from "../../../three-compat.ts";
import type { Resources } from "../../graph/graph.ts";
import type { ViewRecording } from "../../shared/recording.ts";
import { fixedLights, maskLayers, slotFormat, slotLookupWGSL } from "../../shared/shadow-channels.ts";

/** What the materials read of the mask in a view: how many slots a pixel has, and whether something tints the light. */
export interface MaskUse { lightSlots: number; colored: boolean }

const tinted = wgslFn(/* wgsl */ `
fn tintedShadow(energy: f32, color: vec4f) -> vec3f { return select(vec3f(1), color.rgb / max(color.a, 1.0 / 255.0), color.a > 0.0) * energy; }
`) as unknown as (energy: THREE.Node<"float">, color: THREE.Node<"vec4">) => THREE.Node<"vec3">;
const formats = { r32uint: THREE.RedIntegerFormat, rg32uint: THREE.RGIntegerFormat, rgba32uint: THREE.RGBAIntegerFormat };

/** The shadows of the traced lights at every pixel. Up to three lights have a channel each. With more of them every pixel
 * has slots for the lights that reach it, and a texture that says which ones. Where transparent surfaces tint the light,
 * there is also a layer with the color for each channel. */
export class ShadowMask {
  readonly texture = new THREE.StorageArrayTexture(1, 1, 1);
  private readonly lights = new THREE.StorageTexture(1, 1);
  private readonly tints = new THREE.StorageArrayTexture(1, 1, fixedLights);
  /** For so many lights at a pixel. */
  private readonly slots: number;
  private readonly slotOf: (lights: THREE.Node, light: THREE.Node<"int">) => THREE.Node<"int">;
  private readonly shadowIn: (shadows: THREE.Node, slot: THREE.Node<"int">) => THREE.Node<"float">;
  /** What a pixel has in its slots: the lights and their shadows. */
  private readonly here: readonly [THREE.Node, THREE.Node];
  private slotted = false;

  constructor(slots: number) {
    this.slots = slots;
    const { pack, find, read } = slotLookupWGSL(slots), packed = wgslFn(pack) as unknown as (...layers: THREE.Node[]) => THREE.Node<"uvec4">;
    this.slotOf = wgslFn(find) as unknown as typeof this.slotOf;
    this.shadowIn = wgslFn(read) as unknown as typeof this.shadowIn;
    const layers = Array.from({ length: maskLayers(slots) }, (_, i) => i ? this.layer(int(i)) : this.first);
    this.here = [textureLoad(this.lights, ivec2(screenCoordinate)).toVar(), packed(...layers).toVar()];
    this.texture.generateMipmaps = this.tints.generateMipmaps = this.lights.generateMipmaps = false;
    this.lights.format = formats[slotFormat(slots)];
    this.lights.type = THREE.UnsignedIntType;
    this.lights.magFilter = this.lights.minFilter = THREE.NearestFilter;
  }

  /** What a view with so many lights needs. Slots stay once there are some: lamps come and go, and a history cannot go on
   * in another layout. */
  slotsFor(lights: number) {
    return this.slotted || lights > Math.min(fixedLights, this.slots) ? this.slots : 0;
  }

  setSize(width: number, height: number, slots: number) {
    this.slotted ||= slots > 0;
    this.texture.setSize(width, height, maskLayers(slots || fixedLights));
    if (slots) this.lights.setSize(width, height, 1);
  }

  /** The lights in the slots, which a pass of the view finds. */
  recordSlots(view: ViewRecording) { return view.import("light slots", this.lights); }

  /** The colors, as the rays write them, and as they are expanded to the size of the picture if the rays have a grid of
   * their own. */
  recordTints(view: ViewRecording, expands: boolean): { rays: Resources; expansion: Resources } {
    const { stats } = view, layers = view.variant.lightSlots || fixedLights;
    this.tints.setSize(view.width, view.height, layers);
    const chroma = view.import("shadow colour", this.tints);
    if (!expands) return { rays: { chroma }, expansion: { chroma } };
    const traced = view.graph.createTexture({
      name: "traced shadow colour", width: stats.rayWidth, height: stats.rayHeight, layers, format: "rgba8unorm",
    });
    return { rays: { chroma: traced }, expansion: { chroma, chromaIn: traced } };
  }

  private layer(index: THREE.Node<"int">): THREE.Node<"vec4"> {
    return textureLoad(this.texture, ivec2(screenCoordinate)).depth(index);
  }

  /** The first lights and, in alpha, the share of the sky that is open. */
  readonly first = this.layer(int(0));

  // Keep the temporal filter of each light's energy. Apply the color, which only has a spatial one, to that light alone.
  private tint(slot: THREE.Node<"int">, energy: THREE.Node<"float">) {
    // Even if a backend evaluates both branches, no texture load may use
    // the slot of a light that has none (-1).
    return tinted(energy, textureLoad(this.tints, ivec2(screenCoordinate)).depth(slot.lessThan(int(0)).select(int(0), slot)));
  }

  /** Reads the slots of a pixel once, before the lighting of a material looks for each of its lights. */
  readSlots({ context }: Builder) {
    const model = context.lightingModel;
    if (!model) return;
    // Three makes one per build.
    const { start } = model;
    model.start = builder => {
      for (const value of this.here) value.toStack();
      start.call(model, builder);
    };
  }

  /** How much of a light arrives, for lights that stay in the order of the material. */
  ofLight(i: number, use: MaskUse): THREE.Node<"vec3"> {
    if (use.lightSlots) return this.ofPlace(int(i), use);
    const { r, g, b } = this.first, energy = [r, g, b][i];
    return use.colored ? this.tint(int(i), energy) : vec3(energy);
  }

  /** The same for a light whose place among the traced ones is only known when the shader runs. */
  ofPlace(place: THREE.Node<"int">, { lightSlots, colored }: MaskUse): THREE.Node<"vec3"> {
    if (!lightSlots) {
      const { r, g, b } = this.first, energy = place.lessThan(int(1)).select(r, place.equal(int(1)).select(g, b));
      return colored ? this.tint(place, energy) : vec3(energy);
    }
    const [lights, shadows] = this.here, slot = this.slotOf(lights, place).toVar(), energy = this.shadowIn(shadows, slot);
    // A pixel without the light is out of its reach, or has a slot for none but stronger ones.
    return slot.lessThan(int(0)).select(vec3(1), colored ? this.tint(slot, energy) : vec3(energy));
  }

  dispose() {
    this.texture.dispose();
    this.lights.dispose();
    this.tints.dispose();
  }
}
