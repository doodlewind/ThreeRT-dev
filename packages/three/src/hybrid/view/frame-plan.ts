/** How a frame gets to the display. It is settled before the scene is gathered,
 * and every stage of the frame follows the same one. */
export interface FramePlan {
  /** Offset of the view, in input pixels. */
  readonly jitter: readonly [number, number];
  /** The display provider also denoises. It takes the light without a history of ours. */
  readonly joint: boolean;
  /** Only the input size changes, so the last frame's surfaces and light carry over. */
  readonly resize: boolean;
  /** Levels of detail that the textures gain because the picture is enlarged. */
  readonly textureBias: number;
}

/** The scene is drawn into the caller's own target. */
export const directPlan: FramePlan = Object.freeze({ jitter: [0, 0] as const, joint: false, resize: false, textureBias: 0 });
