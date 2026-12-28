// How a console draws a prepared scene that has only its light to change: once in TSL, for all of them. Their GPUs have no
// time to add light up, so a vertex brings what it looks like at a few moments, as the display shows it (dress.py), and
// a program mixes those. programs.ts compiles them: for the RSX, the SGX and the QPUs of VideoCore IV.
//
// What they read besides the vertices is the same on all three: `unit` and `offset` of a block from its renderer, and by
// name what player.ts submits.
import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import type { Layout, Nodes } from "threert-vc4/tsl";
import { FILM } from "../../../packages/three/src/prepare/still-light.ts";

// biome-ignore lint: TSL's own types reject swizzles of untyped attributes.
type N = any;
const { attribute, cross, dot, max, mix, normalize, positionLocal, screenUV, texture, uniform, varying, vec2, vec3, float, smoothstep } = TSL as N;

/** Moments that a vertex can hold: a uniform has a weight for each. */
export const MOST = 4;
/** Steps of a texture coordinate from one repeat to the next. */
export const REPEAT = 512;
/** The most that a corner of a body sends out by itself, times the light of the picture's white: dress.py. */
export const GLOW = 16;
/** What a map holds of the surface's own colour: half is all of it, and the rest goes by the display's curve. */
export const FULL = 0.5;

const number = (name: string): N => uniform(0).setName(name), colour = (name: string): N => uniform(new THREE.Vector3()).setName(name);

/** The map of whatever is drawn, or a picture that all share. */
const map = (name = "map") => Object.assign(new THREE.Texture(), { name });

/** The vertices. All of them begin alike, so one renderer's buffers do for all materials. */
export function layouts(moments: number): Record<"plain" | "mapped" | "gloss" | "wet" | "mappedwet", Layout> {
  if (!(moments >= 1 && moments <= MOST)) throw new Error(`${moments} moments: one to ${MOST} fit in a vertex`);
  const attributes: Layout["attributes"] = { position: { word: 0, format: "i16", size: 3 } };
  for (let k = 0; k < moments; k++) attributes[`moment${k}`] = { word: 2 + k, format: "u8n", size: 4 };
  const word = 2 + moments, plain: Layout = { words: word, attributes }, mapped: Layout = { words: word + 1, attributes: { ...attributes, uv: { word, format: "i16", size: 2 } } };
  return {
    // What gets wet has the same vertices, so that it can be drawn as if it were dry.
    plain, mapped, wet: plain, mappedwet: mapped,
    gloss: { words: word + 1, attributes: { ...attributes, facing: { word, format: "u8n", size: 4 } } },
  };
}

/** Rain (bodies.py): which way it falls, half as wide as a streak is, and as a pixel is at a metre. */
export const FALL = [0.09, -1, 0.05] as const, DROP = 0.0022, PIXEL = 0.0009;
/** The same for a body, whose uv goes round it a few times at most. */
export const TURN = 4096;
const own: Layout["attributes"] = { position: { word: 0, format: "i16", size: 3 }, own: { word: 2, format: "u8n", size: 4 }, facing: { word: 3, format: "u8n", size: 4 }, sends: { word: 4, format: "u8n", size: 4 } };
/** The vertices of what moves (../../../packages/three/src/prepare/body.ts), the same for all of it. `own`: the root of its colour,
 *  and how much of what is around gets to it. `facing`: where it faces, and how much of a mirror it is. `sends`: the root
 *  of what it sends out at each moment, as a share of GLOW, or first of all that of how much a pane hides. And those of what
 *  lies in its shade: how dark it is. And those of rain: which side of a streak it is, and how much of one. */
export const BODIES: Record<"body" | "mappedbody" | "glass" | "shade" | "rain", Layout> = {
  body: { words: 5, attributes: own },
  glass: { words: 5, attributes: own },
  mappedbody: { words: 6, attributes: { ...own, uv: { word: 5, format: "i16", size: 2 } } },
  shade: { words: 3, attributes: { position: { word: 0, format: "i16", size: 3 }, dark: { word: 2, format: "u8n", size: 4 } } },
  rain: { words: 3, attributes: { position: { word: 0, format: "i16", size: 3 }, streak: { word: 2, format: "u8n", size: 4 } } },
};

