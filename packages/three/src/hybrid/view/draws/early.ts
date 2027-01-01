// Three.js makes the shader, the buffers and the textures of an object when it first draws it, which can take longer than
// a frame has. Here every object goes through the passes of the camera as soon as it is in the scene, wherever it is.
import * as THREE from "three/webgpu";
import { LeadingDraw, listingPipeline, programKey, type Draw, type ListingPipeline } from "../../../three-compat.ts";
import { mutePrepassCallbacks } from "../../scene/callbacks.ts";

/** What a frame spends on objects that have come later, in milliseconds. */
const BUDGET = 2;

/** One shader can take ten times the budget. The next frames then wait until that is paid off. */
export class SpareTime {
  private debt = 0;
  /** Of this frame. */
  spent = 0;
  objects = 0;

  begin() {
    this.debt = Math.max(0, this.debt - BUDGET);
    this.spent = this.objects = 0;
  }

  get left() { return this.debt < BUDGET; }

  spend(milliseconds: number, owed: boolean) {
    this.spent += milliseconds;
    if (owed) this.debt += milliseconds;
  }
}

/** The range of an object outside the picture. The bounds that the game gives it can be wrong, and it must not show up
 * for a single frame. */
const nothing = Object.freeze({ start: 0, count: 0, materialIndex: 0 });

type Item = Parameters<THREE.StandardDrawingPipeline["pushRenderItem"]>;
type Project = Parameters<THREE.StandardDrawingPipeline["project"]>;
type Drawn = THREE.Object3D & { material?: THREE.Material | THREE.Material[]; geometry?: THREE.BufferGeometry; occlusionTest?: boolean };
/** What an object had when it went through. */
type Ready = { material: Drawn["material"]; geometry: Drawn["geometry"]; version: number; frame: number };

const versionOf = ({ material }: Drawn) =>
  Array.isArray(material) ? material.reduce((sum, m) => sum + (m?.version ?? 0), 0) : material?.version ?? 0;

/** Draws one pass of the camera. In the first frame of a scene it takes all objects along, later those that are new as
 * far as the time allows. */
export class EarlyDraws extends LeadingDraw {
  private readonly time: SpareTime;
  private readonly scenes = new WeakMap<THREE.Scene, { key: string; ready: WeakMap<THREE.Object3D, Ready> }>();
  private ready = new WeakMap<THREE.Object3D, Ready>();
  private camera?: THREE.Camera;
  private frame = 0;
  private first = false;
  private outside = false;
  /** The pipeline of the application, if shadow maps are to be drawn by it. */
  private shadows?: ListingPipeline;
  private context!: Parameters<THREE.StandardDrawingPipeline["begin"]>[1];
  /** While an object outside the picture is drawn. */
  drawing = false;

  constructor(time: SpareTime) {
    super();
    this.time = time;
  }

  /** Runs a render of the scene with this pipeline. `draw` is what the pass does for an object, and `lead` comes before
   * them all. */
  render(renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.Camera, draw: Draw, render: (draw: Draw) => void,
    lead?: THREE.Mesh) {
    const { drawingPipeline } = renderer;
    let state = this.scenes.get(scene), checked = false;
    this.first = !state;
    if (!state) this.scenes.set(scene, state = { key: "", ready: new WeakMap() });
    this.ready = state.ready;
    this.camera = camera;
    this.frame++;
    const hook: Draw = (object, s, c, geometry, material, group, lights, clipping, id) => {
      if (!checked) {
        checked = true;
        // Other lights, another sky or other effects need other shaders for everything.
        const key = programKey(renderer, scene, lights);
        if (state.key !== key && state.key) this.ready = state.ready = new WeakMap();
        state.key = key;
      }
      if (group !== nothing) {
        if (this.first) this.keep(object);
        return draw(object, s, c, geometry, material, group, lights, clipping, id);
      }
      if (!this.takes(object)) return;
      const restore = mutePrepassCallbacks(object), start = performance.now();
      this.drawing = true;
      try {
        draw(object, s, c, geometry, material, group, lights, clipping, id);
      } finally {
        this.drawing = false;
        restore?.();
        this.time.spend(performance.now() - start, !this.first);
      }
    };
    this.shadows = listingPipeline(drawingPipeline) ? drawingPipeline : undefined;
    this.shadows?.renew();
    try {
      renderer.drawingPipeline = this;
      this.begins(lead);
      render(hook);
    } finally {
      this.lead = undefined;
      renderer.drawingPipeline = drawingPipeline;
      this.camera = undefined;
    }
  }

  /** An object can have several draws. The first one decides for all of them. */
  private takes(object: Drawn) {
    if (this.ready.get(object)?.frame === this.frame) return true;
    if (!this.first && !this.time.left) return false;
    this.keep(object);
    this.time.objects++;
    return true;
  }

  private keep(object: Drawn) {
    this.ready.set(object, { material: object.material, geometry: object.geometry, version: versionOf(object), frame: this.frame });
  }

  private isReady(object: Drawn) {
    const known = this.ready.get(object);
    return !!known && known.material === object.material && known.geometry === object.geometry && known.version === versionOf(object);
  }

  override isCulled(object: Drawn, camera: THREE.Camera) {
    this.outside = false;
    if (!super.isCulled(object, camera)) return false;
    // A nested render has its own camera, and an occlusion query counts what is on the list.
    this.outside = camera === this.camera && !object.occlusionTest && !this.isReady(object);
    return !this.outside;
  }

  override begin(...[camera, context]: Parameters<THREE.StandardDrawingPipeline["begin"]>) {
    this.context = context;
    super.begin(camera, context);
  }

  // A shadow map is a render within the one of the picture, and no pass of the camera.
  override project(...[object, camera, order, list, clipping]: Project) {
    const { shadows } = this;
    if (!shadows || !(object as THREE.Scene).isScene || !clipping.shadowPass) return super.project(object, camera, order, list, clipping);
    shadows.begin(camera, this.context);
    shadows.project(object, camera, order, list, clipping);
  }

  // Behind all others, so that they keep their order.
  override pushRenderItem(...[list, object, geometry, material, order, z, group, clipping]: Item) {
    if (this.outside) super.pushRenderItem(list, object, geometry, material, order, Infinity, nothing, clipping);
    else super.pushRenderItem(list, object, geometry, material, order, z, group, clipping);
  }
}
