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
 *  by the square of the distance, as three.js's FogExp2 does. */
export type Lit = ({ moments: number } | { shares: number }) & { squared?: boolean };
/** Moments that a vertex can hold: a uniform has a weight for each. And lights: four to a word, and two beside its place. */
export const MOST = 4, LIGHTS = 10;
/** How many lights each of its attributes `share0`, `share1`... has. */
export const shared = (lights: number) => { const words = Math.max(1, Math.ceil((lights - 2) / 4)); return [...Array(words).fill(4), ...(lights > 4 * words ? [2] : [])] as number[]; };
/** What wet ground loses of its colour, if the program does it: dress.py has that in the looks of its moments. */
export const DARKER = 0.5;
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
export function layouts(lit: Lit): Record<"plain" | "mapped" | "gloss" | "wet" | "mappedwet", Layout> {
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
    plain, mapped, wet: plain, mappedwet: mapped,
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

/** AgX and the display's curve, as `film` has it, in dot products. */
const film = (light: N): N => {
  const [a, b, c, d, less] = FILM.curve, by = (m: readonly number[], v: N): N => vec3(...[0, 3, 6].map((r) => dot(vec3(m[r]!, m[r + 1]!, m[r + 2]!), v)));
  const x = by(FILM.into, light);
  return by(FILM.out, x.mul(x.mul(a).add(b)).sub(less).div(x.mul(x.mul(c).add(d)).add(1)).max(0)).clamp(0, 1);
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
 *  `node3`: where the sun is, as long as the share of it that gets there, and how much of the sky is open. What bends has
 *  `poses` too: how much it is in each of the rows that are bound. */
export function bodies(lit: Lit): Nodes[] {
  const { body, mapped, ...rest } = moving(lit, positionLocal, attribute("facing"));
  const much: N = uniform(new THREE.Vector4()).setName("poses"), between = (name: string): N => {
    let sum: N;
    for (let n = 0; n < KEYS; n++) { const one = (attribute(keyed(name, n)) as N).mul(much["xyzw"[n]!]); sum = sum ? sum.add(one) : one; }
    return sum;
  };
  const position = between("position").xyz.toVar(), skin = moving(lit, position, between("facing").toVar()), named = (m: Nodes, name: string): Nodes => ({ ...m, name: m.name.replace(/^(mapped)?body/, name), layout: BODIES[name as "bent"], position });
  return [...body, ...mapped, ...skin.body.map((m) => named(m, "bent")), ...skin.mapped.map((m) => named(m, "mappedbent")), rest.rain, rest.glass, rest.shade];
}
/** All programs of it, for a place and where it faces. */
function moving(lit: Lit, position: N, facing: N): { body: Nodes[]; mapped: Nodes[]; rain: Nodes; glass: Nodes; shade: Nodes } {
  const node = [0, 1, 2, 3].map((k): N => uniform(new THREE.Vector4()).setName(`node${k}`));
  const way: N = position.mul(number("unit")).add(colour("offset")), clear = through(way, lit), haze = colour("haze").mul(float(1).sub(clear));
  const own: N = attribute("own"), sends: N = attribute("sends"), n = facing.xyz.mul(2).sub(1), ways = TSL.vec4(n, 1) as N;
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
  return {
    body: [one, mirrored(one, varying(image(body), "seen"))], mapped: [two, mirrored(two, image(pictured))],
    rain: { name: "rain", layout: BODIES.rain, perspective: true, blend: "premultiplied", position: positionLocal.add(over.mul(wide.mul(streak.x.mul(2).sub(1))).div(number("unit"))), color: TSL.vec4(varying(node[0].xyz, "hue").mul(drop), drop) },
    glass: { name: "glass", layout: BODIES.glass, perspective: true, blend: "premultiplied", color: varying(TSL.vec4(pane, less.add(share)), "seen") },
    shade: { name: "shade", layout: BODIES.shade, perspective: true, blend: "premultiplied", color: TSL.vec4(vec3(0), varying(attribute("dark").x.mul(clear).mul(lost), "dark")) },
  };
}

/** What a surface looks like on the display before the air, dry and wet; how wet it is; and how much of the sky is before it. */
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
/** Shares of lights, for what they are worth now: `worth0` to `worth2` are the red, green and blue of the first four. */
const priced = (sizes: number[], name: string): N => vec3(...[0, 1, 2].map((c): N => {
  let all: N;
  sizes.forEach((size, k) => {
    const root: N = attribute(`share${k}`), worth: N = uniform(new THREE.Vector4()).setName(`${name}${3 * k + c}`), part = dot(root.mul(root), size === 4 ? worth : worth.xy);
    all = all ? all.add(part) : part;
  });
  return all;
}));
function shares(count: number): Seen {
  const tint: N = attribute("tint"), own = tint.xyz.mul(tint.xyz), falls = own.mul(priced(shared(count), "worth")), wet = tint.w.mul(number("wetness"));
  return { light: film(falls), soaked: film(falls.mul(float(1).sub(wet.mul(DARKER)))), wet, before: tint.w };
}

/** One program for each kind of surface. `mapped` is drawn with the map of the surface in place of `map`. */
export function materials(lit: Lit): Nodes[] {
  const { plain, mapped, gloss } = layouts(lit), { light, soaked: under, wet, before } = "shares" in lit ? shares(lit.shares) : moments(lit.moments);
  /** From the eye, along the scene's own axes. */
  const way: N = positionLocal.mul(number("unit")).add(colour("offset"));
  const clear = through(way, lit), haze = colour("haze").mul(float(1).sub(clear));
  // The sky in a pane: more of it the flatter one looks, and only where some of it is before the pane.
  const n: N = attribute("facing").xyz.mul(2).sub(1), to = normalize(way), across = dot(to, n).negate(), slant = float(1).sub(across.clamp(0, 1)), square = slant.mul(slant);
  const up = dot(to.add(n.mul(across.mul(2))), colour("up")), open = before.mul(smoothstep(0.02, 0.45, up)), share = square.mul(square).mul(slant).mul(0.96).add(0.04).mul(open);
  const sky = mix(colour("zenith"), colour("horizon"), up.abs().mul(number("band")).negate().exp2());
  const own = light.mul(clear).add(haze), pane = mix(light, sky, share).mul(clear).add(haze), smooth = varying(own, "seen");
  const mapping = (light: N): N => texture(map(), varying(attribute("uv").mul(1 / REPEAT), "at")).rgb.mul(varying(light.mul(clear).mul(1 / FULL), "seen")).add(varying(haze, "haze")), pictured = mapping(light);
  // The sky is made of its own parts, up to four, and far brighter than what they light: `part0` to `part2` are theirs.
  const above = "shares" in lit ? film(priced([4], "part")) : vec3(light);
  // `color` is all of what the display gets: nothing comes after it.
  const dry: [Nodes, N][] = [
    [{ name: "plain", layout: plain, perspective: true, color: smooth }, varying(image(own), "seen")],
    [{ name: "mapped", layout: mapped, perspective: true, color: pictured }, image(pictured)],
    [{ name: "gloss", layout: gloss, perspective: true, color: varying(pane, "seen") }, varying(image(pane), "seen")],
    // All around the eye, whatever is in front of it.
    [{ name: "sky", layout: plain, perspective: false, color: varying(above, "seen") }, varying(image("shares" in lit ? above : light), "seen")],
  ];
  return [
    ...dry.map(([m]) => m), ...dry.map(([m, color]) => mirrored(m, color)),
    { name: "wet", layout: plain, perspective: true, color: soaked(under === light ? smooth : varying(under.mul(clear).add(haze), "seen"), way, wet, clear) },
    { name: "mappedwet", layout: mapped, perspective: true, color: soaked(under === light ? pictured : mapping(under), way, wet, clear) },
  ];
}