/** AgX and the display's curve, as `film` has it, in dot products. */
const film = (light: N): N => {
  const [a, b, c, d, less] = FILM.curve, by = (m: readonly number[], v: N): N => vec3(...[0, 3, 6].map((r) => dot(vec3(m[r]!, m[r + 1]!, m[r + 2]!), v)));
  const x = by(FILM.into, light);
  return by(FILM.out, x.mul(x.mul(a).add(b)).sub(less).div(x.mul(x.mul(c).add(d)).add(1)).max(0)).clamp(0, 1);
};

/** The picture of what wet ground mirrors holds the root of light, as a share of the most that a colour of the display stands
 *  for. The film makes little of what is far brighter than white, and in a dark street that is what one sees in the ground. */
const BRIGHT = 1.08, MOST_LIGHT = 1 / (BRIGHT - 1);
const image = (seen: N): N => { const c = seen.toVar(), top = max(max(c.x, c.y), c.z).clamp(0, 1); return c.mul(float(BRIGHT).sub(top.mul(top)).inverseSqrt().mul(Math.sqrt(1 / MOST_LIGHT))); };
/** A program as it draws into that picture: its name ends in `.m`. */
export const MIRRORED = ".m";
const mirrored = (m: Nodes, color: N): Nodes => ({ ...m, name: m.name + MIRRORED, color });

/** Metres from one repeat of the pools to the next (dress.py, `pools`). */
export const POOL = 12;
/** Ground that is wet: its own colour, and over it a film of water that mirrors what is above it. The renderer brings the
 *  picture `mirror`, for an eye below the ground, how large a pixel is, and `lowered`: how far something a metre above the
 *  ground and a metre away moves in it. The script says where the ground is: `water` is what points up from it, and how high
 *  the eye is over it; `east` and `south` lead to the picture of the pools. */
const soaked = (own: N, way: N, wet: N, clear: N): N => {
  const water = uniform(new THREE.Vector4()).setName("water"), east = uniform(new THREE.Vector4()).setName("east"), south = uniform(new THREE.Vector4()).setName("south");
  const vec4 = TSL.vec4 as N, near = 1 / 64;
  // Along a triangle all of these are even; what depends on the angle is not, and near the eye triangles are large.
  const at = varying(vec4(way.mul(near), dot(way, water.xyz).add(water.w).mul(near)), "film"), high = water.w.mul(near);
  const less = dot(at.xyz, at.xyz).inverseSqrt().toVar(), slant = float(1).sub(high.sub(at.w).mul(less).clamp(0, 1)).toVar(), square = slant.mul(slant);
  const pool = texture(map("pools"), varying(vec2(dot(way, east.xyz).add(east.w), dot(way, south.xyz).add(south.w)), "pool")).rgb.toVar();
  // Low ground is under water first. Elsewhere a film lies on it, that is not as smooth.
  const share = varying(wet.mul(clear).mul(clear), "wet").toVar(), film = pool.x.mul(2).add(share.mul(1.5)).sub(1.5).clamp(0, 1).toVar();
  const rough = pool.yz.sub(vec2(0.5, 0.2)).mul(float(1).sub(film.mul(0.75))).toVar(), moved = at.w.mul(less).clamp(-0.1, 0.1);
  // Down the picture is where `lowered` points, on a panel that lies on its side too. A film that is not smooth shows what is
  // farther down, never what is farther up: that is where one looks under the walls.
  const down: N = uniform(new THREE.Vector2()).setName("lowered"), seen = texture(map("mirror"), screenUV.add(down.mul(rough.y.mul(0.045).add(moved))).add(down.yx.mul(rough.x.mul(0.014)))).rgb.toVar();
  const fresnel = square.mul(square).mul(slant).mul(0.98).add(0.02), much = fresnel.mul(share).mul(film.mul(0.7).add(0.3)).mul(MOST_LIGHT);
  // Light adds up, and both have been on the film. This is that of `image`, back and forth.
  const bright = own.mul(own).toVar(), more = seen.mul(seen).mul(much).mul(float(1).sub(bright.mul(1 / BRIGHT))).toVar(), sum = bright.add(more.mul(BRIGHT)).toVar();
  return sum.mul(sum.mul(more.add(1)).max(1e-6).inverseSqrt());
};

