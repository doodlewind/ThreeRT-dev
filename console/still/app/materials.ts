// How a console draws a prepared scene that has only its light to change: once in TSL, for all of them. Their GPUs have no
// time for light in every pixel, so it is worked out at the corners. A vertex brings what it looks like at a few moments, as
// the display shows it (dress.py), and a program mixes those. Or, for a game whose lamps, clouds and hours change apart from
// each other, it brings its share of each light, and a program adds them up for what each is worth now, and puts the sum on
// the film. All that comes after is the same. programs.ts compiles them: for the RSX, the SGX and the QPUs of VideoCore IV.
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

/** What a vertex knows of the light: its look at so many moments, or its shares of so many lights. `squared`: air hides the far
 *  by the square of the distance, as three.js's FogExp2 does. `clouds`: the sky has a picture, and this is what white is worth in it.
 *  `sun`: one sees it, as wide as so many radians, with a glare around it that fades as this power of the angle's cosine. */
export type Lit = ({ moments: number } | { shares: number }) & { squared?: boolean; clouds?: number; sun?: { across: number; glare: number } };
/** Moments that a vertex can hold: a uniform has a weight for each. And lights: four to a word, and two beside its place. */
export const MOST = 4, LIGHTS = 10;
/** How many lights each of its attributes `share0`, `share1`... has. */
export const shared = (lights: number) => { const words = Math.max(1, Math.ceil((lights - 2) / 4)); return [...Array(words).fill(4), ...(lights > 4 * words ? [2] : [])] as number[]; };
/** What wet ground loses of its colour, if the program does it: dress.py has that in the looks of its moments. */
export const DARKER = 0.4;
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
export function layouts(lit: Lit): Record<"plain" | "mapped" | "gloss" | "wet" | "mappedwet" | "water" | "sky", Layout> {
  const attributes: Layout["attributes"] = { position: { word: 0, format: "i16", size: 3 } };
  let word = 2;
  if ("shares" in lit) {
    if (!(lit.shares >= 1 && lit.shares <= LIGHTS)) throw new Error(`${lit.shares} lights: one to ${LIGHTS} fit in a vertex`);
    // `tint`: the root of its own colour, and how wet it gets, or how much of the sky is before a pane.
    attributes.tint = { word: word++, format: "u8n", size: 4 };
    shared(lit.shares).forEach((size, k) => { attributes[`share${k}`] = size === 4 ? { word: word++, format: "u8n", size } : { word: 1, part: 2, format: "u8n", size: 2 }; });
  } else {
    if (!(lit.moments >= 1 && lit.moments <= MOST)) throw new Error(`${lit.moments} moments: one to ${MOST} fit in a vertex`);
    for (let k = 0; k < lit.moments; k++) attributes[`moment${k}`] = { word: word++, format: "u8n", size: 4 };
  }
  const plain: Layout = { words: word, attributes }, mapped: Layout = { words: word + 1, attributes: { ...attributes, uv: { word, format: "i16", size: 2 } } };
  return {
    // What gets wet has the same vertices, so that it can be drawn as if it were dry.
    plain, mapped, wet: plain, mappedwet: mapped, water: plain, sky: lit.clouds ? mapped : plain,
    gloss: { words: word + 1, attributes: { ...attributes, facing: { word, format: "u8n", size: 4 } } },
  };
}

/** Rain (bodies.py): which way it falls, half as wide as a streak is, and as a pixel is at a metre. */
export const FALL = [0.09, -1, 0.05] as const, DROP = 0.0022, PIXEL = 0.0009;
/** The same for a body, whose uv goes round it a few times at most. */
export const TURN = 4096;
const own: Layout["attributes"] = { position: { word: 0, format: "i16", size: 3 }, own: { word: 2, format: "u8n", size: 4 }, facing: { word: 3, format: "u8n", size: 4 }, sends: { word: 4, format: "u8n", size: 4 } };
/** Poses that something which bends can be between: two of one way to move, and two of another that it goes over into. */
export const KEYS = 4;
/** What bends has two kinds of vertices in memory: for each pose a row of places and of where they face, and once all the rest. A
 *  program reads four of those rows, whichever its renderer binds, as `position`, `position1`... and `facing`, `facing1`... */
