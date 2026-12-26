// The programs of the VideoCore IV backend, written in Three.js TSL. The runtime
// asks for them by name: a kind and the features a draw uses, such as
// "lit map nmap fog sun p1". `tools/build.ts` compiles the names a scene needs
// to QPU code with threert-vc4's compiler. A name that ends in "node:<digest>"
// has parts of an app's own node material in it.
import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import type { Layout, Nodes, Own } from "threert-vc4/tsl";
import { vertex } from "./layout.ts";

// biome-ignore lint: TSL's own types reject swizzles of untyped attributes.
const { attribute, uniform, texture, varying, vec2, vec3, vec4, float, mix, dot, cross, normalize, select, abs, max, screenUV, screenCoordinate, positionLocal, positionWorld, normalWorld, pointUV, exp2, fract, floor, property, faceDirection, Fn, Discard } = TSL as any;
// biome-ignore lint: as above.
type N = any;

/** The triangle over a whole target. */
const cover: Layout = { words: 5, attributes: { position: { word: 0, format: "f32", size: 3 }, uv: { word: 3, format: "f32", size: 2 } } };

const vector = (name: string): N => uniform(new THREE.Vector3()).setName(name);
const pair = (name: string): N => uniform(new THREE.Vector2()).setName(name);
const number = (name: string): N => uniform(0).setName(name);
/** `sqrt` texels are squared: near sRGB, and one instruction per channel. */
const map = (name: string, encoding = "sqrt"): THREE.Texture => {
  const t = new THREE.Texture();
  t.name = name;
  t.userData.encoding = encoding;
  return t;
};
const root = (c: N): N => c.mul(c.add(1e-5).inverseSqrt());
/** The ACES curve of console/vita and the display's square root in one: within
 *  0.02 of both, for one reciprocal root per channel. */
const display = (c: N): N => { const x = c.mul(number("exposure").mul(0.7575)); return x.mul(x.mul(x.add(0.3178)).add(0.0217).inverseSqrt()); };
/** Half a step of noise hides the steps of eight bits. */
const dither = (c: N): N => c.add(fract(fract(screenCoordinate.x.mul(0.06711056).add(screenCoordinate.y.mul(0.00583715))).mul(52.9829189)).sub(0.5).mul(1 / 255));

const camera = TSL.cameraPosition as N;
/** three's FogExp2, blended in the display's space as WebGLRenderer does. */
const fogged = (c: N): N => {
  const from = varying(positionWorld.sub(camera), "fromCamera");
  return mix(root(vector("fogColor")), c, exp2(dot(from, from).mul(number("fogDensity").negate())));
};

/** The direction's place in an environment map: a diamond around the vertical
 *  axis and the height, as in console/vita's pbr_f.cg. The level is explicit:
 *  the map's two ends meet, and the hardware would take their distance for a
 *  steep slope. */
const around = (r: N, roughness: N): N => {
  const x = r.x.mul(abs(r.x).add(abs(r.z)).add(1e-4).reciprocal()).mul(0.25);
  return texture(map("environment"), vec2(select(r.z.lessThan(0), float(0.75).sub(x), x.add(0.25)), r.y.mul(-0.5).add(0.5))).level(roughness.mul(5).add(0.5)).rgb;
};

const sunDirection = vector("sunDirection"), sunColor = vector("sunColor");
const tint = uniform(new THREE.Vector4()).setName("color") as N;

/** The normal bent by a map of slopes: SLOPE in scene.rs. */
const bent = (n: N): N => {
  const t = attribute("tangent").mul(2).sub(1);
  const tangent = varying(toWorld(t.xyz), "tangent"), bitangent = varying(cross(toWorld(attribute("normal")), toWorld(t.xyz)).mul(t.w), "bitangent");
  const slope = texture(map("slopes", "linear"), attribute("uv")).xw.sub(0.5).mul(4);
  return n.add(tangent.mul(slope.x)).add(bitangent.mul(slope.y));
};
/** A direction by the matrix of normals; `normalWorld` does the same. */
const toWorld = (v: N): N => vec3(...[0, 1, 2].map((r) => dot(v, vec3(...[0, 1, 2].map((c) => number(`normal.${r}${c}`))))));