/** What moves, with a place and a light of its own. It is drawn as if it stood still at its origin and the camera went round it,
 *  so all that a renderer gives a program is along its axes, as is what the script says of its light (player.ts):
 *  `node0` to `node2`: what a white surface sends back in red, green and blue, by where it faces, and all the same;
 *  `node3`: where the sun is, as long as the share of it that gets there, and how much of the sky is open. */
export function bodies(): Nodes[] {
  const node = [0, 1, 2, 3].map((k): N => uniform(new THREE.Vector4()).setName(`node${k}`));
  const way: N = positionLocal.mul(number("unit")).add(colour("offset")), clear = dot(way, way).sqrt().mul(number("air")).negate().exp2(), haze = colour("haze").mul(float(1).sub(clear));
  const own: N = attribute("own"), facing: N = attribute("facing"), sends: N = attribute("sends"), n = facing.xyz.mul(2).sub(1), ways = TSL.vec4(n, 1) as N;
  const around = vec3(dot(ways, node[0]), dot(ways, node[1]), dot(ways, node[2])).max(0).mul(own.w), sun = colour("sun").mul(dot(n, node[3].xyz).max(0));
  const falls = around.add(sun), light = falls.add(dot(sends.mul(sends), uniform(new THREE.Vector4()).setName("moments")).mul(GLOW));
  // Its own y is up, near enough for what it mirrors.
  const to = normalize(way), across = dot(to, n).negate(), slant = float(1).sub(across.clamp(0, 1)), square = slant.mul(slant), up = to.y.add(n.y.mul(across.mul(2)));
  const share = square.mul(square).mul(slant).mul(0.96).add(0.04).mul(facing.w).mul(own.w).mul(node[3].w).mul(smoothstep(0.02, 0.45, up));
  const sky = mix(colour("zenith"), colour("horizon"), up.abs().mul(number("band")).negate().exp2());
  // Of all the light on the ground, how much comes from around: that is what a body keeps from it. The sun goes on past it.
  const above = dot(node[1], TSL.vec4(0, 1, 0, 1)), lost = above.div(above.add(colour("sun").y.mul(node[3].y.max(0))).add(1e-4));
  const seen = film(own.xyz.mul(own.xyz).mul(light)), beside = sky.mul(share).mul(clear).add(haze);
  // A pane hides some of what is behind it, and mirrors the sky all the same.
  const less = sends.x.mul(sends.x).mul(float(1).sub(share)), pane = film(own.xyz.mul(own.xyz).mul(falls)).mul(less).mul(clear).add(sky.mul(share).mul(clear)).add(haze.mul(less.add(share)));
  const whole = seen.mul(float(1).sub(share)).mul(clear), body = whole.add(beside), pictured = texture(map(), varying(attribute("uv").mul(1 / TURN), "at")).rgb.mul(varying(whole.mul(1 / FULL), "seen")).add(varying(beside, "haze"));
  const one: Nodes = { name: "body", layout: BODIES.body, perspective: true, color: varying(body, "seen") }, two: Nodes = { name: "mappedbody", layout: BODIES.mappedbody, perspective: true, color: pictured };
  // A streak turns to the eye and is no thinner than a pixel, but shows as little as if it were. `node0`: its colour, and how
  // much it hides. It falls along FALL, and those far away are not to be told apart.
  const streak: N = attribute("streak"), beyond = way.length(), wide = max(beyond.mul(PIXEL), DROP), over = normalize(cross(vec3(...FALL), way));
  const there = streak.z.mul(node[0].w).mul(float(DROP).div(wide)).mul(smoothstep(0.4, 1.4, beyond)).mul(float(1).sub(smoothstep(4.5, 7.5, beyond))), side = varying(streak.x.mul(2).sub(1), "side");
  // A renderer has the four values for corners alone.
  const drop = varying(there, "drop").mul(float(1).sub(side.mul(side)));
  return [
    one, two, mirrored(one, varying(image(body), "seen")), mirrored(two, image(pictured)),
    { name: "rain", layout: BODIES.rain, perspective: true, blend: "premultiplied", position: positionLocal.add(over.mul(wide.mul(streak.x.mul(2).sub(1))).div(number("unit"))), color: TSL.vec4(varying(node[0].xyz, "hue").mul(drop), drop) },
    { name: "glass", layout: BODIES.glass, perspective: true, blend: "premultiplied", color: varying(TSL.vec4(pane, less.add(share)), "seen") },
    { name: "shade", layout: BODIES.shade, perspective: true, blend: "premultiplied", color: TSL.vec4(vec3(0), varying(attribute("dark").x.mul(clear).mul(lost), "dark")) },
  ];
}

