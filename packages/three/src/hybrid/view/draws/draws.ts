// How the meshes of a view are drawn. The camera draws them up to three times in a frame: their surfaces, the panes and the
// picture. For all three this is the one place that decides what of a mesh is drawn, and with which commands:
//
// - early.ts: what is new goes through the passes before it comes into the picture
// - copies.ts: only the copies of an instanced mesh that are in view
// - visible.ts, or covered.ts: only the triangles that a ray of the camera meets, or those that get a sample of the picture
// - retained-prepass.ts: the commands of the frame before, where nothing has changed
// - meshlet.ts: the batches of an application that has a pipeline for meshlets, in place of all of the above
//
// What a mesh is drawn with is not known here. The passes say it for each one.
import * as THREE from "three/webgpu";
import type { RenderGraph } from "../../graph/graph.ts";
import type { HybridStats } from "../../settings/options.ts";
import type { RayChunks } from "../../tables/rays/chunks.ts";
import type { MotionTable } from "../../tables/motion.ts";
import type { Draw, RayScene } from "../../../three-compat.ts";
import { choosers, type Choose } from "./calls.ts";
import { CopiesInView } from "./copies.ts";
import { CoveredTriangles } from "./covered.ts";
import { EarlyDraws, SpareTime } from "./early.ts";
import type { Shown, TriangleList } from "./list.ts";
import { GuidePipeline, MeshletTables, MeshletView, meshletPipeline, type Guide, type MeshletVelocity, type Select, type Slot } from "./meshlet.ts";
import { RetainedPrepass, rigidReceiver } from "./retained-prepass.ts";
import { VisibleTriangles } from "./visible.ts";

export type CameraPass = "surfaces" | "panes" | "picture";

export interface MeshDrawsSetup {
  rays: RayScene;
  chunks?: RayChunks;
  visibleTriangles?: boolean | "covered";
  /** The surfaces may be drawn with commands of the frame before. */
  retained: boolean;
  /** The picture shows a diagnostic, for which every mesh has its own draw. */
  diagnostic(): boolean;
  guide: Guide;
  select: Select;
}

export class MeshDraws {
  /** The list of triangles, if this view has one, and the same if whoever fills the ray scene has to know of it. */
  readonly list?: TriangleList;
  readonly visible?: VisibleTriangles;
  /** For the meshes that are not in the picture yet. */
  readonly spare = new SpareTime();
  private readonly early: Record<CameraPass, EarlyDraws>;
  private readonly copies: CopiesInView;
  private readonly retained?: RetainedPrepass;
  private readonly guides: GuidePipeline;
  private readonly tables = new MeshletTables();
  private readonly views = new WeakMap<THREE.StandardDrawingPipeline, MeshletView>();
  /** The batches of this frame and of the last one. */
  private batches?: MeshletView;
  private last?: MeshletView;
  private camera?: THREE.Camera;
  private readonly choosers?: Map<THREE.Camera, Choose>;
  private readonly renderer: THREE.WebGPURenderer;
  private readonly setup: MeshDrawsSetup;

  constructor(renderer: THREE.WebGPURenderer, device: GPUDevice, setup: MeshDrawsSetup) {
    const { spare } = this, { visibleTriangles, rays, chunks } = setup;
    this.renderer = renderer;
    this.setup = setup;
    this.early = { surfaces: new EarlyDraws(spare), panes: new EarlyDraws(spare), picture: new EarlyDraws(spare) };
    this.copies = new CopiesInView(renderer, device);
    this.guides = new GuidePipeline(setup.guide);
    if (setup.retained) this.retained = new RetainedPrepass(renderer);
    this.choosers = choosers(renderer);
    if (!this.choosers) return;
    if (visibleTriangles === "covered") this.list = new CoveredTriangles(renderer, device);
    else if (visibleTriangles) this.list = this.visible = new VisibleTriangles(device, rays, chunks);
  }

  /** The batches that the application's pipeline makes, if it makes some. */
  meshlets() {
    const pipeline = this.renderer.drawingPipeline;
    if (!meshletPipeline(pipeline) || this.setup.diagnostic()) return;
    let view = this.views.get(pipeline);
    if (!view) this.views.set(pipeline, view = new MeshletView(pipeline, this.guides, this.setup.select, this.tables));
    return view;
  }

  /** The batch that a draw of this frame stands for. */
  batch(object: THREE.Object3D): Slot | undefined { return this.batches?.batch(object); }
  get batched() { return !!this.batches; }
  /** The batches have left out an opaque mesh. */
  get mixed() { return this.batched && this.guides.mixed; }
  /** While a mesh is drawn that is not in the picture. */
  get outside() { return this.early.surfaces.drawing; }

