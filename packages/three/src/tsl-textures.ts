// The programs of all materials share one table of textures at a hit, so a material has only the number of each. A WGSL
// function that takes a texture is given that number there, and what it reads of the texture it reads of the table.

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
  return `log2(max(1.0, max(${texels(dx)}, ${texels(dy)})))`;
};

/** The table's function for each function of WGSL, by the type of the texture. (A hit has no derivatives: level 0.) */
const READS: Record<string, Record<string, (args: string[]) => string | undefined>> = {
  texture_2d: {
    textureSample: ([t, , uv, offset]) => texture2D(t!, uv!, "0.0", offset),
    textureSampleBias: ([t, , uv, bias, offset]) => texture2D(t!, uv!, bias!, offset),
    textureSampleLevel: ([t, , uv, level, offset]) => texture2D(t!, uv!, level!, offset),
    textureSampleGrad: ([t, , uv, dx, dy, offset]) => texture2D(t!, uv!, gradientLevel(t!, dx!, dy!), offset),
    textureLoad: ([t, texel, level]) => `loadAt(${t}, vec2i(${texel}), u32(${level}))`,
    textureDimensions: ([t, level = "0"]) => `mapSize(${t}, u32(${level}))`,
  },
  texture_3d: {
    textureSample: ([t, , p, offset]) => texture3D(t!, p!, "0.0", offset),
    textureSampleLevel: ([t, , p, level, offset]) => texture3D(t!, p!, level!, offset),
  },
  texture_cube: {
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
function readTable(body: string, types: Map<string, string>): string {
  let out = "",
    from = 0;
  const call = /\b(texture[A-Z]\w*)\s*\(/g;
  for (let m; (m = call.exec(body)); ) {
    const { end, parts } = brackets(body, call.lastIndex - 1);
    const read = READS[types.get(parts[0]!)!]?.[m[1]!];
    // (An argument can read a texture too.)
    const args = parts.map(p => readTable(p, types));
    out += body.slice(from, m.index) + (read?.(args) ?? `${m[1]}(${args.join(", ")})`);
    from = call.lastIndex = end + 1;
  }
  return out + body.slice(from);
}

/** The WGSL functions in `code` with a number for every texture and sampler that they take. One that reads what the table
 * does not have stays as it is. */
export function numberedTextures(code: string): string {
  if (!/:\s*(?:texture_|sampler\b)/.test(code)) return code;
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
      .replace(/(\w+)\s*:\s*(?:(texture_2d|texture_3d|texture_cube)\s*<\s*f32\s*>|sampler\b)/g, (_, name, type) => {
        if (type) types.set(name, type);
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
