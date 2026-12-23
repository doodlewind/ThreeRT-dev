import { Color, type ColorSource } from "pixi.js";
import type { Vec3 } from "./engine.ts";

const scratch = new Color();

/** A colour as Pixi 3D lights with it: its channels to linear by its own power of 2.2 (`writeLinearRgb`). */
export function linearRgb(color: ColorSource, scale = 1): Vec3 {
  scratch.setValue(color);
  return [scratch.red ** 2.2 * scale, scratch.green ** 2.2 * scale, scratch.blue ** 2.2 * scale];
}