const ROW = 3, bent = (more: Layout["attributes"], words: number): Layout => ({
  words: KEYS * ROW + words, streams: [...Array(KEYS + 1).keys()].map((n) => n * ROW),
  attributes: Object.fromEntries([
    ...[...Array(KEYS).keys()].flatMap((n) => [[keyed("position", n), { ...own.position!, word: n * ROW }], [keyed("facing", n), { ...own.facing!, word: n * ROW + 2 }]]),
    ...Object.entries(more).map(([name, a], n) => [name, { ...a, word: KEYS * ROW + n }]),
  ]),
});
const keyed = (name: string, n: number) => (n ? name + n : name);
/** The vertices of what moves (../../../packages/three/src/prepare/body.ts), the same for all of it. `own`: the root of its colour,
 *  and how much of what is around gets to it. `facing`: where it faces, and how much of a mirror it is. `sends`: the root
 *  of what it sends out at each moment, or by each of up to four lamps, as a share of GLOW, or first of all that of how much a
 *  pane hides. And those of what
 *  lies in its shade: how dark it is. And those of rain: which side of a streak it is, and how much of one. */
export const BODIES: Record<"body" | "mappedbody" | "bent" | "mappedbent" | "glass" | "shade" | "rain", Layout> = {
  body: { words: 5, attributes: own },
  bent: bent({ own: own.own!, sends: own.sends! }, 2),
  mappedbent: bent({ own: own.own!, sends: own.sends!, uv: { word: 0, format: "i16", size: 2 } }, 3),
  glass: { words: 5, attributes: own },
  mappedbody: { words: 6, attributes: { ...own, uv: { word: 5, format: "i16", size: 2 } } },
  shade: { words: 3, attributes: { position: { word: 0, format: "i16", size: 3 }, dark: { word: 2, format: "u8n", size: 4 } } },
  rain: { words: 3, attributes: { position: { word: 0, format: "i16", size: 3 }, streak: { word: 2, format: "u8n", size: 4 } } },
};

/** What one reads over the picture (words.py), in quads: `at` in the picture of the letters, and the ink. */
export const LETTERS: Layout = { words: 4, attributes: { position: { word: 0, format: "i16", size: 3 }, at: { word: 2, format: "i16", size: 2 }, ink: { word: 3, format: "u8n", size: 4 } } };
export function letters(): Nodes {
  const ink: N = varying(attribute("ink"), "seen"), much = texture(map(), varying(attribute("at").mul(1 / 32000), "place")).r.mul(ink.w);
  return { name: "letters", layout: LETTERS, perspective: false, depth: false, blend: "premultiplied", color: TSL.vec4(ink.xyz.mul(much), much) };
}

/** A corner of the triangles that an app's HUD of components is drawn as (docs/HUD.md): `Corner` in threert-vc4's src/ui/sheet.rs.
 *  Everything it shows is in one picture. */
const corner: Layout = { words: 5, attributes: { position: { word: 0, format: "f32", size: 3 }, corner: { word: 3, format: "i16n", size: 2 }, tint: { word: 4, format: "u8n", size: 4 } } };
export const hud = (): Nodes => ({
  name: "hud", layout: corner, perspective: false, depth: false, blend: "alpha", clip: TSL.vec4(attribute("position").xy, 0, 1),
  color: varying(attribute("tint"), "tint").mul(texture(map("hud"), varying(attribute("corner"), "corner"))),
});

/** AgX and the display's curve, as `film` has it, in dot products. */
const film = (light: N): N => {
  const [a, b, c, d, less] = FILM.curve, by = (m: readonly number[], v: N): N => vec3(...[0, 3, 6].map((r) => dot(vec3(m[r]!, m[r + 1]!, m[r + 2]!), v)));
  const x = by(FILM.into, light);
  return by(FILM.out, x.mul(x.mul(a).add(b)).sub(less).div(x.mul(x.mul(c).add(d)).add(1)).max(0)).clamp(0, 1);
};

/** What gets to the eye, on the display: `keep` of what a surface sends, and what comes from `beside` it. `part` and `rest` are
 *  those two in it, for a map that changes the first alone. Light adds up before the film sees it, but the looks of an app's
 *  moments have been on the film. */
const arrive = (lit: Lit, light: N, keep: N, beside: N, ready = false): { whole: N; part: N; rest: N } => {
  if ("moments" in lit) { const part = (ready ? light : film(light)).mul(keep); return { whole: part.add(beside), part, rest: beside }; }
  const own = light.mul(keep), all = own.add(beside), whole = film(all).toVar(), even = vec3(0.25, 0.65, 0.1), less = dot(own, even).div(dot(all, even).max(1e-5)).clamp(0, 1).toVar();
  return { whole, part: whole.mul(less), rest: whole.mul(float(1).sub(less)) };
};

