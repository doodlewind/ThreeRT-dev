import * as T from "three/webgpu";

/** For a texture that materials read pixel by pixel. Were it filtered, three.js would bind a sampler with it that nothing
 * uses, and a material can have 16 in all. */
export function unfiltered<Texture extends T.Texture>(texture: Texture) {
  texture.magFilter = texture.minFilter = T.NearestFilter;
  texture.generateMipmaps = false;
  return texture;
}
