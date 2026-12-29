import type { RayPlan } from "../shared/signals.ts";

/** How a frame gets to the display. It is settled before the scene is gathered,
 * and every stage of the frame follows the same one. */
export interface FramePlan {
  /** Offset of the view, in input pixels. */
  readonly jitter: readonly [number, number];
  readonly rays: RayPlan;
  /** Only the input size changes, so the last frame's surfaces and light carry over. */
  readonly resize: boolean;
  /** Levels of detail that the textures gain because the picture is enlarged. */
  readonly textureBias: number;
}

/** The scene is drawn into the caller's own target. */
export const directPlan = (rays: RayPlan): FramePlan => ({ jitter: [0, 0], rays, resize: false, textureBias: 0 });