/** How much gets through the air between. `air`: how fast it hides what is behind it, for a base of two. */
const through = (way: N, { squared }: Lit): N => { const far = dot(way, way); return (squared ? far : far.sqrt()).mul(number("air")).negate().exp2(); };

/** The picture of what wet ground mirrors holds the root of light, as a share of the most that a colour of the display stands
 *  for. The film makes little of what is far brighter than white, and in a dark street that is what one sees in the ground. */
const BRIGHT = 1.08, MOST_LIGHT = 1 / (BRIGHT - 1);
const image = (seen: N): N => { const c = seen.toVar(), top = max(max(c.x, c.y), c.z).clamp(0, 1); return c.mul(float(BRIGHT).sub(top.mul(top)).inverseSqrt().mul(Math.sqrt(1 / MOST_LIGHT))); };
/** A program as it draws into that picture: its name ends in `.m`. */
export const MIRRORED = ".m";
const mirrored = (m: Nodes, color: N): Nodes => ({ ...m, name: m.name + MIRRORED, color });

/** What bodies keep from the ground around the eye is one more picture, seen from above: how much is left there, on the display.
 *  A body has a program that draws its shadow into that, whose name ends in `.s`: all of it in one plane at its feet, along the
 *  one light that most of its light comes from. For these a renderer counts `offset` from the ground below the body. After them
 *  comes `shade`: what that keeps from the sky. */
export const SHADOW = ".s";
/** The farthest that a shadow gets for a metre of height. */
const LONG = 2.2;
/** How much of all light that is not the sun's a shadow takes, where most comes from one side: a lamp is not alone, and an opening is wide. */
const SOFT = 0.6;
/** And a program of ground with that picture on it: its name ends in `.n`. */
export const NEAR = ".n";
/** So much of the ground's own colour is left. `over0` and `over1` lead to a place of the picture, and `over2` to the height over
 *  the ground before the eye: no shadow gets up a wall like that. And it ends in a circle, not at an edge. */
const left = (way: N): N => {
  const row = (n: number): N => { const v = uniform(new THREE.Vector4()).setName(`over${n}`); return dot(way, v.xyz).add(v.w); };
  const at = varying(vec3(row(0), row(1), row(2)), "over").toVar(), out = at.xy.mul(2).sub(1).toVar();
  const there = float(1).sub(dot(out, out)).mul(4).clamp(0, 1).mul(float(1.6).sub(at.z.mul(1.5)).clamp(0, 1));
  return float(1).sub(float(1).sub(texture(map("over"), at.xy).rgb).mul(there)).toVar();
};

/** How far apart, as a share of the picture, the places of the mirror's picture are that a film which is not smooth shows at once,
 *  and where they are: down, and to the side. */
const BLUR = 0.075, TAPS = [[0.3, -0.35], [1.2, 0.35], [2.2, -0.35], [3.4, 0.35]] as const;
/** Metres from one repeat of the pools to the next (dress.py, `pools`). */
export const POOL = 12;
/** Ground that is wet: its own colour, and over it a film of water that mirrors what is above it. The renderer brings the
 *  picture `mirror`, for an eye below the ground, how large a pixel is, and `lowered`: how far something a metre above the
 *  ground and a metre away moves in it. The script says where the ground is: `water` is what points up from it, and how high
 *  the eye is over it; `east` and `south` lead to the picture of the pools. */
