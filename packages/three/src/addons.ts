// ThreeRT path-tracing addons for vanilla Three.js scenes:
//   - `PMREMGenerator`: zero-overhead passthrough for `fromEquirectangular(hdr)` + analytical raycast baker for
//     `fromScene(new RoomEnvironment())`, so standard Three.js studio lighting setups work unmodified.
//   - `ThreeRTSkyAtmosphere`: physical Earth atmosphere (`THREE.Object3D` node) linked to a `THREE.DirectionalLight`.
//   - `ThreeRTVolume`: bounded participating medium (`THREE.Object3D` node: clouds, smoke, god-rays).
//   - `ThreeRTMaterialFunction` & `attachMaterialFunction`: custom WGSL BSDF surface shaders on `THREE.Material`.

import * as THREE from "three";
import type { Vec3 } from "./types.ts";

export const EQUIRECT_SOURCE_KEY = "__threertEquirectSource";
export const MATERIAL_SHADER_KEY = "__threertShader";

/**
 * Path-tracing compatible `PMREMGenerator` replacement for Three.js.
 *
 * - `fromEquirectangular(tex)` returns a `WebGLRenderTarget` whose `.texture` points back to `tex`,
 *   allowing `PathTracedRenderer` to feed the full-resolution equirectangular HDRI directly into the path tracer's
 *   multiple-importance-sampled (MIS) sky table without pre-convolving or clamping it.
 * - `fromScene(envScene)` (e.g. `new RoomEnvironment()`) analytically raycasts `envScene`'s meshes and lights into
 *   a linear HDR `FloatType` equirectangular `DataTexture`, giving authentic studio softbox reflections and GI.
 */
export class PMREMGenerator {
  constructor(_renderer?: unknown) {}

  compileEquirectangularShader(): void {}
  compileCubemapShader(): void {}

  fromEquirectangular(equirectangular: THREE.Texture): THREE.WebGLRenderTarget {
    const rt = new THREE.WebGLRenderTarget(16, 16);
    rt.texture.name = equirectangular.name || "pmrem_equirect";
    rt.texture.mapping = THREE.EquirectangularReflectionMapping;
    rt.texture.userData[EQUIRECT_SOURCE_KEY] = equirectangular;
    return rt;
  }

  fromScene(
    scene: THREE.Scene | THREE.Object3D,
    _sigma = 0,
    near = 0.1,
    far = 100,
    options: { size?: number; position?: THREE.Vector3 } = {},
  ): THREE.WebGLRenderTarget {
    const height = Math.max(32, Math.min(256, options.size ?? 128));
    const width = height * 2;
    const origin = options.position ? options.position.clone() : new THREE.Vector3(0, 0, 0);

    scene.updateMatrixWorld(true);

    interface BoxPanel {
      invMatrix: THREE.Matrix4;
      halfExtents: THREE.Vector3;
      radiance: THREE.Color;
      isSolidWall: boolean;
    }

    const meshes: THREE.Mesh[] = [];
    const fastBoxes: BoxPanel[] = [];
    let allBoxes = true;
    const ambient = new THREE.Color(0, 0, 0);
    const pointLights: { pos: THREE.Vector3; color: THREE.Color; intensity: number; distance: number }[] = [];

    scene.traverseVisible((obj) => {
      if ((obj as THREE.AmbientLight).isAmbientLight) {
        const l = obj as THREE.AmbientLight;
        ambient.r += (l.color.r * l.intensity) / Math.PI;
        ambient.g += (l.color.g * l.intensity) / Math.PI;
        ambient.b += (l.color.b * l.intensity) / Math.PI;
      } else if ((obj as THREE.PointLight).isPointLight) {
        const l = obj as THREE.PointLight;
        const pos = new THREE.Vector3().setFromMatrixPosition(l.matrixWorld);
        pointLights.push({ pos, color: l.color.clone(), intensity: l.intensity, distance: l.distance });
      } else if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        meshes.push(mesh);
        const geo = mesh.geometry;
        const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
        const params = (geo as THREE.BoxGeometry).parameters;
        if (geo.type === "BoxGeometry" && params && mat) {
          const rad = meshPanelRadiance(mat);
          const side = mat.side;
          fastBoxes.push({
            invMatrix: mesh.matrixWorld.clone().invert(),
            halfExtents: new THREE.Vector3(
              (params.width ?? 1) * 0.5,
              (params.height ?? 1) * 0.5,
              (params.depth ?? 1) * 0.5,
            ),
            radiance: rad,
            isSolidWall: side === THREE.BackSide,
          });
        } else {
          allBoxes = false;
        }
      }
    });

