import type * as T from "three/webgpu";
import type { Handle, RenderGraph } from "../../graph/graph.ts";
import { Shader } from "../../graph/shader.ts";
import type { ViewParams } from "../../shared/view.ts";

/** Optional world-space colour profile of a single HDR environment. The
 * environment map itself can rotate without rotating this atmospheric
 * profile. All colour values are linear. No clocks or ephemerides here. */
export interface EnvironmentGradient {
  horizon: T.Color;
  falloff: number;
  forward?: T.Color;
  direction?: T.Vector3;
  exponent?: number;
}

function validColor(c?: T.Color) {
  return c?.isColor && Math.min(c.r,c.g,c.b)>=0 &&
    Number.isFinite(Math.fround(Math.max(c.r,c.g,c.b)));
}

export function writeGradient(params: ViewParams, scene: T.Scene, traced: boolean) {
  params.horizonFalloff = params.glowExponent = 0;
  const g=scene.userData.threeRTEnvironmentGradient as EnvironmentGradient | undefined;
  if (!traced || !g || !validColor(g.horizon) || !Number.isFinite(Math.fround(g.falloff)) || !(g.falloff>0)) return;
  g.horizon.toArray(params.horizonTint);
  params.horizonFalloff=g.falloff;
  const d=g.direction;
  const e=g.exponent ?? 8;
  if (!g.forward || !validColor(g.forward) || !d?.isVector3 || !(e>0) || !Number.isFinite(Math.fround(e))) return;
  const len=d.length();
  if (!Number.isFinite(len) || len<1e-9) return;
  g.forward.toArray(params.glowTint);
  params.glowExponent=e;
  params.glowDirection.set([d.x/len,d.y/len,d.z/len]);
}

export const gradientWGSL = /* wgsl */ `
fn skyMultiplier(d:vec3f) -> vec3f {
  let base = params.environmentTint;
  if (params.horizonFalloff<=0.0) { return base; }
  let sky = mix(base,params.horizonTint,exp(-abs(d.y)*params.horizonFalloff));
  if (params.glowExponent<=0.0) { return sky; }
  let angle=saturate(dot(d,params.glowDirection));
  return sky+params.glowTint*pow(angle,params.glowExponent);
}
`;

// Averages of the environment map, large enough for a cosine lobe and small
// enough that one ray's texel stands for its surroundings.
const SKY_WIDTH = 64, SKY_HEIGHT = 32;
const reduction = new Shader("ThreeRT sky", /* wgsl */ `
@group(0) var source: texture_2d<f32>;
@group(0) var target_: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2f(textureDimensions(source));
  var sum = vec3f(0);
  for (var y = 0u; y < 8u; y++) {
    for (var x = 0u; x < 8u; x++) {
      let uv = (vec2f(id.xy) + (vec2f(f32(x), f32(y)) + 0.5) / 8.0) / vec2f(${SKY_WIDTH}.0, ${SKY_HEIGHT}.0);
      sum += min(textureLoad(source, vec2i(uv * size), 0).rgb, vec3f(100.0));
    }
  }
  textureStore(target_, id.xy, vec4f(sum / 64.0, 1));
}
`);

export class SkyMap {
  private readonly device: GPUDevice;
  private source?: GPUTexture;
  private version = -1;
  private map?: GPUTexture;

  constructor(device: GPUDevice) { this.device = device; }

  /** An environment this can read: an equirectangular map. */
  static accepts(env: T.Texture | null | undefined, equirect: readonly number[]) {
    return !!env && !(env as T.CubeTexture).isCubeTexture && equirect.includes(env.mapping);
  }

  record(graph: RenderGraph, env: T.Texture, source: Handle<GPUTexture>) {
    const { device } = this;
    this.map ??= device.createTexture({
      label: "ThreeRT sky", size: [SKY_WIDTH, SKY_HEIGHT], format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const map = graph.import("sky", this.map);
    if (this.source === source.resource && this.version === env.version) return map;
    this.source = source.resource;
    this.version = env.version;
    graph.addDispatch(reduction.kernel("main"), { source, target_: map }, SKY_WIDTH / 8, SKY_HEIGHT / 8);
    return map;
  }

  dispose() {
    this.map?.destroy();
    this.map = this.source = undefined;
  }
}

/** What a direction sees in the map. */
export const skyMapWGSL = /* wgsl */ `
@group(0) var skyMap: texture_2d<f32>;
${gradientWGSL}
fn skyAt(d: vec3f) -> vec3f {
  let l = params.environmentRotation * d;
  let uv = vec2f(atan2(l.z, l.x) / (2.0 * PI) + 0.5, asin(clamp(l.y, -1.0, 1.0)) / PI + 0.5);
  let texel = min(vec2i(uv * vec2f(${SKY_WIDTH}.0, ${SKY_HEIGHT}.0)), vec2i(${SKY_WIDTH - 1}, ${SKY_HEIGHT - 1}));
  return textureLoad(skyMap, texel, 0).rgb * skyMultiplier(d) * params.environmentIntensity;
}

`;