const soaked = (surface: N, way: N, wet: N, clear: N, { sun, all, marked }: { sun?: N; all?: boolean; marked?: boolean } = {}): N => {
  const kept = marked ? left(way) : undefined, own = kept ? surface.mul(kept) : surface;
  const water = uniform(new THREE.Vector4()).setName("water"), east = uniform(new THREE.Vector4()).setName("east"), south = uniform(new THREE.Vector4()).setName("south");
  const vec4 = TSL.vec4 as N, near = 1 / 64;
  // Along a triangle all of these are even; what depends on the angle is not, and near the eye triangles are large.
  const at = varying(vec4(way.mul(near), dot(way, water.xyz).add(water.w).mul(near)), "film"), high = water.w.mul(near);
  const less = dot(at.xyz, at.xyz).inverseSqrt().toVar(), slant = float(1).sub(high.sub(at.w).mul(less).clamp(0, 1)).toVar(), square = slant.mul(slant);
  const pool = texture(map("pools"), varying(vec2(dot(way, east.xyz).add(east.w), dot(way, south.xyz).add(south.w)), "pool")).rgb.toVar();
  // Low ground is under water first. Elsewhere a film lies on it, that is not as smooth. Water itself is smooth all over.
  const share = varying(wet.mul(clear).mul(clear), "wet").toVar(), film = all ? float(1) : pool.x.mul(5).add(share.mul(4)).sub(7.9).clamp(0, 1).toVar();
  const rough = pool.yz.sub(vec2(0.5, 0.2)).mul(float(1).sub(film.mul(0.75))).toVar(), moved = at.w.mul(less).clamp(-0.1, 0.1);
  // Down the picture is where `lowered` points, on a panel that lies on its side too. A film that is not smooth shows what is
  // farther down, never what is farther up: that is where one looks under the walls.
  const down: N = uniform(new THREE.Vector2()).setName("lowered"), from = screenUV.add(down.mul(rough.y.mul(0.03).add(moved))).add(down.yx.mul(rough.x.mul(0.014))).toVar();
  // What is not smooth shows a little of all that is near there.
  const wide = float(1).sub(film.mul(0.9)).mul(BLUR / TAPS.length).toVar(), tap = (n: number, k: number): N => texture(map("mirror"), from.add(down.mul(wide.mul(n))).add(down.yx.mul(wide.mul(k)))).rgb;
  const seen = TAPS.map(([n, k]) => tap(n, k)).reduce((sum, one) => sum.add(one)).mul(1 / TAPS.length).toVar();
  const fresnel = square.mul(square).mul(slant).mul(0.98).add(0.02), much = fresnel.mul(share).mul(film.mul(0.6).add(0.4)).mul(MOST_LIGHT);
  // Light adds up, and both have been on the film. This is that of `image`, back and forth.
  let mirrored = seen.mul(seen).mul(much);
  if (sun) {
    // The sun in it, as three.js has it for a surface: how many of the small slopes of the film send it here.
    const towards = colour("towards"), n = water.xyz.add(east.xyz.mul(rough.x.mul(POOL * 0.12))).add(south.xyz.mul(rough.y.mul(POOL * 0.12))), h = towards.sub(at.xyz.mul(less)).toVar(), off = cross(n, h);
    const fine = mix(0.0042, 0.0007, film).toVar(), some = fine.div(dot(off, off).div(dot(h, h)).add(fine)).toVar();
    const shine = some.mul(some).div(fine).mul(fresnel).mul(kept ? varying(sun, "shine").mul(kept.x) : varying(sun, "shine")).div(float(1).sub(slant).mul(4).add(0.12));
    mirrored = mirrored.add(colour("sun").mul(shine.mul(share).min(MOST_LIGHT)));
  }
  const bright = own.mul(own).toVar(), more = mirrored.mul(float(1).sub(bright.mul(1 / BRIGHT))).toVar(), sum = bright.add(more.mul(BRIGHT)).toVar();
  return sum.mul(sum.mul(more.add(1)).max(1e-6).inverseSqrt());
};

/** What moves, with a place and a light of its own. It is drawn as if it stood still at its origin and the camera went round it,
 *  so all that a renderer gives a program is along its axes, as is what the script says of its light (player.ts):
 *  `node0` to `node2`: what a white surface sends back in red, green and blue of a lamp, towards which it is, and of all the rest;
 *  `node3`: where the sun is, as long as the share of it that gets there, and how much of the sky is open. What bends has
 *  `poses` too: how much it is in each of the rows that are bound. */