  /** From here to `end` the camera draws what is recorded here. Whether the batches come from somewhere else than in the
   * last frame. */
  begin(scene: THREE.Scene, camera: THREE.Camera, motion?: MotionTable, velocity?: MeshletVelocity) {
    this.end();
    this.spare.begin();
    this.choosers?.set(this.camera = camera, this.choose);
    this.batches = this.meshlets()?.start(scene, camera, motion, velocity);
    const { batches, last } = this;
    this.last = batches;
    return batches !== last;
  }

  /** Says how many copies are asked. */
  recordCopies(graph: RenderGraph, camera: THREE.Camera) {
    return this.choosers && !this.batches ? this.copies.record(graph, camera) : 0;
  }

  /** Whether this frame has a list. */
  recordTriangles(graph: RenderGraph, camera: THREE.Camera, width: number, height: number, shown: Shown) {
    return !this.batches && !this.setup.diagnostic() && !!this.list?.record(graph, camera, width, height, shown);
  }

  private readonly choose: Choose = (ro, values, range, pass) => {
    if (ro.group) return;
    return (ro.object as THREE.InstancedMesh).isInstancedMesh ? this.copies.choose(ro, values, range, pass) : this.list?.choose(ro);
  };

  /** Draws the scene for one pass, which does what `draw` says for each mesh. `lead` comes before them all, and the result
   * tells whether it could. `moved`: the vertices can be elsewhere than the geometry and the matrices have them. */
  render(pass: CameraPass, scene: THREE.Scene, camera: THREE.Camera, draw: Draw, stats: HybridStats,
    { moved = false, lead }: { moved?: boolean; lead?: THREE.Mesh } = {}) {
    const { renderer, batches } = this, own = !!batches || this.setup.diagnostic();
    let retained: RetainedPrepass | undefined;
    if (pass === "surfaces") {
      this.guides.mixed = false;
      if (moved) this.copies.end();
      if (!own && !moved && !scene.overrideMaterial && !(camera as THREE.ArrayCamera).isArrayCamera) retained = this.retained;
      else this.retained?.clear();
    }
    if (batches && pass !== "panes") {
      const { drawingPipeline } = renderer;
      batches.seed = lead;
      try {
        renderer.drawingPipeline = batches;
        renderer.render(scene, camera);
      } finally {
        renderer.drawingPipeline = drawingPipeline;
      }
      return !!lead;
    }
    const submit = (draw: Draw) => {
      renderer.setRenderObjectFunction(draw);
      if (retained) retained.render(draw, stats, () => renderer.render(scene, camera), this.list);
      else renderer.render(scene, camera);
    };
    try {
      if (own) {
        submit(draw);
        return false;
      }
      const early = this.early[pass];
      early.render(renderer, scene, camera, draw, submit, lead);
      return early.led;
    } finally {
      renderer.setRenderObjectFunction(null);
    }
  }

  /** Draws a mesh for the surfaces with the commands of the frame before, or with new ones that the next frame can use.
   * False if it needs a draw of its own. `plain`: nothing about it is special to the caller. */
  repeat(object: THREE.Object3D, plain: boolean, scene: THREE.Scene, camera: THREE.Camera, geometry: THREE.BufferGeometry, material: THREE.Material,
    normal: THREE.Material, lights: Parameters<Draw>[6], clipping: Parameters<Draw>[7], id: Parameters<Draw>[8], motion?: MotionTable) {
    const { retained } = this;
    if (!retained?.active) return false;
    if (!plain || this.copies.has(object) || !rigidReceiver(object, geometry, material)) {
      retained.flush();
      return false;
    }
    retained.draw(object as THREE.Mesh, scene, camera, geometry, normal, lights, clipping, id, motion,
      camera === this.camera ? this.list?.drawn(object, geometry) : undefined);
    return true;
  }

  /** Draws the scene as three.js would, and the batches of the application with the poses that they had. */
  raster(scene: THREE.Scene, camera: THREE.Camera, velocity: MeshletVelocity) {
    const { renderer } = this, { drawingPipeline } = renderer;
    const batches = renderer.getRenderObjectFunction() ? undefined : this.meshlets()?.start(scene, camera, undefined, velocity, true);
    try {
      if (batches) renderer.drawingPipeline = this.batches = batches;
      renderer.render(scene, camera);
    } finally {
      if (batches) {
        batches.end();
        this.batches = undefined;
        renderer.drawingPipeline = drawingPipeline;
      }
    }
  }

  /** The view is drawn. */
  end() {
    const { camera, choosers } = this;
    if (camera && choosers?.get(camera) === this.choose) choosers.delete(camera);
    this.camera = undefined;
    this.copies.end();
    this.list?.end();
    this.batches?.end();
    this.batches = undefined;
  }

  /** The next frame uses nothing of the last one. */
  forget() {
    this.retained?.clear();
  }

  dispose() {
    this.end();
    this.last = undefined;
    this.forget();
    this.tables.dispose();
    this.list?.dispose();
    this.copies.dispose();
  }
}