    const data = new Float32Array(width * height * 4);
    const dir = new THREE.Vector3();
    const localOrig = new THREE.Vector3();
    const localDir = new THREE.Vector3();
    const hitWorld = new THREE.Vector3();
    const normalWorld = new THREE.Vector3();
    const normalMat = new THREE.Matrix3();
    const toLight = new THREE.Vector3();
    const raycaster = allBoxes ? null : new THREE.Raycaster();
    if (raycaster) {
      raycaster.near = near;
      raycaster.far = far;
    }

    let bg = new THREE.Color(0, 0, 0);
    if (scene instanceof THREE.Scene && scene.background instanceof THREE.Color) {
      bg = scene.background.clone();
    }

    for (let y = 0; y < height; y++) {
      // Top-down rows (`flipY = false`): row 0 is zenith (+Y), row height-1 is nadir (-Y).
      const theta = ((y + 0.5) / height) * Math.PI;
      const sinT = Math.sin(theta);
      const cosT = Math.cos(theta);
      for (let x = 0; x < width; x++) {
        // Three.js equirectUv: u = atan2(d.z, d.x) / (2*PI) + 0.5 -> phi = (u - 0.5) * 2*PI, d = (cos(phi)*sinT, cosT, sin(phi)*sinT)
        const phi = ((x + 0.5) / width - 0.5) * 2 * Math.PI;
        dir.set(Math.cos(phi) * sinT, cosT, Math.sin(phi) * sinT);

        let r = bg.r + ambient.r;
        let g = bg.g + ambient.g;
        let b = bg.b + ambient.b;

        if (allBoxes && fastBoxes.length > 0) {
          let bestT = far;
          let bestBox: BoxPanel | null = null;
          let bestLocalNormalAxis = 0;
          let bestLocalNormalSign = 1;
          for (let i = 0; i < fastBoxes.length; i++) {
            const box = fastBoxes[i]!;
            localOrig.copy(origin).applyMatrix4(box.invMatrix);
            localDir.copy(dir).transformDirection(box.invMatrix);
            const hit = intersectAabb(localOrig, localDir, box.halfExtents, box.isSolidWall, near, bestT);
            if (hit) {
              bestT = hit.t;
              bestBox = box;
              bestLocalNormalAxis = hit.axis;
              bestLocalNormalSign = hit.sign;
            }
          }
          if (bestBox) {
            r = bestBox.radiance.r;
            g = bestBox.radiance.g;
            b = bestBox.radiance.b;
            if (pointLights.length > 0 && bestBox.isSolidWall) {
              hitWorld.copy(origin).addScaledVector(dir, bestT);
              normalWorld.set(
                bestLocalNormalAxis === 0 ? bestLocalNormalSign : 0,
                bestLocalNormalAxis === 1 ? bestLocalNormalSign : 0,
                bestLocalNormalAxis === 2 ? bestLocalNormalSign : 0,
              );
              const worldMat = bestBox.invMatrix.clone().invert();
              normalMat.getNormalMatrix(worldMat);
              normalWorld.applyMatrix3(normalMat).normalize();
              for (const pl of pointLights) {
                toLight.copy(pl.pos).sub(hitWorld);
                const distSq = Math.max(toLight.lengthSq(), 1e-4);
                const dist = Math.sqrt(distSq);
                if (pl.distance > 0 && dist > pl.distance) continue;
                toLight.multiplyScalar(1 / dist);
                const ndotl = Math.max(0, normalWorld.dot(toLight));
                if (ndotl > 0) {
                  const att = pl.intensity / distSq;
                  r += (bestBox.radiance.r + 0.5) * (pl.color.r * att * ndotl) / Math.PI;
                  g += (bestBox.radiance.g + 0.5) * (pl.color.g * att * ndotl) / Math.PI;
                  b += (bestBox.radiance.b + 0.5) * (pl.color.b * att * ndotl) / Math.PI;
                }
              }
            }
          }
        } else if (raycaster && meshes.length > 0) {
          raycaster.set(origin, dir);
          const hits = raycaster.intersectObjects(meshes, false);
          if (hits.length > 0) {
            const h = hits[0]!;
            const m = h.object as THREE.Mesh;
            const mat = Array.isArray(m.material) ? m.material[0] : m.material;
            if (mat) {
              const rad = meshPanelRadiance(mat);
              r = rad.r;
              g = rad.g;
              b = rad.b;
            }
          }
        }

        const o = (y * width + x) * 4;
        data[o] = r;
        data[o + 1] = g;
        data[o + 2] = b;
        data[o + 3] = 1.0;
      }
    }