export function bodies(lit: Lit): Nodes[] {
  const { body, mapped, ...rest } = moving(lit, positionLocal, attribute("facing"));
  /** The shadow of one: for the light that it is in, as `stand` of player.ts has that. */
  const shadow = (m: Nodes, position: N): Nodes => {
    const [red, lamp, blue, sun] = [0, 1, 2, 3].map((k): N => uniform(new THREE.Vector4()).setName(`node${k}`)), unit = number("unit"), bright = colour("sun");
    const key = lamp.xyz.add(sun.xyz.mul(bright.y)), rest = vec3(red.w, lamp.w, blue.w), lit = vec3(red.y, lamp.y, blue.y).max(0), sunlit = bright.mul(sun.y.max(0)), lean = key.xz.mul(max(key.y, key.xz.length().mul(1 / LONG)).max(1e-5).reciprocal());
    const high = position.y.mul(unit).add(colour("offset").y);
    return { name: m.name + SHADOW, layout: m.layout, perspective: false, depth: false, position: position.sub(vec3(lean.x, 0, lean.y).mul(high.div(unit))), color: varying(rest.add(lit.mul(1 - SOFT)).add(1e-5).div(rest.add(lit).add(sunlit).add(1e-5)).sqrt(), "left") };
  };
  const much: N = uniform(new THREE.Vector4()).setName("poses"), between = (name: string): N => {
    let sum: N;
    for (let n = 0; n < KEYS; n++) { const one = (attribute(keyed(name, n)) as N).mul(much["xyzw"[n]!]); sum = sum ? sum.add(one) : one; }
    return sum;
  };
  const position = between("position").xyz.toVar(), skin = moving(lit, position, between("facing").toVar()), named = (m: Nodes, name: string): Nodes => ({ ...m, name: m.name.replace(/^(mapped)?body/, name), layout: BODIES[name as "bent"], position });
  const all = [...body, ...mapped, ...skin.body.map((m) => named(m, "bent")), ...skin.mapped.map((m) => named(m, "mappedbent"))];
  return [...all, ...all.filter((m) => !m.name.endsWith(MIRRORED)).map((m) => shadow(m, m.position ?? positionLocal)), rest.rain, rest.glass, rest.shade];
}
/** All programs of it, for a place and where it faces. */
function moving(lit: Lit, position: N, facing: N): { body: Nodes[]; mapped: Nodes[]; rain: Nodes; glass: Nodes; shade: Nodes } {
  const node = [0, 1, 2, 3].map((k): N => uniform(new THREE.Vector4()).setName(`node${k}`));
  const way: N = position.mul(number("unit")).add(colour("offset")), clear = through(way, lit), haze = colour("haze").mul(float(1).sub(clear));
  const own: N = attribute("own"), sends: N = attribute("sends"), n = facing.xyz.mul(2).sub(1);
  const around = vec3(dot(n, node[0].xyz), dot(n, node[1].xyz), dot(n, node[2].xyz)).max(0).add(vec3(node[0].w, node[1].w, node[2].w)).mul(own.w), sun = colour("sun").mul(dot(n, node[3].xyz).max(0));
  const falls = around.add(sun), light = falls.add(dot(sends.mul(sends), uniform(new THREE.Vector4()).setName("moments")).mul(GLOW));
  // Its own y is up, near enough for what it mirrors.
  const to = normalize(way), across = dot(to, n).negate(), slant = float(1).sub(across.clamp(0, 1)), square = slant.mul(slant), up = to.y.add(n.y.mul(across.mul(2)));
  const share = square.mul(square).mul(slant).mul(0.96).add(0.04).mul(facing.w).mul(own.w).mul(node[3].w).mul(smoothstep(0.02, 0.45, up));
  const sky = mix(colour("zenith"), colour("horizon"), up.abs().mul(number("band")).negate().exp2());
  // Of all the light on the ground, how much comes from around: that is what a body keeps from it. The sun goes on past it.
  const above = node[1].y.max(0).add(node[1].w), lost = above.div(above.add(colour("sun").y.mul(node[3].y.max(0))).add(1e-4));
  const { whole, part, rest } = arrive(lit, own.xyz.mul(own.xyz).mul(light), float(1).sub(share).mul(clear), sky.mul(share).mul(clear).add(haze));
  // A pane hides some of what is behind it, and mirrors the sky all the same.
  const less = sends.x.mul(sends.x).mul(float(1).sub(share)), pane = arrive(lit, own.xyz.mul(own.xyz).mul(falls), less.mul(clear), sky.mul(share).mul(clear).add(haze.mul(less.add(share)))).whole;
  const pictured = texture(map(), varying(attribute("uv").mul(1 / TURN), "at")).rgb.mul(varying(part.mul(1 / FULL), "seen")).add(varying(rest, "haze"));
  const one: Nodes = { name: "body", layout: BODIES.body, perspective: true, color: varying(whole, "seen") }, two: Nodes = { name: "mappedbody", layout: BODIES.mappedbody, perspective: true, color: pictured };
  // A streak turns to the eye and is no thinner than a pixel, but shows as little as if it were. `node0`: its colour, and how
  // much it hides. It falls along FALL, and those far away are not to be told apart.
  const streak: N = attribute("streak"), beyond = way.length(), wide = max(beyond.mul(PIXEL), DROP), over = normalize(cross(vec3(...FALL), way));
  const there = streak.z.mul(node[0].w).mul(float(DROP).div(wide)).mul(smoothstep(0.4, 1.4, beyond)).mul(float(1).sub(smoothstep(4.5, 7.5, beyond))), side = varying(streak.x.mul(2).sub(1), "side");
  // A renderer has the four values for corners alone.
  const drop = varying(there, "drop").mul(float(1).sub(side.mul(side)));
  return {
    body: [one, mirrored(one, varying(image(whole), "seen"))], mapped: [two, mirrored(two, image(pictured))],
    rain: { name: "rain", layout: BODIES.rain, perspective: true, blend: "premultiplied", position: positionLocal.add(over.mul(wide.mul(streak.x.mul(2).sub(1))).div(number("unit"))), color: TSL.vec4(varying(node[0].xyz, "hue").mul(drop), drop) },
    glass: { name: "glass", layout: BODIES.glass, perspective: true, blend: "premultiplied", color: varying(TSL.vec4(pane, less.add(share)), "seen") },
    shade: { name: "shade", layout: BODIES.shade, perspective: false, depth: false, blend: "premultiplied", color: TSL.vec4(vec3(0), varying(float(1).sub(float(1).sub(attribute("dark").x.mul(lost)).max(0).sqrt()), "dark")) },
  };
}

