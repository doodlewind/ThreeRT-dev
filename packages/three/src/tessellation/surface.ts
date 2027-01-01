// Surfaces from nodes: heights, colours and roughness written in TSL become the maps of an ordinary material, with the
// relief for the tessellation and normals that are those of the same heights.
import * as THREE from "three/webgpu";
import { float, screenUV, texture, uv, vec2, vec3, vec4 } from "three/tsl";
import type { TessellationSettings } from "./relief.ts";

export interface SurfaceNodes {
  /** Units of length over the lowest place, from 0 to `depth`. */
  height: THREE.Node<"float">;
  /** Linear. Default: a light grey. */
  color?: THREE.Node<"vec3">;
  /** Default 0.8. */
  roughness?: THREE.Node<"float"> | number;
  /** Finer slopes than the heights have, as a scan's normal map has them: x and y over z. */
  slope?: THREE.Node<"vec2">;
}
export interface SurfaceOptions {
  /** Texels to a side, a multiple of 64. Default 2048. */
  size?: number;
  /** Units of length in one repeat. Default 1. */
  width?: number;
  /** Units of length between the lowest and the highest place. Default 0.02. */
  depth?: number;
  /** The height that stays where the mesh is, as a share of the depth. Default 0: everything stands out of it. (Blender's
   *  Displacement node calls it the midlevel, and `depth` the scale.) */
  level?: number;
}
export interface SurfaceMaps { map: THREE.DataTexture; normalMap: THREE.DataTexture; roughnessMap: THREE.DataTexture; relief: Required<Pick<TessellationSettings, "map" | "scale" | "bias">> }

/** Draws the nodes once, over a square of uv from 0 to 1, and gives back maps that repeat if the nodes do. Give them to a
 *  material with `applySurface`, or one by one. */
export async function bakeSurface(renderer: THREE.WebGPURenderer, nodes: (uv: THREE.Node<"vec2">) => SurfaceNodes, options: SurfaceOptions = {}): Promise<SurfaceMaps> {
  const { size = 2048, width = 1, depth = 0.02, level = 0 } = options;
  // (Rows come back from the GPU in steps of 256 bytes.)
  if (!(size >= 64) || size % 64) throw new RangeError("Expected a size that is a multiple of 64");
  if (!(width > 0) || !(depth > 0)) throw new RangeError("Expected a width and a depth above zero");
  const at = uv() as unknown as THREE.Node<"vec2">, { height, color, roughness, slope } = nodes(at);
  const target = (type: THREE.TextureDataType) => {
    const t = new THREE.RenderTarget(size, size, { type, depthBuffer: false, magFilter: THREE.NearestFilter, minFilter: THREE.NearestFilter });
    t.texture.wrapS = t.texture.wrapT = THREE.RepeatWrapping;
    // Nothing to light, and no view for rays.
    t.texture.userData.threeRTMainView = false;
    return t;
  };
  const relief = target(THREE.HalfFloatType), look = target(THREE.UnsignedByteType), bent = target(THREE.UnsignedByteType);
  const materials: THREE.NodeMaterial[] = [], quad = new THREE.QuadMesh(new THREE.NodeMaterial());
  const before = { target: renderer.getRenderTarget(), mrt: renderer.getMRT(), toneMapping: renderer.toneMapping, space: renderer.outputColorSpace };
  const draw = (to: THREE.RenderTarget, fragment: THREE.Node) => {
    const m = new THREE.NodeMaterial();
    quad.material = m;
    m.fragmentNode = fragment as THREE.Node<"vec4">;
    m.depthTest = m.depthWrite = false;
    materials.push(m);
    renderer.setRenderTarget(to);
    quad.render(renderer);
  };
  const shown = height.div(depth).clamp(0, 1);
  try {
    renderer.setMRT(null);
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    draw(relief, vec4(shown, (typeof roughness === "object" ? roughness : float(roughness ?? 0.8)).clamp(0, 1), 0, 1));
    const rgb = vec3(color ?? vec3(0.6)).clamp(0, 1);
    draw(look, vec4(rgb.lessThanEqual(0.0031308).select(rgb.mul(12.92), rgb.pow(1 / 2.4).mul(1.055).sub(0.055)), 1));
    const texel = 1 / size, high = (x: number, y: number) => texture(relief.texture, screenUV.add(vec2(x * texel, y * texel))).x;
    // (`QuadMesh` has v run down the screen, so the first row is that of v = 0, as a map has it.)
    const fall = vec2(high(-1, 0).sub(high(1, 0)), high(0, -1).sub(high(0, 1))).mul(depth * size / width / 2).add((slope ?? vec2(0)));
    draw(bent, vec4(vec3(fall, 1).normalize().mul(0.5).add(0.5), 1));
  } finally {
    renderer.setRenderTarget(before.target);
    renderer.setMRT(before.mrt);
    renderer.toneMapping = before.toneMapping;
    renderer.outputColorSpace = before.space;
  }
  const read = async (t: THREE.RenderTarget) => await renderer.readRenderTargetPixelsAsync(t, 0, 0, size, size);
  const [r, l, b] = await Promise.all([read(relief), read(look), read(bent)]) as [Uint16Array, Uint8Array, Uint8Array];
  for (const t of [relief, look, bent]) t.dispose();
  for (const m of materials) m.dispose();

  const heights = new Uint16Array(size * size), rough = new Uint8Array(size * size * 4);
  for (let k = 0; k < size * size; k++) {
    heights[k] = r[k * 4];
    rough[k * 4 + 1] = Math.round(THREE.DataUtils.fromHalfFloat(r[k * 4 + 1]) * 255);
    rough[k * 4 + 3] = 255;
  }
  const map = (data: Uint8Array | Uint16Array, format: THREE.PixelFormat, type: THREE.TextureDataType, space: string = THREE.NoColorSpace) => {
    const t = new THREE.DataTexture(data as Uint8Array<ArrayBuffer>, size, size, format, type);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 16;
    t.colorSpace = space;
    t.needsUpdate = true;
    return t;
  };
  return {
    map: map(l, THREE.RGBAFormat, THREE.UnsignedByteType, THREE.SRGBColorSpace),
    normalMap: map(b, THREE.RGBAFormat, THREE.UnsignedByteType),
    roughnessMap: map(rough, THREE.RGBAFormat, THREE.UnsignedByteType),
    relief: { map: map(heights, THREE.RedFormat, THREE.HalfFloatType), scale: depth, bias: -level * depth },
  };
}

/** Gives a material the maps of a surface, and the relief to the tessellation. */
export function applySurface<M extends THREE.MeshStandardMaterial | THREE.MeshStandardNodeMaterial>(material: M, { map, normalMap, roughnessMap, relief }: SurfaceMaps): M {
  Object.assign(material, { map, normalMap, roughnessMap, roughness: 1 });
  material.userData.threeRTTessellation = { ...relief };
  material.needsUpdate = true;
  return material;
}
