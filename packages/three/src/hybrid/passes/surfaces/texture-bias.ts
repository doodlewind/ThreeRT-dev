// The textures of a picture that will be enlarged.
import * as T from "three/webgpu";
import { renderGroup, uniform } from "three/tsl";
import { allowTextureBias, type GetTextureBias, type ReconstructionStatus } from "../../../three-compat.ts";

/** Levels of detail between the pixels of the input and the detail an upscaler can show: that of the display, and
 * some more, as it gathers several samples for a pixel. The built-in one keeps less of what lies beyond the display. */
export function displayBias({ method, input }: ReconstructionStatus, width: number, height: number) {
  return Math.log2(Math.min(input[0] / width, input[1] / height)) - (method === "temporal" ? 0.3 : 1);
}

/** Has every material read its textures at the detail of the display. The bias is a uniform of the frame, so that
 * another render size compiles nothing. The prepass and the camera pass share it: they must cut out the same leaves. */
export class TextureBias {
  private readonly levels = uniform(0).setGroup(renderGroup);

  constructor() {
    allowTextureBias();
  }

  begin(levels: number) {
    this.levels.value = levels;
  }

  readonly getTextureBias: GetTextureBias = (node, builder) => {
    const map = node.value as T.Texture & Partial<Record<"isCubeTexture" | "isData3DTexture" | "is3DTexture" | "isFramebufferTexture", boolean>>;
    if (map.isCubeTexture || map.isData3DTexture || map.is3DTexture) return null;
    // Shadow maps are not enlarged, and a copy of the view has the view's own pixels.
    if (map.isFramebufferTexture || (builder.material as { isShadowPassMaterial?: boolean } | null)?.isShadowPassMaterial) return null;
    if (builder.shaderStage !== "fragment" || !node.sampler || builder.isUnfilterable(map)) return null;
    return map.minFilter === T.LinearFilter || map.minFilter === T.NearestFilter ? null : this.levels;
  };
}