/** What a surface sends before the air, dry and wet; how wet it is; how much of the sky is before it; and of
 *  the sun, if a vertex knows that. */
type Seen = { light: N; soaked: N; wet: N; before: N; sun?: N };
/** Between a few moments. Ground has how wet it is then in the place of what a pane has once, and is darker there already. */
function moments(count: number): Seen {
  const weights = uniform(new THREE.Vector4()).setName("moments"), at = (k: number): N => attribute(`moment${k}`);
  let light: N = at(0).xyz.mul(weights.x), wet: N = at(0).w.mul(weights.x);
  for (let k = 1; k < count; k++) {
    light = light.add(at(k).xyz.mul(weights["xyzw"[k]!]));
    wet = wet.add(at(k).w.mul(weights["xyzw"[k]!]));
  }
  return { light, soaked: light, wet, before: at(0).w };
}
/** Shares of lights, for what they are worth now: `worth0` to `worth2` are the red, green and blue of the first four. */
const priced = (sizes: number[], name: string): N => vec3(...[0, 1, 2].map((c): N => {
  let all: N;
  sizes.forEach((size, k) => {
    const root: N = attribute(`share${k}`), worth: N = uniform(new THREE.Vector4()).setName(`${name}${3 * k + c}`), part = dot(root.mul(root), size === 4 ? worth : worth.xy);
    all = all ? all.add(part) : part;
  });
  return all;
}));
function shares(count: number, sunny: boolean): Seen {
  const tint: N = attribute("tint"), own = tint.xyz.mul(tint.xyz), falls = own.mul(priced(shared(count), "worth")), wet = tint.w.mul(number("wetness"));
  // The share that a vertex has of the sun has its own colour in it, and how it faces that: this is about how much is seen.
  let sun: N;
  if (sunny) shared(count).forEach((size, k) => { const root: N = attribute(`share${k}`), much: N = uniform(new THREE.Vector4()).setName(`sunny${k}`), part = dot(root.mul(root), size === 4 ? much : much.xy); sun = sun ? sun.add(part) : part; });
  return { light: falls, soaked: falls.mul(float(1).sub(wet.mul(DARKER))), wet, before: tint.w, sun: sun?.clamp(0, 1) };
}