/** What the app's nodes give for `name`, if they do. */
type Mine = (name: string) => N | undefined;
const mine = (own?: Own): Mine => (name) => {
  const size = own?.results[name]?.length;
  return size ? property(["float", "vec2", "vec3", "vec4"][size - 1], `node.${name}`) : undefined;
};
/** Colour and alpha before light: the app's node, or the map, times the tint. */
function tinted(has: Set<string>, my: Mine, own?: Own): [N, N] {
  const uv = attribute("uv");
  const node = my("color"), texel = !node && has.has("map") ? texture(map("map"), uv) : undefined;
  let base: N = tint, alpha: N = tint.w;
  if (has.has("vcol")) { base = varying(attribute("color").mul(tint), "tint"); alpha = base.w; }
  base = node ? base.xyz.mul(vec3(node)) : texel ? base.xyz.mul(texel.rgb) : base.xyz;
  if (texel && has.has("alpha")) alpha = alpha.mul(texel.a);
  if (own?.results.color?.length === 4) alpha = alpha.mul(node.w);
  if (my("opacity")) alpha = alpha.mul(my("opacity"));
  return [base, alpha];
}
/** How much of the sun arrives: the mean of the four texels around the place,
 *  each compared by itself. */
function sunlit(): N {
  const at = varying(vec3(...["shadowX", "shadowY", "shadowZ"].map((row) => dot(positionWorld.add(normalWorld.mul(number("shadowOffset"))), vector(row)).add(number(`${row}0`)))), "inLight");
  const texel = number("shadowTexel"), half = texel.mul(0.5);
  const w = fract(at.xy.mul(texel.reciprocal()).sub(0.5));
  const read = (x: number, y: number): N => {
    const t = texture(map("shadow", "linear"), at.xy.add(vec2(half.mul(x), half.mul(y))));
    return t.x.add(t.y.mul(1 / 255)).sub(at.z).greaterThan(0).select(1, 0);
  };
  return mix(mix(read(-1, -1), read(1, -1), w.x), mix(read(-1, 1), read(1, 1), w.x), w.y);
}
/** The distance from the light as two bytes, for `sunlit`. */
const shadow = (): N => {
  const z = varying(dot(positionWorld, vector("shadowZ")).add(number("shadowZ0")), "depth").saturate().mul(255);
  return vec4(floor(z).mul(1 / 255), fract(z), 0, 1);
};

