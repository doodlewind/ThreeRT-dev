import * as THREE from "three/webgpu";
import { int, ivec2, screenCoordinate, textureLoad, vec3 } from "three/tsl";
import type { Resources } from "./hybrid-graph.ts";
import type { ViewRecording } from "./hybrid-recording.ts";

/** The lights with a channel of their own in the mask. */
const CHANNELS = 3;

/** The shadows of the traced lights. The first three have a channel of the mask, with a history. A layer for each light
 * holds the color of what tinted its rays, and after the third light its whole visibility. */
export class ShadowColor {
  private readonly layers = new THREE.StorageArrayTexture(1, 1, CHANNELS);

  constructor() {
    this.layers.generateMipmaps = false;
  }

  /** What the rays write, and what expands it to the size of the picture if they have a grid of their own. */
  record(view: ViewRecording, expands: boolean): { rays: Resources; expansion: Resources } {
    const { stats } = view, layers = Math.max(CHANNELS, stats.lights);
    this.layers.setSize(view.width, view.height, layers);
    const chroma = view.import("shadow colour", this.layers);
    if (!expands) return { rays: { chroma }, expansion: { chroma } };
    const traced = view.graph.createTexture({
      name: "traced shadow colour", width: stats.rayWidth, height: stats.rayHeight, layers, format: "rgba8unorm",
    });
    return { rays: { chroma: traced }, expansion: { chroma, chromaIn: traced } };
  }

  private at(layer: THREE.Node<"int">) {
    return textureLoad(this.layers, ivec2(screenCoordinate)).depth(layer);
  }

  // Keep the temporal filter of each light's energy. Apply the color, which only has a spatial one, to that light alone.
  private tint(layer: THREE.Node<"int">, energy: THREE.Node<"vec3">) {
    const rgb = this.at(layer);
    const ratio = rgb.rgb.div(rgb.a.max(1 / 255));
    return rgb.a.greaterThan(0).select(ratio, vec3(1)).mul(energy);
  }

  /** How much of the light arrives, for lights that stay in the order of the material. */
  ofLight(i: number, mask: THREE.Node<"vec4">, colored: boolean): THREE.Node<"vec3"> {
    if (i >= CHANNELS) return this.at(int(i)).rgb;
    const energy = vec3([mask.r, mask.g, mask.b][i]);
    return colored ? this.tint(int(i), energy) : energy;
  }

  /** The same for a light whose place is only known when the shader runs. */
  ofSlot(slot: THREE.Node<"int">, mask: THREE.Node<"vec4">, colored: boolean): THREE.Node<"vec3"> {
    // Even if a backend evaluates both branches, no texture or vector
    // load may use the unbound (-1) slot or read beyond the RGB mask.
    const index = slot.lessThan(int(0)).select(int(0), slot);
    const energy = vec3(slot.equal(int(0)).select(mask.r, slot.equal(int(1)).select(mask.g, mask.b)));
    return colored ? index.lessThan(int(CHANNELS)).select(this.tint(index, energy), this.at(index).rgb) : energy;
  }

  dispose() {
    this.layers.dispose();
  }
}
