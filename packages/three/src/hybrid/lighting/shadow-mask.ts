import * as THREE from "three/webgpu";
import { int, ivec2, screenCoordinate, textureLoad, vec3 } from "three/tsl";
import type { Resources } from "../graph/graph.ts";
import type { ViewRecording } from "../view/recording.ts";
import { maskChannel } from "../view/shadow-channels.ts";

/** What the materials read of the mask in a view: whether it has more than one layer, and whether something tints it. */
export interface MaskUse { extraShadows: boolean; colored: boolean }

/** The shadows of the traced lights at every pixel, each in a channel with a history of its own. Where transparent
 * surfaces tint the light, there is also a layer with the color for each light. */
export class ShadowMask {
  /** Of the mask. They are only added: a history cannot go on without the ones it had, and lamps come and go. */
  layers = 1;
  readonly texture = new THREE.StorageArrayTexture(1, 1, 1);
  private readonly tints = new THREE.StorageArrayTexture(1, 1, 3);

  constructor() {
    this.texture.generateMipmaps = this.tints.generateMipmaps = false;
  }

  setSize(width: number, height: number, layers: number) {
    this.layers = Math.max(this.layers, layers);
    this.texture.setSize(width, height, this.layers);
  }

  /** The colors, as the rays write them, and as they are expanded to the size of the picture if the rays have a grid of
   * their own. */
  recordTints(view: ViewRecording, expands: boolean): { rays: Resources; expansion: Resources } {
    const { stats } = view, layers = Math.max(3, stats.lights);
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
  private tint(light: THREE.Node<"int">, energy: THREE.Node<"vec3">) {
    const rgb = textureLoad(this.tints, ivec2(screenCoordinate)).depth(light);
    const ratio = rgb.rgb.div(rgb.a.max(1 / 255));
    return rgb.a.greaterThan(0).select(ratio, vec3(1)).mul(energy);
  }

  /** How much of the light arrives, for lights that stay in the order of the material. */
  ofLight(i: number, { colored }: MaskUse): THREE.Node<"vec3"> {
    const channel = maskChannel(i), { r, g, b, a } = channel < 4 ? this.first : this.layer(int(channel >> 2));
    const energy = vec3([r, g, b, a][channel & 3]);
    return colored ? this.tint(int(i), energy) : energy;
  }

  /** The same for a light whose place is only known when the shader runs. */
  ofSlot(slot: THREE.Node<"int">, { extraShadows, colored }: MaskUse): THREE.Node<"vec3"> {
    // Even if a backend evaluates both branches, no texture or vector
    // load may use the unbound (-1) slot.
    const light = slot.lessThan(int(0)).select(int(0), slot);
    const channel = extraShadows ? light.lessThan(int(3)).select(light, light.add(int(1))) : light;
    const { r, g, b, a } = extraShadows ? this.layer(channel.shiftRight(int(2))) : this.first;
    const place = extraShadows ? channel.bitAnd(int(3)) : channel;
    const energy = vec3(place.equal(int(0)).select(r, place.equal(int(1)).select(g, extraShadows ? place.equal(int(2)).select(b, a) : b)));
    return colored ? this.tint(light, energy) : energy;
  }

  dispose() {
    this.texture.dispose();
    this.tints.dispose();
  }
}