function lit(has: Set<string>, own?: Own): N {
  const uv = attribute("uv"), my = mine(own);
  const [base, alpha] = tinted(has, my, own);

  const normal = varying(normalWorld, "normalWorld");
  const side = (v: N): N => (has.has("both") ? v.mul(faceDirection) : v);
  const n = my("normal") ?? side(normalize(has.has("nmap") ? bent(normal) : normal));
  const toEye = varying(camera.sub(positionWorld), "toEye");
  const v = normalize(toEye);

  // Occlusion, roughness and metalness, as glTF packs them.
  const surface = has.has("mrao") ? texture(map("surface", "linear"), uv) : undefined;
  const roughness = my("roughness")?.x.clamp(0.04, 1) ?? (surface ? surface.y.mul(number("roughness")).max(0.04) : number("roughness").max(0.04));
  const metalness = my("metalness")?.x ?? (surface ? surface.z.mul(number("metalness")) : number("metalness"));
  const open = my("ao")?.x ?? (surface ? surface.x : float(1));

  const facing = dot(n, v).max(0);
  const f1 = float(1).sub(facing), f2 = f1.mul(f1), edge = f2.mul(f2).mul(f1);
  const f0 = mix(vec3(0.04), base, metalness);
  const fresnel = mix(f0, vec3(1), edge);
  const matte = base.mul(float(1).sub(metalness));

  const above = mix(vector("groundLight"), vector("skyLight"), n.y.mul(0.5).add(0.5));
  const r = n.mul(facing.mul(2)).sub(v);
  // The mirror image has what stands around a floor.
  const mirrored = has.has("floor") ? above : around(r, roughness).mul(number("envIntensity"));
  const smooth = float(1).sub(roughness);
  // A rough surface sees all of the sky at once.
  const shine = mix(mirrored, above, roughness.mul(roughness)).mul(f0.add(max(smooth.sub(f0), 0).mul(edge)));
  const surroundings = matte.mul(above).add(shine).mul(open);

  // GGX around the mirrored ray: the half vector lies midway between the normal
  // and that ray's angle, so (n h)^2 is near (1 + r l) / 2, and no light needs
  // a square root for it. The other terms are those of a middling angle.
  const a = roughness.mul(roughness).max(0.03), a2 = a.mul(a);
  const lobe = a2.mul(0.5 / Math.PI).mul(roughness.add(0.5).reciprocal()), slope = a2.sub(1).mul(0.5), rest = slope.add(1);
  let diffuse: N = vec3(0), specular: N = vec3(0);
  /** `rl` is the ray's share of the light's direction; `color` has the lambert
   *  term and the falloff. */
  const add = (rl: N, color: N): void => {
    const d = rl.mul(slope).add(rest);
    diffuse = diffuse.add(color);
    specular = specular.add(color.mul(lobe.mul(d.mul(d).reciprocal())));
  };
  if (has.has("sun")) add(dot(r, sunDirection), sunColor.mul(has.has("shade") ? dot(n, sunDirection).max(0).mul(sunlit()) : dot(n, sunDirection).max(0)));
  const points = (has.has("p1") ? 1 : 0) + (has.has("p2") ? 2 : 0);
  for (let i = 0; i < points; i++) {
    const at = uniform(new THREE.Vector4()).setName(`point${i}`) as N;
    // From the pixel to the light, by the way over the eye.
    const to = at.xyz.sub(camera).add(toEye), d2 = dot(to, to), near = d2.inverseSqrt();
    add(dot(r, to).mul(near), vector(`pointColor${i}`).mul(dot(n, to).max(0).mul(near).mul(d2.mul(at.w).add(1).reciprocal())));
  }
  let light = surroundings.add(matte.mul(diffuse)).add(fresnel.mul(specular));
  if (my("emissive")) light = light.add(vec3(my("emissive")));
  else if (has.has("emit")) light = light.add(has.has("emap") ? texture(map("glowmap"), uv).rgb.mul(vector("emissive")) : vector("emissive"));
  OUTPUT = vec4(light, alpha);
  let color = display(vec3(my("output") ?? light));
  if (has.has("floor")) color = mix(color, texture(map("mirror", "linear"), screenUV).rgb, number("floorShare"));
  if (has.has("fog")) color = fogged(color);
  return ended(vec4(color, own?.results.output?.length === 4 ? my("output").w : alpha), alpha, my);
}
/** What an `outputNode` finds in `output`: the light before the display's curve. */
let OUTPUT: N;
/** Leaves out the pixels an `alphaTest` rejects. */
const ended = (color: N, alpha: N, my: Mine): N => {
  const test = my("alphaTest");
  return test ? Fn(() => { Discard(alpha.lessThanEqual(test.x)); return color; })() : color;
};

function unlit(has: Set<string>, own?: Own): N {
  const my = mine(own), whole = my("fragment");
  const [base, alpha] = whole ? [whole, own!.results.fragment!.length === 4 ? whole.w : float(1)] : tinted(has, my, own);
  OUTPUT = vec4(vec3(base), alpha);
  const color = root(vec3(my("output") ?? base).max(0));
  return ended(vec4(has.has("fog") ? fogged(color) : color, own?.results.output?.length === 4 ? my("output").w : alpha), alpha, my);
}

