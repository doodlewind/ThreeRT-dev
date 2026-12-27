/** The labels of the passes that trace at the receivers and light what their rays hit. Hits that need shading go
 * through the queue in between. */
export const rayPasses = ["shadows", "occlusion", "trace hits", "hit offsets", "group hits", "shade hits", "indirect light"];