/** One program for each kind of surface. `mapped` is drawn with the map of the surface in place of `map`. */
export function materials(moments: number): Nodes[] {
  const { plain, mapped, gloss } = layouts(moments), weights = uniform(new THREE.Vector4()).setName("moments");
  const at = (k: number): N => attribute(`moment${k}`);
  let light: N = at(0).xyz.mul(weights.x);
  for (let k = 1; k < moments; k++) light = light.add(at(k).xyz.mul(weights["xyzw"[k]!]));
  /** From the eye, along the scene's own axes. */
  const way: N = positionLocal.mul(number("unit")).add(colour("offset"));
  const clear = dot(way, way).sqrt().mul(number("air")).negate().exp2(), haze = colour("haze").mul(float(1).sub(clear));
  // The sky in a pane: more of it the flatter one looks, and only where some of it is before the pane.
  const n: N = attribute("facing").xyz.mul(2).sub(1), to = normalize(way), across = dot(to, n).negate(), slant = float(1).sub(across.clamp(0, 1)), square = slant.mul(slant);
  const up = dot(to.add(n.mul(across.mul(2))), colour("up")), open = at(0).w.mul(smoothstep(0.02, 0.45, up)), share = square.mul(square).mul(slant).mul(0.96).add(0.04).mul(open);
  const sky = mix(colour("zenith"), colour("horizon"), up.abs().mul(number("band")).negate().exp2());
  // How wet it is where rain gets to it: ground has that in the place of what a pane has once.
  let wet: N = at(0).w.mul(weights.x);
  for (let k = 1; k < moments; k++) wet = wet.add(at(k).w.mul(weights["xyzw"[k]!]));
  const own = light.mul(clear).add(haze), pane = mix(light, sky, share).mul(clear).add(haze), smooth = varying(own, "seen");
  const pictured = texture(map(), varying(attribute("uv").mul(1 / REPEAT), "at")).rgb.mul(varying(light.mul(clear).mul(1 / FULL), "seen")).add(varying(haze, "haze"));
  // `color` is all of what the display gets: nothing comes after it.
  const dry: [Nodes, N][] = [
    [{ name: "plain", layout: plain, perspective: true, color: smooth }, varying(image(own), "seen")],
    [{ name: "mapped", layout: mapped, perspective: true, color: pictured }, image(pictured)],
    [{ name: "gloss", layout: gloss, perspective: true, color: varying(pane, "seen") }, varying(image(pane), "seen")],
    // All around the eye, whatever is in front of it.
    [{ name: "sky", layout: plain, perspective: false, color: varying(vec3(light), "seen") }, varying(image(light), "seen")],
  ];
  return [
    ...dry.map(([m]) => m), ...dry.map(([m, color]) => mirrored(m, color)),
    { name: "wet", layout: plain, perspective: true, color: soaked(smooth, way, wet, clear) },
    { name: "mappedwet", layout: mapped, perspective: true, color: soaked(pictured, way, wet, clear) },
  ];
}
