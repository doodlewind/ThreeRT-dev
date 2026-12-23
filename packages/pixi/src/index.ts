// `@threert/pixi`: PixiJS 3D scenes, path-traced by ThreeRT.
//
//   import { PathTracedView3D } from "@threert/pixi";
//   const view = new PathTracedView3D({ autoResize: true });   // was: new View3D(...)

import { extensions } from "pixi.js";
import { PathTracedView3DPipe } from "./pipe.ts";

extensions.add(PathTracedView3DPipe);

export { PathTracedView3D, type PathTracedView3DOptions } from "./view.ts";
export type { PathOptions } from "./scene.ts";
export type { FrameSummary } from "./engine.ts";