    const equirect = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
    equirect.mapping = THREE.EquirectangularReflectionMapping;
    equirect.colorSpace = THREE.LinearSRGBColorSpace;
    equirect.flipY = true;
    equirect.needsUpdate = true;
    return this.fromEquirectangular(equirect);
  }

  dispose(): void {}
}

function meshPanelRadiance(mat: THREE.Material): THREE.Color {
  if ((mat as THREE.MeshBasicMaterial).isMeshBasicMaterial) {
    return (mat as THREE.MeshBasicMaterial).color.clone();
  }
  const std = mat as THREE.MeshStandardMaterial;
  const out = new THREE.Color(0, 0, 0);
  if (std.emissive) {
    out.copy(std.emissive).multiplyScalar(std.emissiveIntensity ?? 1);
  }
  if (out.r === 0 && out.g === 0 && out.b === 0 && std.color) {
    out.copy(std.color).multiplyScalar(0.08);
  }
  return out;
}

function intersectAabb(
  orig: THREE.Vector3,
  dir: THREE.Vector3,
  half: THREE.Vector3,
  insideHitBackface: boolean,
  tMinBound: number,
  tMaxBound: number,
): { t: number; axis: number; sign: number } | null {
  let tmin = -Infinity;
  let tmax = Infinity;
  let enterAxis = 0;
  let enterSign = 1;
  let exitAxis = 0;
  let exitSign = -1;

  const oArr = [orig.x, orig.y, orig.z];
  const dArr = [dir.x, dir.y, dir.z];
  const hArr = [half.x, half.y, half.z];

  for (let a = 0; a < 3; a++) {
    const o = oArr[a]!;
    const d = dArr[a]!;
    const h = hArr[a]!;
    if (Math.abs(d) < 1e-8) {
      if (o < -h || o > h) return null;
      continue;
    }
    const inv = 1 / d;
    let t1 = (-h - o) * inv;
    let t2 = (h - o) * inv;
    let s1 = -1;
    let s2 = 1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      s1 = 1;
      s2 = -1;
    }
    if (t1 > tmin) {
      tmin = t1;
      enterAxis = a;
      enterSign = s1;
    }
    if (t2 < tmax) {
      tmax = t2;
      exitAxis = a;
      exitSign = s2;
    }
    if (tmin > tmax) return null;
  }

  if (insideHitBackface) {
    if (tmax >= tMinBound && tmax < tMaxBound) {
      // BackSide box (RoomEnvironment outer enclosure): inward-facing normal is opposite the exit face normal.
      return { t: tmax, axis: exitAxis, sign: -exitSign };
    }
    return null;
  }
  if (tmin >= tMinBound && tmin < tMaxBound) {
    return { t: tmin, axis: enterAxis, sign: enterSign };
  }
  return null;
}

export interface SkyAtmosphereOptions {
  /** Sun `THREE.DirectionalLight` driving atmospheric scattering and solar transmittance. */
  sun?: THREE.DirectionalLight | null;
  groundAlbedo?: THREE.ColorRepresentation;
  rayleighScale?: number;
  mieScale?: number;
  mieAnisotropy?: number;
  skyLightIntensity?: number;
  /** Set true when the sun moves interactively (time-of-day re-baking in place). */
  dynamic?: boolean;
  /** Night-sky uniform radiance in nits. */
  glow?: Vec3;
  /** Horizon light dome `[r, g, b, falloffElevationRad]`. */
  horizonGlow?: [number, number, number, number];
  /** Aerial perspective density multiplier (`0` = off). */
  aerial?: number;
  /** Viewer altitude in metres (planetary atmosphere mode). */
  altitude?: number;
}

/**
 * Physical Earth clear-sky & aerial-perspective atmosphere node for Three.js scenes
 * (Bruneton & Neyret 2008 / Hillaire 2020), evaluated natively by `PathTracedRenderer`.
 */
export class ThreeRTSkyAtmosphere extends THREE.Object3D {
  override readonly type: string = "ThreeRTSkyAtmosphere";
  readonly isThreeRTSkyAtmosphere = true as const;
  sun: THREE.DirectionalLight | null;
  groundAlbedo: THREE.Color;
  rayleighScale: number;
  mieScale: number;
  mieAnisotropy: number;
  skyLightIntensity: number;
  dynamic: boolean;
  glow: Vec3 | undefined;
  horizonGlow: [number, number, number, number] | undefined;
  aerial: number | undefined;
  altitude: number | undefined;

