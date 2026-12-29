// The programs of all materials share one table of textures at a hit, so a material has only the number of each. A WGSL
// function that takes a texture is given that number there, and what it reads of the texture it reads of the table.
// Layers, integers, depths and volumes are not in the table. They have bindings of their own, which all programs share
// too (hybrid/tables/materials/fields.ts), and a function for each kind of read finds the binding by the number.
import * as THREE from "three/webgpu";
import type { SampledTexture } from "./tsl-compat.ts";

/** The WGSL type of a texture that needs a binding of its own at a hit. Nothing for one that is in the table or a cube. */
export function ownType(t: SampledTexture, filtersFloats: boolean): string | undefined {
  const layered = t.isArrayTexture || t.isDataArrayTexture || t.isCompressedArrayTexture, short = t.type === THREE.ShortType || t.type === THREE.UnsignedShortType;
  if (t.isDepthTexture) return `texture_depth_${t.isCubeTexture ? "cube" : layered ? "2d_array" : "2d"}`;
  if (t.isCubeTexture) return;
  const scalar = t.type === THREE.UnsignedIntType ? "u32" : t.type === THREE.IntType ? "i32" : "f32";
  if (t.is3DTexture || t.isData3DTexture) return `texture_3d<${scalar}>`;
  if (layered) return `texture_2d_array<${scalar}>`;
  const filtered = scalar === "f32" && !((t.type === THREE.FloatType && !filtersFloats) || (t.normalized && short));
  return filtered ? undefined : `texture_2d<${scalar}>`;
}

// A read of a texture with a binding of its own is a call of `rt<kind>_<shape>`, such as `rtLoad_2d_array_u32`.
// `Gather` has the number of the channel behind it.
const kinds = "Load|SampleLevel|SampleGrad|SampleCompareLevel|GatherCompare|Gather\\d?|Dimensions|NumLayers|NumLevels";
const shapes = "depth_2d_array|depth_2d|depth_cube|(?:2d_array|2d|3d)_[fiu]32";
const names = new RegExp(`\\brt(${kinds})_(${shapes})\\b`, "g");
/** Every kind of such reads in the code of programs, once. */
export const ownReads = (code: string) =>
  [...new Map([...code.matchAll(names)].map(([name, kind, shape]) => [name, { name, kind: kind!, shape: shape! }])).values()]
    .sort((a, b) => (a.name < b.name ? -1 : 1));
export const shapeOf = (type: string) => /^texture_(.*?)>?$/.exec(type)![1]!.replace("<", "_");

/** A call of WGSL on a texture of this type as one of the functions above. Nothing for one that WGSL does not have. */
function ownRead(type: string, name: string, args: string[]): string | undefined {
  const shape = shapeOf(type);
  // (No sampler takes integers.)
  if (!new RegExp(`^(?:${shapes})$`).test(shape) || (/^texture(Sample|Gather)/.test(name) && /[iu]32$/.test(shape))) return;
  let kind = name.slice("texture".length);
  if (kind === "Gather" && !shape.startsWith("depth")) {
    const channel = /^\s*(\d)[iu]?\s*$/.exec(args[0]!)?.[1];
    if (!channel) return;
    kind += channel;
    args = args.slice(1);
  }
  const [t, ...rest] = args, n = /3d|cube/.test(shape) ? 3 : 2, layered = shape.includes("array");
  const call = (kind: string, ...values: string[]) => `rt${kind}_${shape}(${[t, ...values].join(", ")})`;
  if (kind === "Dimensions") return call(kind, `i32(${rest[0] ?? "0"})`);
  if (kind === "NumLevels" || (kind === "NumLayers" && layered)) return call(kind);
  if (kind === "Load") {
    const [p, ...where] = rest;
    if (where.length === Number(layered)) where.push("0");
    return call(kind, `vec${n}i(${p})`, ...where.map(x => `i32(${x})`));
  }
  const [, uv, ...more] = rest;
  if (more.length < Number(layered) + (/Grad/.test(kind) ? 2 : /Level|Bias|Compare/.test(kind) ? 1 : 0)) return;
  const layer = layered ? [`i32(${more.shift()})`] : [];
  // (`texture_3d<f32>` has the reads that it always had.)
  const at = (offset: string | undefined, level = "0") =>
    offset ? `${uv} + vec${n}f(${offset}) / vec${n}f(${call("Dimensions", `i32(${level})`)})` : uv!;
  // A hit has no derivatives: level 0.
  if (kind === "Sample") return call("SampleLevel", at(more[0]), ...layer, "0.0");
  if (kind === "SampleLevel" || kind === "SampleBias") return call("SampleLevel", at(more[1], more[0]), ...layer, `f32(${more[0]})`);
  if (kind === "SampleGrad" && !shape.startsWith("depth")) return call(kind, at(more[2]), ...layer, more[0]!, more[1]!);
  if (kind === "SampleCompare" || kind === "SampleCompareLevel") return call("SampleCompareLevel", at(more[1]), ...layer, more[0]!);
  if (kind === "GatherCompare") return call(kind, at(more[1]), ...layer, more[0]!);
  if (kind.startsWith("Gather")) return call(kind, at(more[0]), ...layer);
}

const texture2D = (t: string, uv: string, level: string, offset?: string) =>
  `mapLevel(${t}, ${offsetUV(t, uv, level, offset)}, false, ${level})`;
export const texture3D = (t: string, p: string, level: string, offset?: string | null) =>
  `sampleField(${t}, ${p}${offset ? ` + vec3f(${offset}) / vec3f(fieldSize(${t}, u32(${level})))` : ""}, ${level})`;

