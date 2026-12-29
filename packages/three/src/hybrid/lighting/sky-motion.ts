import * as T from "three/webgpu";

/** Whether what is behind everything stays where it is in the world when the camera turns. A plain picture is fixed to the screen. */
export function skyTurns({ background, backgroundNode }: T.Scene, camera: T.Camera) {
  return camera instanceof T.PerspectiveCamera && !(camera instanceof T.ArrayCamera) &&
    (!!backgroundNode || !(background instanceof T.Texture && background.mapping === T.UVMapping));
}

export const skyMotionWGSL = /* wgsl */ `
fn skyVelocity(p: vec2i, size: vec2u) -> vec2f {
  let pixel = vec2f(p)+0.5;
  let point = worldFromDepth(params.worldFromClip,pixel/vec2f(size),1.0);
  // Remove the current camera origin before projection. A direction
  // (w = 0) also removes translation from the previous view transform.
  let direction = point.xyz - params.eye*point.w;
  let clip = params.previousClipFromWorld * vec4f(direction,0);
  if (clip.w <= 0.000001) { return vec2f(0); }
  let previous = (clip.xy/clip.w * vec2f(0.5,-0.5) + 0.5)*vec2f(size);
  return historyVelocity(previous-pixel);
}
`;
