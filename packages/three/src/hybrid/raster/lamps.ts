// Many lamps with ray tracing off. three.js r188 writes the whole BRDF into a shader once for each point and spot light
// of the scene. The traced view has them in a loop (../lights/light-loop.ts), which needs what
// that view knows of the depth. Without it a hall with two hundred lamps took 2.6 s a frame on an Apple M5, and kept
// NVIDIA's compiler busy for minutes. There three.js's own clusters take over: only the lamps that reach a surface.
import { type Camera, type Light, Lighting, type Object3D, type WebGPURenderer } from "three/webgpu";
import { ClusteredLighting } from "three/addons/lighting/ClusteredLighting.js";
import ClusteredLightsNode from "three/addons/tsl/lighting/ClusteredLightsNode.js";

/** More than this many lamps go into clusters. Fewer are cheaper written out. */
const FEW = 16;
const MOST = 1024, TILE = 32, SLICES = 24, IN_ONE = 48;

const local = (o: Object3D) => "isPointLight" in o || "isSpotLight" in o;

/** What three.js keeps to itself. */
type Inside = { _isClusteredLight(light: Light): boolean; _updateLightsTexture(camera: Camera): void; clusteredLights: Light[] };
const inside = ClusteredLightsNode.prototype as unknown as Inside;

class Lamps extends ClusteredLightsNode {
  shadows = () => false;

  /** A lamp that is switched off is in no cluster: by day no surface asks for it. The programs stay the same. */
  _updateLightsTexture(camera: Camera) {
    const own = this as unknown as Inside, all = own.clusteredLights;
    own.clusteredLights = all.filter(light => light.intensity > 0);
    try { inside._updateLightsTexture.call(this, camera); }
    finally { own.clusteredLights = all; }
  }

  /** three.js leaves out lamps with shadows. Without shadow maps they are lamps like any other. */
  _isClusteredLight(light: Light): boolean {
    const own = inside._isClusteredLight;
    if (!light.castShadow || this.shadows()) return own.call(this, light);
    light.castShadow = false;
    try { return own.call(this, light); }
    finally { light.castShadow = true; }
  }
}

export class RasterLamps {
  private readonly many = new WeakSet<Object3D>();
  private readonly seen = new WeakSet<Object3D>();
  private readonly renderer: WebGPURenderer;
  private clusters?: ClusteredLighting;

  constructor(renderer: WebGPURenderer) { this.renderer = renderer; }

  /** Draws a scene with the lighting that suits its lamps, unless the page has chosen one itself. */
  draw<R>(scene: Object3D, draw: () => R): R {
    const { renderer } = this, own = renderer.lighting;
    if (own?.constructor !== Lighting || !this.crowded(scene, own)) return draw();
    renderer.lighting = this.clusters ??= this.make();
    try { return draw(); }
    finally { renderer.lighting = own; }
  }

  private crowded(scene: Object3D, own: Lighting) {
    if (this.many.has(scene)) return true;
    let n = 0;
    // The renderer collects the lights with every draw. Only before the first one do they have to be looked for.
    if (this.seen.has(scene)) n = own.getNode(scene as Parameters<Lighting["getNode"]>[0]).getLights().filter(local).length;
    else scene.traverseVisible(o => { if (local(o)) n++; });
    this.seen.add(scene);
    if (n > FEW) this.many.add(scene);
    return n > FEW;
  }

  private make() {
    const { renderer } = this, clusters = new ClusteredLighting(MOST, TILE, SLICES, IN_ONE);
    clusters.createNode = (lights = []) => {
      const node = new Lamps(MOST, TILE, SLICES, IN_ONE);
      node.shadows = () => renderer.shadowMap.enabled;
      return node.setLights(lights) as ClusteredLightsNode;
    };
    return clusters;
  }

}

const installed = new WeakMap<WebGPURenderer, RasterLamps>();
/** Draws the main view without rays, or begins to compile it. The clusters go with the renderer. */
export function drawLamps<R>(renderer: WebGPURenderer, scene: Object3D, draw: () => R): R {
  let lamps = installed.get(renderer);
  if (!lamps) installed.set(renderer, lamps = new RasterLamps(renderer));
  return lamps.draw(scene, draw);
}
