import * as T from "three/webgpu";

// Only these backgrounds follow a world-space direction. Plain textures
// use screen UVs, and a node can supply arbitrary coordinates or animation.
export function directionalSky(scene: T.Scene, camera: T.Camera) {
  const image = scene.background;
  if (!(image instanceof T.Texture) || scene.backgroundNode || scene.overrideMaterial ||
      scene.onBeforeRender !== T.Object3D.prototype.onBeforeRender ||
      scene.onAfterRender !== T.Object3D.prototype.onAfterRender ||
      !(camera instanceof T.PerspectiveCamera) || camera instanceof T.ArrayCamera ||
      camera.coordinateSystem !== T.WebGPUCoordinateSystem) return;
  const p = camera.projectionMatrix.elements;
  if (p[3] !== 0 || p[7] !== 0 || p[11] !== -1 || p[12] !== 0 || p[13] !== 0 || p[15] !== 0 ||
      !(p[0] > 0 && p[5] > 0 && p[14] < 0)) return;
  if (image.isRenderTargetTexture || image instanceof T.VideoTexture || image instanceof T.FramebufferTexture ||
      image instanceof T.CanvasTexture || image instanceof T.ExternalTexture) return;
  if (image instanceof T.CubeTexture || image.mapping === T.EquirectangularReflectionMapping ||
      image.mapping === T.EquirectangularRefractionMapping) return image;
}

// A missing prepass sample may also be an overlay, particle, glass or
// raster-only object. Require predictable depth coverage for the whole view.
export function skyOccluder(object: T.Object3D, material: T.Material) {
  const mesh = material as T.MeshPhysicalMaterial;
  return object instanceof T.Mesh && object.onBeforeRender === T.Object3D.prototype.onBeforeRender &&
    object.onAfterRender === T.Object3D.prototype.onAfterRender &&
    material.onBeforeRender === T.Material.prototype.onBeforeRender &&
    !material.transparent && material.depthTest && material.depthWrite && !material.alphaHash &&
    !material.alphaToCoverage && !material.alphaTest && !mesh.wireframe && !mesh.transmission &&
    !(material instanceof T.NodeMaterial);
}

export class SkyHistory {
  private image?: T.Texture;
  private sourceId = -1;
  private version = -1;
  private sourceVersion = -1;
  private mapping?: T.Texture["mapping"];
  private readonly rotation = new T.Euler();
  private blur = 0;
  private intensity = 0;

  update(scene: T.Scene, image?: T.Texture) {
    const previous = this.image;
    this.image = image;
    if (!image) return false;
    const stable = previous === image && this.version === image.version &&
      this.sourceId === image.source.id && this.sourceVersion === image.source.version &&
      this.mapping === image.mapping && this.rotation.equals(scene.backgroundRotation) &&
      this.blur === scene.backgroundBlurriness && this.intensity === scene.backgroundIntensity;
    this.version = image.version;
    this.sourceId = image.source.id;
    this.sourceVersion = image.source.version;
    this.mapping = image.mapping;
    this.rotation.copy(scene.backgroundRotation);
    this.blur = scene.backgroundBlurriness;
    this.intensity = scene.backgroundIntensity;
    return stable;
  }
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
