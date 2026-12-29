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
 *  `sun`: one sees it, as wide as so many radians, with a glare around it that fades as this power of the angle's cosine.
 *  `suns`: which of the shares are of the sun, at places of its path: the first and how many. `skies`: how many shares before all
 *  others are of parts of the sky. `local`: how much of what a part of the picture is brighter or darker than the `middle` the eye
 *  makes up for, and the most of that, in powers of two. `relief`: some maps have that. */
export type Lit = ({ moments: number } | { shares: number; skies?: number; suns?: readonly [first: number, count: number] }) & { squared?: boolean; clouds?: number; sun?: { across: number; glare: number }; local?: { strength: number; shadows: number; highlights: number; middle: number }; relief?: boolean };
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
/** Steps of a turn that a corner's byte has for the way its map lies: twice, once for each side it is seen from. */
export const TURNS = 128;
/** What a map holds of the surface's own colour: half is all of it, and the rest goes by the display's curve. */
export const FULL = 0.5;

const number = (name: string): N => uniform(0).setName(name), colour = (name: string): N => uniform(new THREE.Vector3()).setName(name);

/** The map of whatever is drawn, or a picture that all share. */
const map = (name = "map") => Object.assign(new THREE.Texture(), { name });

/** Whether this light can be worked out in every pixel where it is the sun's: a vertex has its shares of that apart from all others. */
export const exact = (lit: Lit): lit is Extract<Lit, { shares: number }> => "shares" in lit && !!lit.suns?.[1];
/** The vertices. All of them begin alike, so one renderer's buffers do for all materials. `fine`: with where they face. */
export function layouts(lit: Lit, fine = false): Record<"plain" | "mapped" | "gloss" | "wet" | "mappedwet" | "water" | "sky" | "carved" | "carvedwet" | "carveddry", Layout> {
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
  const facing = ({ words, attributes }: Layout): Layout => ({ words: words + 1, attributes: { ...attributes, facing: { word: words, format: "u8n", size: 4 } } });
  const least: Layout = { words: word, attributes }, most: Layout = { words: word + 1, attributes: { ...attributes, uv: { word, format: "i16", size: 2 } } };
  const [plain, mapped] = fine && exact(lit) ? [facing(least), facing(most)] : [least, most];
  // What gets wet has the same vertices, so that it can be drawn as if it were dry.
  return { plain, mapped, wet: plain, mappedwet: mapped, carved: mapped, carvedwet: mapped, carveddry: mapped, water: plain, sky: lit.clouds ? most : least, gloss: facing(least) };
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

/** AgX and the display's curve, as `film` has it. `grey` is of all three colours: how bright it is, before that. */
const shot = (light: N): { seen: N; grey: N } => {
  const { a, b, less, much, off } = FILM, all = brightness(light).toVar(), x = light.add(all).toVar(), y = x.sub(less).mul(x.mul(x.add(a)).add(b).inverseSqrt()).toVar();
  return { seen: y.mul(much).sub(dot(y, vec3(...off))).clamp(0, 1), grey: all };
};
const brightness = (light: N): N => dot(light, vec3(...FILM.grey)), film = (light: N): N => shot(light).seen;

/** What gets to the eye, on the display: `keep` of what a surface sends, and what comes from beside it, `much` of `beside`. `part`,
 *  times `times`, and `rest` are those two in it, for a map that changes the first alone. Light adds up before the film sees it,
 *  but the looks of an app's moments have been on the film: `ready`. */
const arrive = (lit: Lit, light: N, keep: N, beside: N, { much, ready }: { much?: N; ready?: boolean } = {}): { whole: N; part(times: number): N; rest: N } => {
  const more = much ? beside.mul(much) : beside;
  if ("moments" in lit) { const part = (ready ? light : film(light)).mul(keep); return { whole: part.add(more), part: (times) => part.mul(times), rest: more }; }
  const { seen, grey } = shot(light.mul(keep).add(more)), whole = seen.toVar(), less = (much ? brightness(beside).mul(much) : brightness(beside)).div(grey.max(1e-6)).toVar();
  return { whole, part: (times) => whole.mul(float(times).sub(less.mul(times))), rest: whole.mul(less) };
};

/** How much gets through the air between. `air`: how fast it hides what is behind it, for a base of two. */
const through = (way: N, { squared }: Lit): N => { const far = dot(way, way); return (squared ? far : far.sqrt()).mul(number("air")).negate().exp2(); };

/** A program as it draws into the picture of what wet ground mirrors: its name ends in `.m`. */
export const MIRRORED = ".m";
const mirrored = (m: Nodes): Nodes => ({ ...m, name: m.name + MIRRORED });
/** That picture has colours of the display, for which the film has made little of what is far brighter than white. In a dark street
 *  that is what one sees in the ground: light itself, for the square of such a colour, is square / (BRIGHT - square). */
const BRIGHT = 1.08, MOST_LIGHT = 1 / (BRIGHT - 1);

/** What bodies keep from the ground around the eye is one more picture, seen from above: how much is left there, on the display.
 *  A body has a program that draws its shadow into that, whose name ends in `.s`: all of it in one plane at its feet, along the
 *  one light that most of its light comes from. For these a renderer counts `offset` from the ground below the body. After them
 *  comes `shade`: what that keeps from the sky. */
export const SHADOW = ".s";
/** What bends has one that is only for its place, for the picture of what the sun sees. */
export const CAST = ".c";
/** The farthest that a shadow gets for a metre of height. */
const LONG = 2.2;
/** How much of all light that is not the sun's a shadow takes, where most comes from one side: a lamp is not alone, and an opening is wide. */
const SOFT = 0.6;
/** And a program of ground with that picture on it: its name ends in `.n`. */
export const NEAR = ".n";
/** A program for what is far: for the sky far from the sun, where one sees none of the glare around it (../src/dome.rs), and where the
 *  sun is worked out in every pixel (`reached`) for what is farther than that. */
export const FAR = ".f";
/** So much of the ground's own colour is left. `over0` and `over1` lead to a place of the picture, and `over2` to the height over
 *  the ground before the eye: no shadow gets up a wall like that. */
const left = (way: N): N => {
  const row = (n: number): N => { const v = uniform(new THREE.Vector4()).setName(`over${n}`); return dot(way, v.xyz).add(v.w); };
  const at = varying(vec3(row(0), row(1), row(2)), "over").toVar();
  return texture(map("over"), at.xy).rgb.sub(1).mul(float(1.6).sub(at.z.mul(1.5)).clamp(0, 1)).add(1).toVar();
};
/** What is drawn into that picture ends in a circle, and not at its edge: there all is left, and beyond it too. */
const inside = (): N => { const out = screenUV.mul(2).sub(1).toVar(); return float(1).sub(dot(out, out)).mul(4).clamp(0, 1); };

/** A film that is not smooth shows a little of all that is near the place where a smooth one shows one thing. That is a picture of
 *  its own, `soft`, and a renderer draws it in two steps, each with a program of its name. `small` is the mirror's, four times
 *  smaller, with all of it in. From that comes `soft`, which goes so far down in it and to both sides, as shares of a picture, at so
 *  many places. It never goes up: there one looks under the walls. Light adds up: `small` has the root of it, as a share of the
 *  most there is, and `soft` is of colours again. */
const SMEAR = { down: 0.07, aside: 0.016, places: [6, 3] } as const;
export const softened = (): Nodes[] => {
  const sheet = (name: string, color: N): Nodes => ({ name, layout: SHEET, perspective: false, depth: false, clip: TSL.vec4(attribute("position").xy, 0, 1), color });
  const added = (from: string, places: { at: N; much: number }[], light: (square: N) => N): N => {
    const all = places.reduce((sum, { much }) => sum + much, 0);
    return places.map(({ at, much }): N => { const c = texture(map(from), screenUV.add(at)).rgb; return light(c.mul(c)).mul(much / all); }).reduce((sum: N, one: N) => sum.add(one)).toVar();
  };
  const pixel = vec2(number("screen.invX"), number("screen.invY")), down: N = uniform(new THREE.Vector2()).setName("lowered"), [rows, columns] = SMEAR.places;
  const all = added("mirror", [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([x, y]) => ({ at: pixel.mul(vec2(x! / 4, y! / 4)), much: 1 })), (square) => square.div(vec3(BRIGHT).sub(square)).mul(1 / MOST_LIGHT));
  // Less of what is far down.
  const near = added("small", [...Array(rows * columns).keys()].map((n) => {
    const y = (Math.floor(n / columns) + 0.5) / rows, x = (n % columns) - (columns - 1) / 2;
    return { at: down.mul(y * SMEAR.down).add(down.yx.mul(x * SMEAR.aside * (0.5 + y))), much: 1.5 - y };
  }), (square) => square).mul(MOST_LIGHT);
  return [sheet("small", all.max(0).sqrt()), sheet("soft", near.mul(BRIGHT).div(near.add(1)).max(0).sqrt())];
};
/** Four corners of a picture, from -1 to 1. */
export const SHEET: Layout = { words: 2, attributes: { position: { word: 0, format: "i16", size: 3 } } };
/** Metres from one repeat of the pools to the next (dress.py, `pools`). */
export const POOL = 12;
/** The film of water on ground, that mirrors what is above it: what one sees there, as the display shows that, and `much` of its
 *  light; how much water there is at all, and how smooth it is, from 0 to 1; how it leans; the way to the eye; and what points up,
 *  east and south. The renderer brings the
 *  pictures `mirror`, for an eye below the ground, and `soft`, how large a pixel is, and `lowered`: how far something a metre above
 *  the ground and a metre away moves in them. The script says where the ground is: `water` is what points up from it, and how high
 *  the eye is over it; `east` and `south` lead to the picture of the pools. */
const pooled = (way: N, share: N, { all, sunny }: { all?: boolean; sunny?: boolean } = {}): Film => {
  const [water, east, south] = axes(), vec4 = TSL.vec4 as N, near = 1 / 64, sun = sunny && level(colour("towards"));
  // Along a triangle all of these are even; what depends on the angle is not, and near the eye triangles are large.
  const at = varying(sun ? vec4(level(way).mul(near), sun.z) : vec4(way.mul(near), dot(way, water!.xyz).add(water!.w).mul(near)), "film"), high = water!.w.mul(near);
  const less = dot(at.xyz, at.xyz).inverseSqrt().toVar(), up = (sun ? at.z.add(high) : at.w).mul(less).toVar(), slant = up.sub(high.mul(less)).add(1).clamp(0, 1).toVar(), square = slant.mul(slant);
  const lies = vec2(dot(way, east!.xyz).add(east!.w), dot(way, south!.xyz).add(south!.w)), place = varying(sun ? vec4(lies, sun.xy) : lies, "pool"), pool = texture(map("pools"), sun ? place.xy : place).rgb.toVar();
  // Low ground is under water first. Elsewhere a film lies on it, that is not as smooth. Water itself is smooth all over.
  const film = all ? float(1) : pool.x.add(share.mul(0.8)).mul(5).sub(7.9).clamp(0, 1).toVar();
  const rough = pool.yz.sub(vec2(0.5, 0.2)).mul(float(1).sub(film.mul(0.75))).toVar(), moved = up.clamp(-0.1, 0.1);
  // Down the picture is where `lowered` points, on a panel that lies on its side too. A film that is not smooth shows what is
  // farther down, never what is farther up: that is where one looks under the walls.
  const down: N = uniform(new THREE.Vector2()).setName("lowered"), from = screenUV.add(down.mul(rough.y.mul(0.03).add(moved))).add(down.yx.mul(rough.x.mul(0.014))).toVar();
  const sharp = texture(map("mirror"), from).rgb, seen = all ? sharp : mix(texture(map("soft"), from).rgb, sharp, film);
  const fresnel = square.mul(square).mul(slant).mul(0.98).add(0.02), much = fresnel.mul(share).mul(all ? 1 : film.mul(0.6).add(0.4)).toVar();
  return { seen, much, share, film, rough, ...(sun && { eye: at.xyz.mul(less).negate(), sun: vec3(place.zw, at.w) }) };
};
/** `eye` and `sun`: towards those, along the ground's own axes, where it is asked for. */
type Film = { seen: N; much: N; share: N; film: N; rough: N; eye?: N; sun?: N };
const axes = (): N[] => ["water", "east", "south"].map((name): N => uniform(new THREE.Vector4()).setName(name));
/** A direction along the axes of the ground: to its east, to its south, and up from it. */
const level = (to: N): N => { const [water, east, south] = axes(); return vec3(dot(to, east!.xyz).mul(POOL), dot(to, south!.xyz).mul(POOL), dot(to, water!.xyz)); };
/** Ground that is wet: its own colour, and over it that film. `wide` is for a GPU that works on all colours of a pixel with one
 *  instruction, as those of the PS3 and the Vita do. */
const soaked = (surface: N, way: N, wet: N, clear: N, { all, marked, wide }: { all?: boolean; marked?: boolean; wide?: boolean } = {}): N => {
  const own = marked ? surface.clamp(0, 1).mul(left(way)) : surface, { seen, much } = pooled(way, varying(wet.mul(clear).mul(clear), "wet").toVar(), { all });
  // Light adds up, and both have been on the film. Of each colour, `square` / `lack` is its light, and that of both goes back.
  if (wide) {
    const c = own.clamp(0, 1).toVar(), lack = (square: N): N => vec3(BRIGHT).sub(square).toVar(), square = c.mul(c).toVar(), other = seen.mul(seen).toVar(), lacks = lack(square), lacked = lack(other);
    // Half precision has nothing between that and zero.
    const both = square.mul(lacked).add(other.mul(much).mul(lacks)).max(6.2e-5).toVar();
    return both.mul(both.mul(both.add(lacks.mul(lacked))).inverseSqrt()).mul(Math.sqrt(BRIGHT));
  }
  // Where each colour is work of its own: how bright they are together is right for grey ones, and of a colour each has
  // as much as it has of the light. `a` and `b` are the two for a BRIGHT of 1, `lack` what their squares lack to that, and the
  // root is of `light` of both, and back.
  const bright = (c: N): N => c.x.add(c.y).add(c.z).mul(1 / 3 / Math.sqrt(BRIGHT)), lack = (c: N): N => float(1).sub(c.mul(c)).toVar();
  const a = bright(own).min(0.96).toVar(), b = bright(seen).toVar(), lackA = lack(a), lackB = lack(b), gets = much.mul(lackA).toVar();
  const light = a.mul(a).mul(lackB).add(b.mul(b).mul(gets)).toVar(), k = light.mul(light.add(lackA.mul(lackB))).max(1e-7).inverseSqrt().toVar(), keeps = a.mul(lackB).mul(k);
  // What fits into a byte is said by a clamp: a compiler can work on all colours at once then.
  return (marked ? own.mul(keeps.clamp(0, 1)) : own.mul(keeps).clamp(0, 1)).add(seen.mul(b.mul(gets).mul(k).clamp(0, 1)));
};

/** The sun in every pixel (`fine`), for a GPU with the time for that: what a corner says of it is then as far away as a shadow of
 *  the sun has an edge that one sees. A renderer draws what the sun sees, as a picture of depths, `sunlit`: near the eye in its
 *  left half, and farther with less detail in the right one. `cast0` to `cast2` lead from a place to the left one, along the axes
 *  of what is drawn, `cast3` from there to the right one, and `cast4` has how much deeper that is there, one over the square of
 *  how far from the eye one can go by either, and what makes `cast2` as long as one, and lead to the sun. This is how much of the
 *  sun gets to a place. `more` goes along from the corners. */
const reached = (way: N, more: N): { lit: N; more: N } => {
  const row = (n: number): N => uniform(new THREE.Vector4()).setName(`cast${n}`), to = (n: number): N => dot(way, row(n).xyz).add(row(n).w);
  const at = varying(TSL.vec4(to(0), to(1), to(2), more), "cast").toVar(), edge = at.xy.mul(vec2(2, 1)).sub(0.5).abs().toVar();
  const from: N = (TSL as N).select(max(edge.x, edge.y).lessThan(0.49), at.xyz, vec3(at.xy.mul(row(3).xy).add(row(3).zw), at.z.add(row(4).x))).toVar();
  return { lit: texture(map("sunlit"), from.xy).compare(from.z), more: at.w };
};
/** Farther away it is what the corners know. */
const beyond = (way: N): N => dot(way, way).mul((uniform(new THREE.Vector4()).setName("cast4") as N).y).sub(0.55).mul(1 / 0.45).clamp(0, 1);
/** Where the sun is, along the axes of what is drawn: up in that picture. */
const sunwards = (): N => (uniform(new THREE.Vector4()).setName("cast2") as N).xyz.mul((uniform(new THREE.Vector4()).setName("cast4") as N).z);
/** How far the eye opens for a part of the picture with this light, at the corners: ThreeRT's `localGain` looks at what is around a
 *  pixel, and corners are that far apart. */
const opened = (light: N, { local }: Lit): N => local ? brightness(light).mul(1 / local.middle).max(1e-3).log2().mul(-local.strength).clamp(-local.highlights, local.shadows).exp2().toVar() : float(1);
const squared = (texel: N): N => texel.mul(texel).mul(1 / FULL ** 2);
/** Light in a pixel, before the film: `rest` is that of all but the sun, and `sun` that of the sun where nothing is before it, of which
 *  corners have `kept`. What bodies keep from the ground is of `rest` alone, as they are in the picture of depths too. */
const daylight = (way: N, { rest, sun, kept, gain }: { rest: N; sun: N; kept: N; gain: N }, { marked, texel, leans, opens }: { marked?: boolean; texel?: N; leans?: N; opens?: N } = {}): { light: N; lit: N; gain: N } => {
  const vec4 = TSL.vec4 as N, some = varying(vec4(rest, kept), "rest").toVar(), all = varying(vec4(sun, beyond(way)), "sunny").toVar(), { lit: seen, more } = reached(way, gain), lit = mix(seen, some.w, all.w).toVar();
  let light = some.xyz;
  if (marked) { const much = left(way); light = light.mul(much.mul(much)); }
  if (opens) light = light.mul(opens);
  light = light.add(all.xyz.mul(leans ? lit.mul(leans) : lit));
  if (texel) light = light.mul(squared(texel));
  return { light: light.toVar(), lit, gain: more };
};
/** Close to the sun, and where water mirrors it, light is more than a display ever shows, and squared more than half precision holds. */
const MOST_FILMED = 64;
/** Back from a colour of the display to the light that the film made it of, near enough. */
const unfilmed = (seen: N): N => { const square = seen.mul(seen).toVar(); return square.div(vec3(BRIGHT).sub(square)).mul(0.64); };
/** The sun itself in a film of water, as wide as that is rough: a lobe of GGX around where the water would have to lean, with what
 *  a surface keeps from itself, and in one division with what it mirrors at that angle (Schlick's, as a fraction). */
const sparkle = ({ film, rough, eye, share, sun }: Film, lit: N): N => {
  const square = mix(0.04, 0.005, film).toVar(), half = eye.add(sun).toVar(), off = half.xy.div(half.z.max(0.01)).sub(rough.mul(0.1)).toVar();
  const falls = sun.z.max(0), seen = eye.z.max(0).add(0.01).toVar(), round = dot(half, half).mul(0.25).toVar(), much = round.mul(250).add(40).mul(round).add(1).toVar();
  const gets = much.mul(0.02).add(0.48).div(falls.mul(seen).mul(2).add(square.mul(falls.add(seen))).add(0.002).mul(much));
  // Half precision ends at 65504.
  const peak = square.div(square.mul(square).add(dot(off, off))).min(160).toVar();
  return colour("sun").mul(peak.mul(gets).min(250).mul(peak).mul(falls.mul(lit).mul(share)).min(60));
};
/** Each program of ground and walls so, dry and wet, and with what bodies keep from it. */
function sunlit(lit: Extract<Lit, { shares: number }>): Nodes[] {
  const { plain, mapped } = layouts(lit, true), way: N = positionLocal.mul(number("unit")).add(colour("offset")), clear = through(way, lit), tint: N = attribute("tint"), wet = tint.w.mul(number("wetness"));
  const veil = colour("haze").mul(float(1).sub(clear)).toVar(), sizes = shared(lit.shares), [first, many] = lit.suns!;
  const others = priced([...parted(sizes, 0, first), ...parted(sizes, first + many, lit.shares)], "worth");
  // What the corners have of the sun, that is seen from there and what the ground sends on of it, and what they would have in all of it.
  const baked = summed(parted(sizes, first, first + many), (k) => `sunny${k}`).mul((uniform(new THREE.Vector4()).setName("sunlight") as N).w).toVar(), facing: N = attribute("facing"), full = dot(facing.xyz.mul(2).sub(1), sunwards()).max(0).mul(facing.w.mul(facing.w)).toVar();
  const sent = max(baked.sub(full), baked.min(full.mul(0.15))).toVar(), kept = baked.sub(sent).div(full.max(0.004)).clamp(0, 1);
  const light = (soaks: boolean, up?: N) => {
    const own = tint.xyz.mul(tint.xyz).mul(soaks ? clear.mul(float(1).sub(wet.mul(DARKER))) : clear).toVar(), rest = own.mul(others.add(colour("sun").mul(sent))).toVar(), sun = own.mul(colour("sun")).mul(full).toVar();
    const gain = opened(rest.add(sun.mul(kept)).add(veil), lit), beside: N = varying(TSL.vec4(veil.mul(gain), up ?? wet.mul(clear).mul(clear)), "haze").toVar();
    return { light: { rest: rest.mul(gain), sun: sun.mul(gain), kept, gain }, beside };
  };
  /** What the packer says of a surface's relief (`corners` of dress.py): how deep it is, and how its picture is turned from what is
   *  level there. Walls have that in their corners, as turns and for which side; ground once, from the south. This is how much of
   *  the sun, over that on a flat one, comes from where the picture has its right and its up, and how much of the sky from there. */
  const laid = (ground: boolean): { sun: N; up: N } => {
    const part: N = uniform(new THREE.Vector4()).setName("part"), n = facing.xyz.mul(2).sub(1).toVar(), from: N = ground ? axes()[2]!.xyz.mul(POOL) : colour("up");
    const falls = dot(n, sunwards()).toVar(), high = dot(n, from).toVar(), over = float(1.0004).sub(high.mul(high)).max(4e-4).inverseSqrt().toVar();
    const along = dot(n, cross(sunwards(), from)).mul(over).toVar(), up = dot(sunwards(), from).sub(high.mul(falls)).mul(over).toVar();
    const turned: N = ground ? part.y : tint.w.mul((255 / TURNS) * 2 * Math.PI), side: N = ground ? part.z : (TSL as N).select(tint.w.lessThan(0.5), 1, -1), c = turned.cos().toVar(), s = turned.sin().toVar();
    return { sun: vec2(c.mul(along).add(s.mul(up)), c.mul(up).sub(s.mul(along)).mul(side)).mul(part.x.div(falls.max(0.08))), up: c.mul(side).mul(part.x).mul(float(1).sub(high.mul(high))).mul(over) };
  };
  const relief = (sun: N, up?: N): { texel: N; leans: N; opens?: N } => {
    const at = varying(TSL.vec4(attribute("uv").mul(1 / REPEAT), sun), "at").toVar(), n = texture(map("relief"), at.xy).rg.mul(2).sub(1).toVar();
    return { texel: texture(map(), at.xy).rgb.toVar(), leans: dot(n, at.zw).add(1).clamp(0, 3), opens: up && n.y.mul(up).add(1) };
  };
  const texel = (): N => texture(map(), varying(attribute("uv").mul(1 / REPEAT), "at")).rgb.toVar();
  const program = (name: string, layout: Layout, marked: boolean, water?: { all?: boolean }, carved?: "wall" | "ground"): Nodes => {
    const lies = carved && laid(carved === "ground"), up = carved === "wall";
    const { light: corner, beside } = light(!!water, up ? lies!.up.mul(0.7) : undefined), { light: own, lit, gain } = daylight(way, corner, { marked, ...(lies ? relief(lies.sun, up ? beside.w : undefined) : { texel: layout === mapped ? texel() : undefined }) });
    let sum = own.add(beside.xyz);
    if (water) { const film = pooled(way, beside.w, { ...water, sunny: true }); sum = sum.add(unfilmed(film.seen).mul(film.much.mul(gain))).add(sparkle(film, lit.mul(gain))); }
    return { name: marked ? name + NEAR : name, layout, perspective: true, color: film(water ? sum.min(MOST_FILMED) : sum) };
  };
  /** Where the sun's own picture has ended: only what the corners know, with little left for the pixels. A film of water is even there. */
  const distant = (name: string, layout: Layout, water?: { all?: boolean }): Nodes => {
    const vec4 = TSL.vec4 as N, { light: { rest, sun, kept, gain }, beside } = light(!!water), own = rest.add(sun.mul(kept)).toVar(), pixels = layout === mapped || water;
    if (!pixels) return { name: name + FAR, layout, perspective: true, color: varying(film(own.add(veil.mul(gain))), "seen") };
    let sum: N, more: N = veil.mul(gain);
    if (water) {
      const eye = normalize(level(way)).negate().toVar(), much = wet.mul(clear).mul(clear).toVar(), smooth = water.all ? 1 : 0.25;
      const slant = float(1).sub(eye.z).clamp(0, 1).toVar(), square = slant.mul(slant), fresnel = square.mul(square).mul(slant).mul(0.98).add(0.02);
      const seen = unfilmed(texture(map(water.all ? "mirror" : "soft"), screenUV).rgb), glint = sparkle({ seen: float(0), much: float(0), share: much, film: float(smooth), rough: vec2(0), eye, sun: level(colour("towards")) }, kept.mul(gain)).min(MOST_FILMED);
      const last = varying(vec4(more.add(glint), fresnel.mul(much).mul(water.all ? 1 : smooth * 0.6 + 0.4).mul(gain)), "beside").toVar();
      more = last.xyz.add(seen.mul(last.w));
    } else more = varying(more, "beside");
    const at = varying(own, "rest");
    sum = layout === mapped ? at.mul(squared(texel())) : at;
    return { name: name + FAR, layout, perspective: true, color: film(water ? sum.add(more).min(MOST_FILMED) : sum.add(more)) };
  };
  const far = [distant("plain", plain), distant("mapped", mapped), distant("wet", plain, {}), distant("mappedwet", mapped, {}), distant("water", plain, { all: true })];
  return [...far, ...[false, true].flatMap((marked) => [program("plain", plain, marked), program("mapped", mapped, marked), program("wet", plain, marked, {}), program("mappedwet", mapped, marked, {}), program("water", plain, marked, { all: true }), ...(lit.relief ? [program("carved", mapped, marked, undefined, "wall"), program("carvedwet", mapped, marked, {}, "ground"), program("carveddry", mapped, marked, undefined, "ground")] : [])])];
}

/** What moves, with a place and a light of its own. It is drawn as if it stood still at its origin and the camera went round it,
 *  so all that a renderer gives a program is along its axes, as is what the script says of its light (player.ts):
 *  `node0` to `node2`: what a white surface sends back in red, green and blue of a lamp, towards which it is, and of all the rest;
 *  `node3`: where the sun is, as long as the share of it that gets there, and how much of the sky is open. What bends has
 *  `poses` too: how much it is in each of the rows that are bound. */
export function bodies(lit: Lit, fine = false): Nodes[] {
  fine &&= exact(lit);
  const { body, mapped, ...rest } = moving(lit, positionLocal, attribute("facing"), fine);
  /** The shadow of one: for the light that it is in, as `stand` of player.ts has that. */
  const shadow = (m: Nodes, position: N): Nodes => {
    const [red, lamp, blue, sun] = [0, 1, 2, 3].map((k): N => uniform(new THREE.Vector4()).setName(`node${k}`)), unit = number("unit"), bright = colour("sun");
    // The sun's is another picture where that is `fine`.
    const key = fine ? lamp.xyz : lamp.xyz.add(sun.xyz.mul(bright.y)), rest = vec3(red.w, lamp.w, blue.w), lit = vec3(red.y, lamp.y, blue.y).max(0), sunlit = fine ? vec3(0) : bright.mul(sun.y.max(0)), lean = key.xz.mul(max(key.y, key.xz.length().mul(1 / LONG)).max(1e-5).reciprocal());
    const high = position.y.mul(unit).add(colour("offset").y);
    return { name: m.name + SHADOW, layout: m.layout, perspective: false, depth: false, position: position.sub(vec3(lean.x, 0, lean.y).mul(high.div(unit))), color: float(1).sub(varying(float(1).sub(rest.add(lit.mul(1 - SOFT)).add(1e-5).div(rest.add(lit).add(sunlit).add(1e-5)).sqrt()), "lost").mul(inside())) };
  };
  const much: N = uniform(new THREE.Vector4()).setName("poses"), between = (name: string): N => {
    let sum: N;
    for (let n = 0; n < KEYS; n++) { const one = (attribute(keyed(name, n)) as N).mul(much["xyzw"[n]!]); sum = sum ? sum.add(one) : one; }
    return sum;
  };
  const position = between("position").xyz.toVar(), skin = moving(lit, position, between("facing").toVar(), fine), named = (m: Nodes, name: string): Nodes => ({ ...m, name: m.name.replace(/^(mapped)?body/, name), layout: BODIES[name as "bent"], position });
  const all = [...body, ...mapped, ...skin.body.map((m) => named(m, "bent")), ...skin.mapped.map((m) => named(m, "mappedbent"))];
  // What bends is only in its place for a program of its own.
  const depth: Nodes[] = fine ? [{ name: `bent${CAST}`, layout: BODIES.bent, position, perspective: true, color: vec3(0) }, { name: `mappedbent${CAST}`, layout: BODIES.mappedbent, position, perspective: true, color: vec3(0) }] : [];
  return [...all, ...all.filter((m) => !m.name.endsWith(MIRRORED)).map((m) => shadow(m, m.position ?? positionLocal)), ...depth, rest.rain, rest.glass, rest.shade];
}
/** All programs of it, for a place and where it faces. */
function moving(lit: Lit, position: N, facing: N, fine: boolean): { body: Nodes[]; mapped: Nodes[]; rain: Nodes; glass: Nodes; shade: Nodes } {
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
  const above = node[1].y.max(0).add(node[1].w), lost = fine ? float(1) : above.div(above.add(colour("sun").y.mul(node[3].y.max(0))).add(1e-4));
  const { whole, part, rest } = arrive(lit, own.xyz.mul(own.xyz).mul(light), float(1).sub(share).mul(clear), sky.mul(share).mul(clear).add(haze));
  // A pane hides some of what is behind it, and mirrors the sky all the same.
  const less = sends.x.mul(sends.x).mul(float(1).sub(share)), pane = arrive(lit, own.xyz.mul(own.xyz).mul(falls), less.mul(clear), sky.mul(share).mul(clear).add(haze.mul(less.add(share)))).whole;
  const pictured = texture(map(), varying(attribute("uv").mul(1 / TURN), "at")).rgb.mul(varying(part(1 / FULL), "seen")).add(varying(rest, "haze"));
  const one: Nodes = { name: "body", layout: BODIES.body, perspective: true, color: varying(whole, "seen") }, two: Nodes = { name: "mappedbody", layout: BODIES.mappedbody, perspective: true, color: pictured };
  const day = (m: Nodes, texel?: N): Nodes => {
    if (!fine) return m;
    const bare = own.xyz.mul(own.xyz).mul(float(1).sub(share)).mul(clear).toVar(), kept = dot(node[3].xyz, node[3].xyz).sqrt().toVar(), rest = bare.mul(light.sub(sun)).toVar(), all = bare.mul(colour("sun")).mul(dot(n, sunwards()).max(0)).toVar();
    const beside = sky.mul(share).mul(clear).add(haze).toVar(), gain = opened(rest.add(all.mul(kept)).add(beside), lit);
    return { ...m, color: film(daylight(way, { rest: rest.mul(gain), sun: all.mul(gain), kept, gain }, { texel }).light.add(varying(beside.mul(gain), "beside"))) };
  };
  // A streak turns to the eye and is no thinner than a pixel, but shows as little as if it were. `node0`: its colour, and how
  // much it hides. It falls along FALL, and those far away are not to be told apart.
  const streak: N = attribute("streak"), beyond = way.length(), wide = max(beyond.mul(PIXEL), DROP), over = normalize(cross(vec3(...FALL), way));
  const there = streak.z.mul(node[0].w).mul(float(DROP).div(wide)).mul(smoothstep(0.4, 1.4, beyond)).mul(float(1).sub(smoothstep(4.5, 7.5, beyond))), side = varying(streak.x.mul(2).sub(1), "side");
  // A renderer has the four values for corners alone.
  const drop = varying(there, "drop").mul(float(1).sub(side.mul(side)));
  return {
    body: [day(one), mirrored(one)], mapped: [day(two, texture(map(), varying(attribute("uv").mul(1 / TURN), "at")).rgb.toVar()), mirrored(two)],
    rain: { name: "rain", layout: BODIES.rain, perspective: true, blend: "premultiplied", position: positionLocal.add(over.mul(wide.mul(streak.x.mul(2).sub(1))).div(number("unit"))), color: TSL.vec4(varying(node[0].xyz, "hue").mul(drop), drop) },
    glass: { name: "glass", layout: BODIES.glass, perspective: true, blend: "premultiplied", color: varying(TSL.vec4(pane, less.add(share)), "seen") },
    shade: { name: "shade", layout: BODIES.shade, perspective: false, depth: false, blend: "premultiplied", color: TSL.vec4(vec3(0), varying(float(1).sub(float(1).sub(attribute("dark").x.mul(lost)).max(0).sqrt()), "dark").mul(inside())) },
  };
}

/** What a surface sends before the air, dry and wet; how wet it is; and how much of the sky is before it. */
type Seen = { light: N; soaked: N; wet: N; before: N };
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
/** At most hours some lights are out, and a program without them is shorter: `.d` has no lamps, for the day, and `.e` no sun, for
 *  the evening. A renderer that has those takes them when the script says so (`lit` in player.ts). */
export const HOURS = ["", ".d", ".e"] as const;
type Hours = (typeof HOURS)[number];
/** The components of each of a vertex's attributes `share0`, `share1`... that hold the lights from one number to another. */
const parted = (sizes: number[], from: number, to: number): { k: number; of: string }[] => sizes.flatMap((size, k) => {
  const first = sizes.slice(0, k).reduce((a, b) => a + b, 0), of = "xyzw".slice(Math.max(0, from - first), Math.max(0, Math.min(size, to - first)));
  return of ? [{ k, of }] : [];
});
/** The sum of some of them, each times what `row` has for it. */
const summed = (parts: { k: number; of: string }[], row: (k: number) => string): N => parts.map(({ k, of }): N => {
  const root: N = (attribute(`share${k}`) as N)[of], much: N = (uniform(new THREE.Vector4()).setName(row(k)) as N)[of];
  return of.length > 1 ? dot(root.mul(root), much) : root.mul(root).mul(much);
}).reduce((sum: N, one: N) => (sum ? sum.add(one) : one), undefined);
/** Shares of lights, for what they are worth now: `worth0` to `worth2` are the red, green and blue of the first four. */
const priced = (parts: { k: number; of: string }[], name: string): N => vec3(...[0, 1, 2].map((c) => summed(parts, (k) => `${name}${3 * k + c}`)));
function shares(lit: Extract<Lit, { shares: number }>, hours: Hours): Seen {
  const tint: N = attribute("tint"), own = tint.xyz.mul(tint.xyz), wet = tint.w.mul(number("wetness")), sizes = shared(lit.shares), [first, many] = lit.suns ?? [lit.shares, 0];
  const others = [...parted(sizes, 0, hours === ".d" ? lit.skies! : first), ...(hours === ".d" ? [] : parted(sizes, first + many, lit.shares))];
  // The sun has one colour wherever it is.
  const sun = many && hours !== ".e" ? summed(parted(sizes, first, first + many), (k) => `sunny${k}`) : undefined, falls = priced(others, "worth"), light = own.mul(sun ? falls.add(colour("sunlight").mul(sun)) : falls);
  return { light, soaked: light.mul(float(1).sub(wet.mul(DARKER))), wet, before: tint.w };
}

/** The sky where nothing is before it: its parts, as the picture of its clouds spreads them about, and the sun, or without that. */
function heavens(lit: Lit, far = false, fine = false): N {
  const { clouds, sun } = lit, bright = clouds ?? 1, parts = priced([{ k: 0, of: "xyzw" }], "part").mul(bright);
  if (!clouds && !sun) return film(parts);
  const towards = colour("towards"), near = sun && !far;
  let light: N = varying(fine ? parts.mul(opened(parts.mul(1 / bright), lit)) : parts, "parts"), way: N;
  if (near) { way = normalize(varying(positionLocal.mul(1 / 32000), "way")).toVar(); light = light.add(colour("glare").mul(bright).mul(dot(way, towards).max(1e-6).log2().mul(sun.glare).exp2())); }
  if (clouds) { const seen = texture(map("clouds"), varying(attribute("uv").mul(1 / 32000), "at")).rgb; light = light.mul(seen.mul(seen)); }
  if (near) { const off = way.sub(towards), edge = (sun.across / 2) ** 2; light = light.add(colour("disc").mul(float(1).sub(smoothstep(edge * 0.7, edge * 1.35, dot(off, off))))); }
  return film(light.min(MOST_FILMED));
}

/** One program for each kind of surface. `mapped` is drawn with the map of the surface in place of `map`. `short`: and those for
 *  some hours alone, and for the sky far from the sun. `wide`: see `soaked`, and `fine`: `reached`. */
export function materials(lit: Lit, { short, wide, fine }: { short?: boolean; wide?: boolean; fine?: boolean } = {}): Nodes[] {
  const hours = short && "shares" in lit && lit.suns?.[1] ? HOURS : HOURS.slice(0, 1), sky = heaven(lit, false, fine && exact(lit)), far = "sun" in lit && short ? heaven(lit, true) : [];
  const own = fine && exact(lit) ? sunlit(lit) : [], named = new Set(own.map((m) => m.name));
  // In a mirror, and in a pane, light of corners will do.
  return [...own, ...hours.flatMap((hours) => surfaces(lit, hours, wide).filter((m) => !named.has(m.name)).map((m): Nodes => ({ ...m, name: m.name + hours, layout: fine ? layouts(lit, true)[m.name.split(".")[0] as "plain"] : m.layout }))), ...sky, ...far.map((m): Nodes => ({ ...m, name: m.name + FAR }))];
}
/** All around the eye, whatever is in front of it: made of its own parts, up to four, and far brighter than what they light. `part0`
 *  to `part2` are theirs. */
function heaven(lit: Lit, far = false, fine = false): Nodes[] {
  const pixels = !!(lit.clouds || lit.sun), light = "shares" in lit ? heavens(lit, far, fine) : vec3(moments(lit.moments).light);
  const one: Nodes = { name: "sky", layout: layouts(lit).sky, perspective: false, color: pixels ? light : varying(light, "seen") };
  return [one, mirrored(one)];
}
function surfaces(lit: Lit, hours: Hours, wide?: boolean): Nodes[] {
  const { plain, mapped, gloss } = layouts(lit), { light, soaked: under, wet, before } = "shares" in lit ? shares(lit, hours) : moments(lit.moments);
  /** From the eye, along the scene's own axes. */
  const way: N = positionLocal.mul(number("unit")).add(colour("offset"));
  const clear = through(way, lit), air = { much: float(1).sub(clear).toVar(), ready: true }, haze = colour("haze");
  // The sky in a pane: more of it the flatter one looks, and only where some of it is before the pane.
  const n: N = attribute("facing").xyz.mul(2).sub(1), to = normalize(way), across = dot(to, n).negate(), slant = float(1).sub(across.clamp(0, 1)), square = slant.mul(slant);
  const up = dot(to.add(n.mul(across.mul(2))), colour("up")), open = before.mul(smoothstep(0.02, 0.45, up)), share = square.mul(square).mul(slant).mul(0.96).add(0.04).mul(open);
  const sky = mix(colour("zenith"), colour("horizon"), up.abs().mul(number("band")).negate().exp2());
  const own = arrive(lit, light, clear, haze, air).whole, pane = arrive(lit, mix(light, sky, share), clear, haze, air).whole, smooth = varying(own, "seen");
  const mapping = (light: N): N => { const { part, rest } = arrive(lit, light, clear, haze, air); return texture(map(), varying(attribute("uv").mul(1 / REPEAT), "at")).rgb.mul(varying(part(1 / FULL), "seen")).add(varying(rest, "haze")); };
  const pictured = mapping(light), wetted = under === light ? smooth : varying(arrive(lit, under, clear, haze, air).whole, "seen");
  // `color` is all of what the display gets: nothing comes after it.
  const dry: Nodes[] = [
    { name: "plain", layout: plain, perspective: true, color: smooth },
    { name: "mapped", layout: mapped, perspective: true, color: pictured },
    { name: "gloss", layout: gloss, perspective: true, color: varying(pane, "seen") },
  ];
  return [
    ...dry, ...dry.map(mirrored),
    ...[false, true].flatMap((near): Nodes[] => {
      const name = (own: string) => (near ? own + NEAR : own);
      return [
        ...(near ? [{ name: name("plain"), layout: plain, perspective: true, color: smooth.clamp(0, 1).mul(left(way)) }, { name: name("mapped"), layout: mapped, perspective: true, color: pictured.clamp(0, 1).mul(left(way)) }] : []),
        { name: name("wet"), layout: plain, perspective: true, color: soaked(wetted, way, wet, clear, { marked: near, wide }) },
        { name: name("mappedwet"), layout: mapped, perspective: true, color: soaked(under === light ? pictured : mapping(under), way, wet, clear, { marked: near, wide }) },
        // What is water all through is only there while there is some.
        { name: name("water"), layout: plain, perspective: true, color: soaked(wetted, way, wet, clear, { marked: near, all: true, wide }) },
      ];
    }),
  ];
}
