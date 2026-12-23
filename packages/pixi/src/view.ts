import { type Container3D, View3D, type View3DOptions } from "@pixi/3d";
import { type FrameSummary, hostEngine } from "./engine.ts";
import type { PathOptions } from "./scene.ts";

export interface PathTracedView3DOptions<TRoot extends Container3D = Container3D> extends View3DOptions<TRoot> {
  /** A lens, air and the engine's own settings: what the raster renderer has no place for. */
  path?: PathOptions;
  /** See {@link PathTracedView3D.split}. @default 0 */
  split?: number;
}

/**
 * A `View3D` whose scene ThreeRT path-traces: the same scene graph, camera, lights and materials, in the same place on
 * the stage. Light from every lamp, emissive surface and `RenderTexture` bounces, refracts and casts shadows.
 *
 * Where there is no path tracer (a browser), the view is drawn as a `View3D` is.
 *
 * ```ts
 * const view = new PathTracedView3D({ autoResize: true, toneMapping: "aces" });
 * app.stage.addChild(view, hud);
 * ```
 */
export class PathTracedView3D<TRoot extends Container3D = Container3D> extends View3D<TRoot> {
  override readonly renderPipeId: string = "pathTracedView3d";

  /** What the path tracer takes beside the view; read every frame. */
  path: PathOptions;

  /** The last frame's numbers; null before the first, and where nothing is traced. */
  stats: FrameSummary | null = null;

  private _split = 0;

  constructor(options: PathTracedView3DOptions<TRoot> = {}) {
    const { path, split, ...rest } = options;
    super(rest as View3DOptions<TRoot>);
    this.path = path ?? {};
    this.split = split ?? 0;
  }

  /** Whether this host has a path tracer on Pixi's device. */
  static get supported(): boolean {
    return hostEngine() !== null;
  }

  /**
   * How much of the view's width, from its left, is Pixi's own raster picture of the same scene, for comparing the
   * two: 0 traces it all, 1 none of it.
   */
  get split(): number {
    return this._split;
  }

  set split(value: number) {
    if (this._split === value) return;
    this._split = value;
    this.onViewUpdate();
  }
}
