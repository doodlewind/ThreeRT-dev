import * as T from "three/webgpu";
import { mrt, output, uvec2, vec4 } from "three/tsl";

type Request = {
  origins?: boolean;
  vertexMotion?: boolean;
  guide?: boolean;
  albedo?: boolean;
  /** Meshlet instance IDs need one R32F channel unless a custom shadow origin shares the attachment. */
  scalar?: boolean;
};

// Each optional signal has one producer and a distinct absence value.
// Formats occupy at most eight bytes per pixel, including the two packed
// unorm words in materialAlbedo. Budget scalar IDs at the same size. Depth is separate from the MRT budget.
const attachmentBytes = 8;
const signals = {
  output,
  shadowDelta: vec4(0),
  vertexDelta: vec4(0),
  reflectionSurface: vec4(0, 0, -1, 0),
  materialAlbedo: uvec2(0),
};
type Attachment = keyof typeof signals;
type Limits = Pick<GPUSupportedLimits, "maxColorAttachments" | "maxColorAttachmentBytesPerSample">;

export type SurfaceLayout = Readonly<Required<Request> & {
  names: readonly Attachment[];
  bytesPerSample: number;
  materialBytesPerSample: number;
  mrt: ReturnType<typeof mrt>;
}>;

// Three keys render contexts by MRT identity. Reuse a stable identity for
// each layout, distinct from the caller's color and thin-surface passes.
const layouts: SurfaceLayout[] = [];
export function surfaceLayout({ origins = false, vertexMotion = false, guide = false, albedo = false, scalar = false }: Request = {}) {
  scalar &&= origins;
  const key = Number(origins) | Number(vertexMotion) << 1 | Number(guide) << 2 | Number(albedo) << 3 | Number(scalar) << 4;
  if (layouts[key]) return layouts[key];
  const outputs = {
    output: signals.output,
    ...(origins && { shadowDelta: signals.shadowDelta }),
    ...(vertexMotion && { vertexDelta: signals.vertexDelta }),
    ...(guide && { reflectionSurface: signals.reflectionSurface }),
    ...(albedo && { materialAlbedo: signals.materialAlbedo }),
  };
  const names = Object.keys(outputs) as Attachment[];
  const layout: SurfaceLayout = {
    origins, vertexMotion, guide, albedo, scalar, names, mrt: mrt(outputs),
    bytesPerSample: names.length * attachmentBytes,
    materialBytesPerSample: albedo ? attachmentBytes : 0,
  };
  layouts[key] = layout;
  return layout;
}

export function fitsSurface(layout: SurfaceLayout, limits: Limits) {
  return layout.names.length <= limits.maxColorAttachments &&
    layout.bytesPerSample <= limits.maxColorAttachmentBytesPerSample;
}

// Ray tracing chooses the mandatory layout before the display provider
// negotiates its mode. The display may only append an optional signal.
export function displaySurface(layout: SurfaceLayout, limits: Limits, provided: boolean, hasMaterials: boolean) {
  if (!provided || !hasMaterials) return layout;
  const { origins, vertexMotion, guide, scalar } = layout;
  const extended = surfaceLayout({ origins, vertexMotion, guide, scalar, albedo: true });
  return fitsSurface(extended, limits) ? extended : layout;
}

type Attachments = Partial<Record<Exclude<Attachment, "output">, T.Texture>>;
export type NormalTarget = T.RenderTarget & Readonly<Attachments> & { readonly layout: SurfaceLayout };

export function normalTarget(layout = surfaceLayout()): NormalTarget {
  const target = new T.RenderTarget(1, 1, {
    type: T.HalfFloatType,
    count: layout.names.length,
    depthTexture: new T.DepthTexture(1, 1, T.FloatType),
    minFilter: T.NearestFilter,
    magFilter: T.NearestFilter,
  });
  const attachments: Attachments = {};
  for (const [index, name] of layout.names.entries()) {
    const texture = target.textures[index];
    texture.name = name;
    if (name === "output") continue;
    if (name === "materialAlbedo") {
      texture.format = T.RGIntegerFormat;
      texture.type = T.UnsignedIntType;
    }
    if (name === "shadowDelta" && layout.scalar) {
      texture.format = T.RedFormat;
      texture.type = T.FloatType;
    }
    attachments[name] = texture;
  }
  return Object.assign(target, attachments, { layout });
}