  constructor(options: SkyAtmosphereOptions = {}) {
    super();
    this.sun = options.sun ?? null;
    this.groundAlbedo = new THREE.Color(options.groundAlbedo ?? 0x404040);
    this.rayleighScale = options.rayleighScale ?? 1.0;
    this.mieScale = options.mieScale ?? 1.0;
    this.mieAnisotropy = options.mieAnisotropy ?? 0.8;
    this.skyLightIntensity = options.skyLightIntensity ?? 1.0;
    this.dynamic = options.dynamic ?? false;
    this.glow = options.glow;
    this.horizonGlow = options.horizonGlow;
    this.aerial = options.aerial;
    this.altitude = options.altitude;
  }
}

export interface VolumeOptions {
  shape?: "box" | "sphere";
  /** Unique WGSL volume function identifier (`fn vf_<id>`). */
  functionName?: string;
  /** WGSL body for `fn vf_<id>`, or omit for homogeneous constant volume. */
  wgsl?: string;
  helpers?: string;
  /** Up to 32 float parameters (`p0..p7` vec4s). For `homogeneous: true`, `[albedoR, albedoG, albedoB, extinction, emitR, emitG, emitB, ...]`. */
  params?: number[];
  /** Upper bound on extinction in `1/m` (`> 0`). */
  majorant?: number;
  /** Henyey-Greenstein phase anisotropy `g` in `(-1, 1)`. */
  anisotropy?: number;
  homogeneous?: boolean;
  animated?: boolean;
}

/**
 * Bounded participating medium (`box` or `sphere` in local `[-0.5, 0.5]^3` scaled by `object.scale`)
 * delta-tracked natively by `PathTracedRenderer`.
 */
export class ThreeRTVolume extends THREE.Object3D {
  override readonly type: string = "ThreeRTVolume";
  readonly isThreeRTVolume = true as const;
  shape: "box" | "sphere";
  functionName: string;
  wgsl: string;
  helpers: string;
  params: number[];
  majorant: number;
  anisotropy: number;
  homogeneous: boolean;
  animated: boolean;

  constructor(options: VolumeOptions = {}) {
    super();
    this.shape = options.shape ?? "box";
    this.functionName = options.functionName ?? "homogeneous_default";
    this.wgsl =
      options.wgsl ??
      "o.albedo = p[0].xyz; o.extinction = p[0].w; o.emission = p[1].xyz;";
    this.helpers = options.helpers ?? "";
    this.params = options.params ? [...options.params] : [0.85, 0.85, 0.85, 1.0, 0.0, 0.0, 0.0, 0.0];
    this.majorant = options.majorant ?? 1.0;
    this.anisotropy = options.anisotropy ?? 0.0;
    this.homogeneous = options.homogeneous ?? !options.wgsl;
    this.animated = options.animated ?? false;
  }
}

export interface MaterialFunctionSpec {
  /** Unique WGSL material function identifier (alphanumeric + `_`). */
  name: string;
  /** WGSL body modifying `s: Surface` at every ray hit (see `docs/MATERIAL_FUNCTIONS.md`). */
  code: string;
  /** Optional WGSL helper functions placed above `fn mf_<name>`. */
  helpers?: string;
  /** Up to 32 float uniforms (`8 × vec4<f32>`). */
  params?: number[];
  /** Up to 8 bound `THREE.Texture` slots. */
  textures?: (THREE.Texture | null)[];
}

export interface AttachedMaterialShader {
  name: string;
  code: string;
  helpers: string;
  params: number[];
  textures: (THREE.Texture | null)[];
}

/**
 * Attaches a ThreeRT WGSL `MaterialFunction` to any `THREE.Material` (`MeshStandardMaterial` / `MeshPhysicalMaterial`).
 * Standard Three.js renderers ignore `userData`, while `PathTracedRenderer` compiles and evaluates the WGSL at every ray hit.
 */
export function attachMaterialFunction<T extends THREE.Material>(material: T, spec: MaterialFunctionSpec): T {
  const params = new Array<number>(32).fill(0);
  if (spec.params) {
    for (let i = 0; i < Math.min(32, spec.params.length); i++) {
      params[i] = spec.params[i]!;
    }
  }
  const textures = new Array<THREE.Texture | null>(8).fill(null);
  if (spec.textures) {
    for (let i = 0; i < Math.min(8, spec.textures.length); i++) {
      textures[i] = spec.textures[i] ?? null;
    }
  }
  const attached: AttachedMaterialShader = {
    name: spec.name,
    code: spec.code,
    helpers: spec.helpers ?? "",
    params,
    textures,
  };
  material.userData[MATERIAL_SHADER_KEY] = attached;
  material.needsUpdate = true;
  return material;
}