/** A round spark, brightest in its centre; with nodes, a square they fill. */
function points(has: Set<string>, own?: Own): N {
  if (own) return unlit(has, own);
  const c: N = has.has("vcol") ? varying(attribute("color").mul(tint), "tint") : tint;
  const from = pointUV.sub(0.5);
  return vec4(root(c.xyz), c.w.mul(float(1).sub(dot(from, from).mul(4)).saturate()));
}

/** console/vita's earth_f.cg: day, night, clouds, sea and the air's rim. */
function earth(): N {
  const uv = attribute("uv");
  const day = texture(map("map"), uv).rgb, brc = texture(map("surface", "linear"), uv), night = texture(map("glowmap"), uv).rgb;
  const smooth = normalize(varying(normalWorld, "normalWorld")), n = normalize(bent(smooth));
  const v = normalize(varying(camera.sub(positionWorld), "toEye"));
  const across = dot(smooth, sunDirection), lambert = dot(n, sunDirection).max(0);
  const lightSide = across.add(0.14).mul(2.4).saturate(), dusk = lightSide.mul(float(1).sub(lightSide)).mul(4);
  const dark = float(0.08).sub(across).mul(3.2).saturate();
  const limb = float(1).sub(dot(smooth, v).max(0));
  const sea = float(1).sub(brc.y);
  const glint = dot(n, normalize(sunDirection.add(v))).max(0.001).pow(140).mul(sea.mul(sea)).mul(lambert).mul(0.15);
  let c = day.mul(lambert.mul(sunColor).add(0.012)).add(sunColor.mul(glint));
  c = c.add(night.mul(vec3(3.4, 2.15, 1.08)).mul(dark.mul(dark)));
  c = c.add(mix(vec3(0.26, 0.68, 1), vec3(1, 0.4, 0.16), dusk.mul(0.92)).mul(limb.mul(limb).mul(limb).mul(lightSide).mul(0.85)));
  return vec4(display(c), 1);
}
/** atmo_f.cg: the air beyond the rim, seen on the far side of its sphere. */
function atmo(): N {
  const n = normalize(varying(normalWorld, "normalWorld")), v = normalize(varying(camera.sub(positionWorld), "toEye"));
  const rim = dot(v, n).mul(-2.55).saturate();
  const lightSide = dot(n, sunDirection).add(0.3).mul(1.45).saturate(), dusk = lightSide.mul(float(1).sub(lightSide)).mul(4);
  const k = rim.mul(rim).mul(rim).mul(lightSide).mul(1.45);
  return vec4(mix(vec3(0.26, 0.68, 1), vec3(1, 0.4, 0.16), dusk.mul(0.68)).mul(k), k.min(1));
}
/** sky_f.cg: three colours and the sun with its halo. */
function sky(): N {
  const ray = varying(vector("rayZ").add(vector("rayX").mul(positionLocal.x)).add(vector("rayY").mul(positionLocal.y)), "ray");
  const d = normalize(ray);
  const up = root(abs(d.y));
  const s = dot(d, vector("skySun")).max(0.001);
  const near = s.pow(14), nearer = s.pow(180);
  const c = mix(vector("horizon"), select(d.y.lessThan(0), vector("ground"), vector("zenith")), up).add(vector("skySunColor").mul(near.mul(0.35).add(nearer)));
  return vec4(dither(root(c)), 1);
}

const place = attribute("uv");
/** What is brighter than the threshold in this frame's view, without the glow
 *  that view has from the frame before. The view lies in rows, which texture
 *  units read slowly: a pixel takes two of its cell's quarters, and the other two
 *  in the next frame. Half of the last glow stays, which steadies the picture and
 *  gives the glow a wide foot. */