/** The sky where nothing is before it: its parts, as the picture of its clouds spreads them about, and the sun. */
function heavens({ clouds, sun }: Lit): N {
  let light: N = priced([4], "part");
  if (!clouds && !sun) return film(light);
  light = varying(light, "parts");
  const towards = colour("towards"), way = normalize(varying(positionLocal.mul(1 / 32000), "way")).toVar(), off = way.sub(towards);
  if (sun) light = light.add(colour("glare").mul(dot(way, towards).max(1e-6).log2().mul(sun.glare).exp2()));
  if (clouds) { const seen = texture(map("clouds"), varying(attribute("uv").mul(1 / 32000), "at")).rgb; light = light.mul(seen.mul(seen).mul(clouds)); }
  if (sun) { const edge = (sun.across / 2) ** 2, far = dot(off, off); light = light.add(colour("disc").mul(float(1).sub(smoothstep(edge * 0.7, edge * 1.35, far)))); }
  // Close to the sun it is more than a display ever shows, and squared more than half precision holds.
  return film(light.min(64));
}

/** One program for each kind of surface. `mapped` is drawn with the map of the surface in place of `map`. */
export function materials(lit: Lit): Nodes[] {
  const { plain, mapped, gloss, sky: dome } = layouts(lit), pixels = !!(lit.clouds || lit.sun), { light, soaked: under, wet, before, sun } = "shares" in lit ? shares(lit.shares, !!lit.sun) : { ...moments(lit.moments), sun: undefined };
  /** From the eye, along the scene's own axes. */
  const way: N = positionLocal.mul(number("unit")).add(colour("offset"));
  const clear = through(way, lit), haze = colour("haze").mul(float(1).sub(clear));
  // The sky in a pane: more of it the flatter one looks, and only where some of it is before the pane.
  const n: N = attribute("facing").xyz.mul(2).sub(1), to = normalize(way), across = dot(to, n).negate(), slant = float(1).sub(across.clamp(0, 1)), square = slant.mul(slant);
  const up = dot(to.add(n.mul(across.mul(2))), colour("up")), open = before.mul(smoothstep(0.02, 0.45, up)), share = square.mul(square).mul(slant).mul(0.96).add(0.04).mul(open);
  const sky = mix(colour("zenith"), colour("horizon"), up.abs().mul(number("band")).negate().exp2());
  const own = arrive(lit, light, clear, haze, true).whole, pane = arrive(lit, mix(light, sky, share), clear, haze, true).whole, smooth = varying(own, "seen");
  const mapping = (light: N): N => { const { part, rest } = arrive(lit, light, clear, haze, true); return texture(map(), varying(attribute("uv").mul(1 / REPEAT), "at")).rgb.mul(varying(part.mul(1 / FULL), "seen")).add(varying(rest, "haze")); };
  const pictured = mapping(light), wetted = under === light ? smooth : varying(arrive(lit, under, clear, haze).whole, "seen");
  // The sky is made of its own parts, up to four, and far brighter than what they light: `part0` to `part2` are theirs.
  const above = "shares" in lit ? heavens(lit) : vec3(light);
  // `color` is all of what the display gets: nothing comes after it.
  const dry: [Nodes, N][] = [
    [{ name: "plain", layout: plain, perspective: true, color: smooth }, varying(image(own), "seen")],
    [{ name: "mapped", layout: mapped, perspective: true, color: pictured }, image(pictured)],
    [{ name: "gloss", layout: gloss, perspective: true, color: varying(pane, "seen") }, varying(image(pane), "seen")],
    // All around the eye, whatever is in front of it.
    [{ name: "sky", layout: dome, perspective: false, color: pixels ? above : varying(above, "seen") }, pixels ? image(above) : varying(image("shares" in lit ? above : light), "seen")],
  ];
  return [
    ...dry.map(([m]) => m), ...dry.map(([m, color]) => mirrored(m, color)),
    ...[false, true].flatMap((near): Nodes[] => {
      const name = (own: string) => (near ? own + NEAR : own);
      return [
        ...(near ? [{ name: name("plain"), layout: plain, perspective: true, color: smooth.mul(left(way)) }, { name: name("mapped"), layout: mapped, perspective: true, color: pictured.mul(left(way)) }] : []),
        { name: name("wet"), layout: plain, perspective: true, color: soaked(wetted, way, wet, clear, { sun, marked: near }) },
        { name: name("mappedwet"), layout: mapped, perspective: true, color: soaked(under === light ? pictured : mapping(under), way, wet, clear, { sun, marked: near }) },
        // What is water all through is only there while there is some.
        { name: name("water"), layout: plain, perspective: true, color: soaked(wetted, way, wet, clear, { sun, marked: near, all: true }) },
      ];
    }),
  ];
}
