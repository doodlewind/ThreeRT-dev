// How a console draws a prepared scene that has only its light to change: once in TSL, for all of them. Their GPUs have no
// time to add light up, so a vertex brings what it looks like at a few moments, as the display shows it (dress.py), and
// a program mixes those. programs.ts compiles them: for the RSX, the SGX and the QPUs of VideoCore IV.
//
// What they read besides the vertices is the same on all three: `unit` and `offset` of a block from its renderer, and by
// name what walk.ts submits.
import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import type { Layout, Nodes } from "threert-vc4/tsl";

// biome-ignore lint: TSL's own types reject swizzles of untyped attributes.
type N = any;
const { attribute, dot, mix, normalize, positionLocal, texture, uniform, varying, vec3, float, smoothstep } = TSL as N;

/** Moments that a vertex can hold: a uniform has a weight for each. */
export const MOST = 4;
/** Steps of a texture coordinate from one repeat to the next. */
export const REPEAT = 512;
/** What a map holds of the surface's own colour: half is all of it, and the rest goes by the display's curve. */
export const FULL = 0.5;

const number = (name: string): N => uniform(0).setName(name), colour = (name: string): N => uniform(new THREE.Vector3()).setName(name);

/** The vertices. All of them begin alike, so one renderer's buffers do for all materials. */
export function layouts(moments: number): Record<"plain" | "mapped" | "gloss", Layout> {
  if (!(moments >= 1 && moments <= MOST)) throw new Error(`${moments} moments: one to ${MOST} fit in a vertex`);
  const attributes: Layout["attributes"] = { position: { word: 0, format: "i16", size: 3 } };
  for (let k = 0; k < moments; k++) attributes[`moment${k}`] = { word: 2 + k, format: "u8n", size: 4 };
  const word = 2 + moments;
  return {
    plain: { words: word, attributes },
    mapped: { words: word + 1, attributes: { ...attributes, uv: { word, format: "i16", size: 2 } } },
    gloss: { words: word + 1, attributes: { ...attributes, facing: { word, format: "u8n", size: 4 } } },
  };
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
  const map = new THREE.Texture();
  map.name = "map";
  // `color` is all of what the display gets: nothing comes after it.
  return [
    { name: "plain", layout: plain, perspective: true, color: varying(light.mul(clear).add(haze), "seen") },
    { name: "mapped", layout: mapped, perspective: true, color: texture(map, varying(attribute("uv").mul(1 / REPEAT), "at")).rgb.mul(varying(light.mul(clear).mul(1 / FULL), "seen")).add(varying(haze, "haze")) },
    { name: "gloss", layout: gloss, perspective: true, color: varying(mix(light, sky, share).mul(clear).add(haze), "seen") },
    // All around the eye, whatever is in front of it.
    { name: "sky", layout: plain, perspective: false, color: varying(vec3(light), "seen") },
  ];
}
