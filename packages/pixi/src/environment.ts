// What surrounds a view's scene: its environment and ambient lights as the sky, its background, its fog.

import type { Hemisphere, Light, View3D } from "@pixi/3d";
import { CubeTexture, type TextureSource } from "pixi.js";
import { linearRgb } from "./color.ts";
import { note, type EnvironmentDesc, type PixiPathEngine, type Vec3 } from "./engine.ts";
import { packPixels } from "./textures.ts";

const FACES = ["right", "left", "top", "bottom", "front", "back"] as const;
type Faces = Record<(typeof FACES)[number], { width: number; height: number; texels: Float32Array }>;

/** Where a direction meets a cube map: the face, and u and v on it (v down). */
export function cubeFace(x: number, y: number, z: number): [(typeof FACES)[number], number, number] {
  const [ax, ay, az] = [Math.abs(x), Math.abs(y), Math.abs(z)];
  const [face, sc, tc, ma] =
    ax >= ay && ax >= az
      ? x > 0 ? (["right", -z, -y, ax] as const) : (["left", z, -y, ax] as const)
      : ay >= az
        ? y > 0 ? (["top", x, z, ay] as const) : (["bottom", x, -z, ay] as const)
        : z > 0 ? (["front", x, -y, az] as const) : (["back", -x, -y, az] as const);
  return [face, (sc / ma + 1) / 2, (tc / ma + 1) / 2];
}

/** A cube map as the latitude-longitude picture the engine's sky takes: top row up, linear RGBA. */
export function equirect(faces: Faces, width: number): { width: number; height: number; texels: Float32Array } {
  const height = width >> 1;
  const texels = new Float32Array(width * height * 4);
  for (let row = 0; row < height; row++) {
    const theta = ((row + 0.5) / height) * Math.PI;
    for (let col = 0; col < width; col++) {
      // (three.js's equirectUv: u = atan2(z, x) / 2π + 1/2.)
      const phi = ((col + 0.5) / width - 0.5) * 2 * Math.PI;
      const [name, u, v] = cubeFace(Math.sin(theta) * Math.cos(phi), Math.cos(theta), Math.sin(theta) * Math.sin(phi));
      const face = faces[name];
      const at = (Math.min(face.height - 1, Math.floor(v * face.height)) * face.width + Math.min(face.width - 1, Math.floor(u * face.width))) * 4;
      texels.set(face.texels.subarray(at, at + 4), (row * width + col) * 4);
    }
  }
  return { width, height, texels };
}

function half(bits: number): number {
  const exponent = (bits >> 10) & 31, fraction = bits & 1023, sign = bits & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * fraction * 2 ** -24;
  return sign * (exponent === 31 ? 65504 : (1 + fraction / 1024) * 2 ** (exponent - 15));
}

function readFace(source: TextureSource): Faces["right"] | null {
  const [width, height] = [source.pixelWidth, source.pixelHeight];
  const resource: unknown = source.resource;
  let data: ArrayBufferView | null = ArrayBuffer.isView(resource) ? resource : null;
  let format: string = source.format;
  if (!data && resource) {
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [width, height];
    const context = canvas.getContext("2d");
    context?.drawImage(resource as CanvasImageSource, 0, 0);
    data = context?.getImageData(0, 0, width, height).data ?? null;
    format = "rgba8unorm";
  }
  const packed = data && packPixels(data, width, height, format);
  if (!packed) return null;
  const { bytes } = packed;
  const texels = new Float32Array(width * height * 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < texels.length; i++) {
    texels[i] = packed.format === "rgba8" ? (i % 4 === 3 ? 1 : (bytes[i]! / 255) ** 2.2) : packed.format === "rgba16f" ? half(view.getUint16(i * 2, true)) : view.getFloat32(i * 4, true);
  }
  return { width, height, texels };
}

const isHemisphere = (v: unknown): v is Hemisphere => typeof v === "object" && v !== null && "skyColor" in v && "groundColor" in v;

export class EnvironmentSync {
  private key = "";
  private readonly skies = new WeakMap<CubeTexture, number | null>();

  private readonly engine: PixiPathEngine;
  private readonly nextId: () => number;

  constructor(engine: PixiPathEngine, nextId: () => number) {
    this.engine = engine;
    this.nextId = nextId;
  }

  sync(view: View3D, lights: readonly Light[], haze: EnvironmentDesc["fog"] | undefined): void {
    const desc = this.describe(view, lights);
    if (haze) desc.fog = haze;
    const key = JSON.stringify(desc);
    if (key === this.key) return;
    this.key = key;
    this.engine.environment(desc);
  }

  private describe(view: View3D, lights: readonly Light[]): EnvironmentDesc {
    const ambient: Vec3 = [0, 0, 0];
    for (const light of lights) {
      if (light.type !== "ambient" || !light._worldVisible) continue;
      linearRgb(light.color, light.intensity).forEach((c, i) => (ambient[i]! += c));
    }
    const plus = (color: Vec3): Vec3 => color.map((c, i) => c + ambient[i]!) as Vec3;
    const environment = view.environment;
    const background = view.background;
    // The sky is seen where the background is the same as the environment, or another sky (its light stays the
    // environment's); a plain colour, or nothing, is drawn over it.
    const seen: Vec3 | undefined = background === null || background === undefined ? [0, 0, 0] : background instanceof CubeTexture || isHemisphere(background) ? undefined : linearRgb(background as never);
    const desc: EnvironmentDesc = { sky: { type: "color", color: ambient, intensity: 1, skyLightIntensity: 1 } };
    if (isHemisphere(environment)) {
      const k = environment.intensity ?? 1;
      const [zenith, ground] = [plus(linearRgb(environment.skyColor, k)), plus(linearRgb(environment.groundColor, k))];
      const horizon = zenith.map((c, i) => (c + ground[i]!) / 2) as Vec3;
      desc.sky = { type: "gradient", zenith, horizon, ground, intensity: 1, skyLightIntensity: 1 };
    } else if (environment) {
      const texture = this.sky(environment);
      if (texture !== null) desc.sky = { type: "hdri", texture, intensity: 1, rotation: 0, skyLightIntensity: 1 };
    }
    if (seen) desc.background = seen;
    if (view.fog) note("a view's fog is the raster renderer's; give `fog` to PathTracedView3D's `path` options for air that light scatters in");
    return desc;
  }

  private sky(cube: CubeTexture): number | null {
    let id = this.skies.get(cube);
    if (id !== undefined) return id;
    const sources = (cube.source as unknown as { faces?: Record<string, TextureSource> }).faces;
    const faces = sources && FACES.map((name) => [name, sources[name] ? readFace(sources[name]) : null] as const);
    if (faces?.every(([, face]) => face)) {
      const read = Object.fromEntries(faces) as unknown as Faces;
      const map = equirect(read, Math.min(2048, read.right.width * 4));
      id = this.nextId();
      const desc = { size: [map.width, map.height] as [number, number], format: "rgba32f" as const, srgb: false, wrap: true, repeat: [1, 1] as [number, number], offset: [0, 0] as [number, number] };
      this.engine.texture(id, desc, new Uint8Array(map.texels.buffer));
    } else {
      note("an environment cube without faces the CPU can read lights nothing in the traced picture");
      id = null;
    }
    this.skies.set(cube, id);
    return id;
  }
}