function extract(): N {
  const s = pair("extractStep"), from = varying(place.mul(pair("sourceScale")), "from");
  const before = texture(map("glow", "linear"), varying(place, "place")).rgb;
  const read = (k: number): N => texture(map("source", "linear"), from.add(vec2(s.x.mul(k), s.y.mul(k)))).rgb;
  const c = read(1).add(read(-1)).mul(0.5).sub(before.mul(number("glowIntensity"))).max(0);
  const light = c.mul(c), luminance = dot(light, vec3(0.2126, 0.7152, 0.0722));
  return vec4(mix(light.mul(luminance.sub(number("threshold")).max(0).mul(luminance.add(0.001).reciprocal())), before, 0.5), 1);
}
function blur(): N {
  const s = pair("blurStep"), from = varying(place, "from");
  const read = (k: number): N => texture(map("source", "linear"), from.add(vec2(s.x.mul(k), s.y.mul(k)))).rgb;
  return vec4(read(0).mul(0.227027).add(read(1.384615).add(read(-1.384615)).mul(0.316216)).add(read(3.230769).add(read(-3.230769)).mul(0.07027)), 1);
}
const glow = (): N => vec4(texture(map("glow", "linear"), varying(place, "from")).rgb.mul(number("glowIntensity")), 1);

/** A vertex of the HUD's draw list: `Corner` in threert-vc4's src/ui/sheet.rs. */
const corner: Layout = { words: 5, attributes: { position: { word: 0, format: "f32", size: 3 }, corner: { word: 3, format: "i16n", size: 2 }, tint: { word: 4, format: "u8n", size: 4 } } };
/** The HUD of components, in clip space over everything. */
const hud = (name: string): Nodes => ({
  name, layout: corner, depth: false, blend: "alpha", clip: vec4(attribute("position").xy, 0, 1),
  color: varying(attribute("tint"), "tint").mul(texture(map("hud", "linear"), varying(attribute("corner"), "corner"))),
});

const COVERS: Record<string, () => N> = { sky, extract, blur, glow };
const KINDS: Record<string, (has: Set<string>, own?: Own) => N> = {
  lit, unlit, points, lines: unlit, earth, atmo, shadow,
  normal: (has) => vec4(normalize(has.has("nmap") ? bent(varying(normalWorld, "normalWorld")) : varying(normalWorld, "normalWorld")).mul(0.5).add(0.5), tint.w),
};

const clipW = dot(positionLocal, vec3(number("clip.30"), number("clip.31"), number("clip.32"))).add(number("clip.33"));

/** The digest of the node material in a program's name. */
export const digestIn = (name: string): string | undefined => / node:(\w+)$/.exec(name)?.[1];
/** The nodes of the program the runtime calls `name`; `own` has the results of
 *  the app's nodes in it. */
export function nodes(name: string, own?: Own): Nodes {
  const [kind, ...words] = name.split(" "), has = new Set(words);
  if (COVERS[kind!]) {
    return { name, layout: cover, clip: vec4(positionLocal.xy, 1, 1), color: COVERS[kind!]!(), depth: kind === "sky" ? undefined : false, blend: kind === "glow" ? "add" : undefined };
  }
  if (kind === "hud") return hud(name);
  const make = KINDS[kind!];
  if (!make) throw new Error(`no program ${name}`);
  OUTPUT = undefined;
  const color = own?.results.fragment && kind !== "shadow" ? unlit(has, own) : make(has, own);
  return {
    name, layout: vertex, perspective: kind !== "shadow", color, own, output: OUTPUT,
    blend: kind === "atmo" ? "add" : has.has("add") ? "add" : has.has("alpha") ? "alpha" : undefined,
    shape: kind === "points" ? "points" : kind === "lines" || has.has("wire") ? "lines" : "triangles",
    // A pixel wide at least, and wider the nearer it is.
    pointSize: kind === "points" ? number("pointPixels").add(number("pointReach").mul(clipW.reciprocal())).clamp(1.5, 40) : undefined,
  };
}