export const isFlat = (t: { isCubeTexture?: boolean; is3DTexture?: boolean; isData3DTexture?: boolean }) =>
  !t.isCubeTexture && !t.is3DTexture && !t.isData3DTexture;

/** `uv` with an offset in texels of the level. */
export function offsetUV(t: string, uv: string, level: string, offset?: string | null) {
  return offset ? `${uv} + vec2f(${offset}) / vec2f(mapSize(${t}, u32(${level})))` : uv;
}

/** The level that a read with these gradients has. */
export const gradientLevel = (t: string, dx: string, dy: string) => {
  const texels = (d: string) => `length((${d}) * vec2f(mapSize(${t}, 0u)))`;
  return `log2(max(1.0, exp2(params.textureBias) * max(${texels(dx)}, ${texels(dy)})))`;
};

/** The table's function for each function of WGSL, by the type of the texture. (A hit has no derivatives: level 0.) A
 * texture of floats without a filter has a binding of its own, which the table's functions know. */
const READS: Record<string, Record<string, (args: string[]) => string | undefined>> = {
  "texture_2d<f32>": {
    textureSample: ([t, , uv, offset]) => texture2D(t!, uv!, "0.0", offset),
    textureSampleBias: ([t, , uv, bias, offset]) => texture2D(t!, uv!, bias!, offset),
    textureSampleLevel: ([t, , uv, level, offset]) => texture2D(t!, uv!, level!, offset),
    textureSampleGrad: ([t, , uv, dx, dy, offset]) =>
      offset
        ? texture2D(t!, uv!, gradientLevel(t!, dx!, dy!), offset)
        : `mapGrad(${t}, ${uv}, false, mat2x2f(${dx}, ${dy}), vec2f(0))`,
    textureLoad: ([t, texel, level]) => `loadAt(${t}, vec2i(${texel}), u32(${level}))`,
    textureDimensions: ([t, level = "0"]) => `mapSize(${t}, u32(${level}))`,
    textureGather: ([channel, t, , uv, offset]) => {
      const c = /^\s*(\d)[iu]?\s*$/.exec(channel!)?.[1];
      return c && `gatherAt${c}(${t}, ${offsetUV(t!, uv!, "0.0", offset)})`;
    },
  },
  "texture_3d<f32>": {
    textureSample: ([t, , p, offset]) => texture3D(t!, p!, "0.0", offset),
    textureSampleLevel: ([t, , p, level, offset]) => texture3D(t!, p!, level!, offset),
  },
  "texture_cube<f32>": {
    textureSample: ([t, , d]) => `cubeAt(${t}, ${d}, 0.0)`,
    textureSampleLevel: ([t, , d, level]) => `cubeAt(${t}, ${d}, ${level})`,
  },
};

/** Where the bracket at `open` closes, and what the commas in it divide. */
function brackets(code: string, open: number) {
  const parts: string[] = [];
  let depth = 0,
    from = open + 1,
    at = open;
  for (; at < code.length; at++) {
    const c = code[at]!;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    if (depth === 0 || (depth === 1 && c === ",")) {
      parts.push(code.slice(from, at).trim());
      from = at + 1;
    }
    if (depth === 0) break;
  }
  return { end: at, parts: parts.filter(Boolean) };
}

/** `body` with what it reads of the textures in `types` from the table, as far as the table has it. */
export function readTable(body: string, types: ReadonlyMap<string, string>): string {
  let out = "",
    from = 0;
  const call = /\b(texture[A-Z]\w*)\s*\(/g;
  for (let m; (m = call.exec(body)); ) {
    const { end, parts } = brackets(body, call.lastIndex - 1);
    // (The channel of four texels is before the texture, and depths have none.)
    const type = types.get(parts[0]!) ?? (m[1] === "textureGather" ? types.get(parts[1]!) : undefined);
    // (An argument can read a texture too.)
    const args = parts.map(p => readTable(p, types));
    const read = type && (READS[type]?.[m[1]!]?.(args) ?? ownRead(type, m[1]!, args));
    out += body.slice(from, m.index) + (read ?? `${m[1]}(${args.join(", ")})`);
    from = call.lastIndex = end + 1;
  }
  return out + body.slice(from);
}

/** The WGSL functions in `code` with a number for every texture and sampler that they take. One that reads what the table
 * does not have stays as it is. */
export function numberedTextures(code: string): string {
  if (!/:\s*(?:texture_|sampler(?:_comparison)?\b)/.test(code)) return code;
  code = code.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "");
  let out = "",
    from = 0;
  const head = /\bfn\s+\w+\s*(?=\()/g;
  for (let m; (m = head.exec(code)); ) {
    const open = head.lastIndex,
      { end: close } = brackets(code, open),
      body = code.indexOf("{", close),
      { end } = brackets(code, body);
    const types = new Map<string, string>();
    const inputs = code
      .slice(open, close)
      .replace(/(\w+)\s*:\s*(?:(texture_\w+(?:\s*<[^>]*>)?)|sampler(?:_comparison)?\b)/g, (_, name, type) => {
        if (type) types.set(name, type.replace(/\s/g, ""));
        return `${name}: f32`;
      });
    const read = readTable(code.slice(body, end), types);
    if (!/\btexture[A-Z]\w*\s*\(/.test(read)) {
      out += code.slice(from, open) + inputs + code.slice(close, body) + read;
      from = end;
    }
    head.lastIndex = end;
  }
  return out + code.slice(from);
}
