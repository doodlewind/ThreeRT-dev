// A prepared scene: what stands still in it, once, for every device. Nothing here says how it will be drawn. It holds
// everything any of them has a use for, and each folds it into what it has room for (runs.ts has what they share). The
// numbers are in the coordinates of the group that was prepared, the light as shares that a renderer multiplies with
// what the sky, the sun and the lamps are worth at the moment.
//
// Two files: a plan (JSON) and its bytes. Every array starts at a multiple of four.

type Vec3 = [number, number, number];
export type ArrayRef = { type: keyof typeof kinds; at: number; count: number };
const kinds = { f32: Float32Array, u32: Uint32Array, i32: Int32Array, u16: Uint16Array, i16: Int16Array, u8: Uint8Array };
type Numbers = Float32Array | Uint32Array | Int32Array | Uint16Array | Int16Array | Uint8Array;

/** What a channel of the light is a share of. */
export type Channel = {
  /** `sky`: of the whole of one part of the sky. `lamps`: of what a group sends out, straight and by way of other surfaces;
   *  `lamps-sent`: only the latter. `sun`: the cosine to it at one place of its path, 0 where something is in the way;
   *  `sun-sent`: what other surfaces send on then. `lamp`: how much of one lamp there is to see. */
  kind: "sky" | "lamps" | "sun" | "sun-sent" | "lamps-sent" | "lamp";
  /** The part of the sky, the group, the place of the sun or the lamp. */
  of: number;
  /** A byte is 255 times the square root of the share of this. */
  full: number;
};
/** The ways that a surface in the air can face. */
export const FACES = 6;
/** What the three.js material says, for renderers that do not run the app: they have shaders of their own for it. */
/** `map`: the name of its picture. `sends`: that is one of what it sends out too, or of that alone. */
export type Look = { color: Vec3; emissive: Vec3; intensity: number; roughness: number; metalness: number; opacity: number; map?: string; flipY?: false; sends?: "too" | "alone" };
export type SurfaceRecord = {
  key: string;
  /** What is seen from both sides, a flag: two layers of triangles, back to back, each in the light of its side. Backs of
   *  these must not be drawn. */
  sheets?: true;
  look: Look; thin: boolean; textured: boolean; meshes: string[];
  /** The group of lamps that what it sends out goes with. Without one it always does. */
  lamps?: string;
  /** Before and after what no camera sees was left out. */
  before: number; triangles: number;
  vertices: number;
  position: ArrayRef; normal: ArrayRef; color: ArrayRef; uv: ArrayRef; light: ArrayRef; index: ArrayRef;
  /** Six numbers a run (RUN in runs.ts): first index, indices, group that made it, group that replaces it, first cluster, clusters. */
  runs: ArrayRef; boxes: ArrayRef;
  /** Seven numbers a group (GROUP in runs.ts): the box around what it replaces, and its error. */
  groups: ArrayRef;
  /** Of each run: how much of it something right over it hides, 255 for all (under.ts). Files from before have none. */
  under?: ArrayRef;
  /** Triangles of each cluster. */
  clusters: ArrayRef;
  /** Of each triangle: 1 if it is seen from its front alone, 3 if from behind too. For renderers that leave out backs. */
  sides: ArrayRef;
  /** The number of its first run among all. */
  first: number;
};
/** What moves as one (body.ts), in its own coordinates: +y is up. */
export type BodyRecord = {
  name: string;
  /** All that it takes up in any of its poses. */
  box: number[];
  /** It goes through `poses` in so many seconds; 0 for one that is stiff. */
  poses: number; seconds: number;
  /** The ways in which it moves, one after the other among its poses, and whether each has an end. None: it is one that has none. */
  clips?: { name: string; count: number; once?: true }[];
  /** Where something can hang on it: for each pose three numbers for each name. */
  joints?: { names: string[]; data: ArrayRef };
  /** The error of each level in metres, from the finest on. The others are of the same vertices. */
  levels: number[];
  /** By surface. Places and normals of all vertices in the first pose, then in the next. `open`: how much of what is around
   *  gets to a vertex, past the rest of the body and the ground it stands on. `ranges`: first index and indices, by level.
   *  `pictured`: its first so many levels go along the seams of its map. In the others a triangle may have corners in several
   *  parts of that, so a map says something at the corners only. */
  parts: { key: string; look: Look; lamps?: string; thin: boolean; textured: boolean; pictured: number; vertices: number; position: ArrayRef; normal: ArrayRef; color: ArrayRef; uv: ArrayRef; open: ArrayRef; index: ArrayRef; ranges: number[] }[];
  /** How much of the light from above the ground under it loses, at places in rows along x and then z. */
  shade: { from: [number, number]; step: [number, number]; size: [number, number]; data: ArrayRef };
};
export type Plan = {
  version: 1;
  /** What this was made from: the same scene, facts and tool give the same. */
  source: string;
  bytes: number;
  world: number[];
  sky: string[]; groups: string[];
  suns: { at: number; towards: Vec3 }[];
  /** Place in the world, candela, reach in metres, group. */
  lamps: number[][];
  channels: Channel[];
  /** The colour that light has once a surface has sent it on, with a luminance of 1, on average. The channels have none. And how
   *  much of the light of the sky has been sent on: the first number less the second times all that there is of it. */
  sent?: { colour: Vec3; sky: [number, number] };
  surfaces: SurfaceRecord[];
  runs: number;
  within: { area: [number, number, number, number]; eyes: [number, number] };
  /** Squares of the ground in the world: a row for each that a camera can be in, counted from 1 (0: none), and in each row a
   *  byte for each run: how large it is at most in the picture (low four bits), and how large what its shadow falls on.
   *  `ground`: how high the ground is in each row's square, in the world. `eyes`: places a camera can be at in each, as many
   *  for all (STANDS in sight.ts). Files from before have none. */
  sight: { square: number; from: [number, number]; size: [number, number]; smallest: number; table: ArrayRef; codes: ArrayRef; ground: ArrayRef; eyes?: ArrayRef };
  /** The light over the ground, at breast height: for each square, facing +x, -x, +y, -y, +z and -z, all channels but the sun
   *  itself and single lamps; then the lamps that can be seen, and how much of the sun at each of its places. Files from before
   *  have no `suns`, and say nothing of the last. */
  air?: { square: number; from: [number, number]; size: [number, number]; height: number; channels: Channel[]; suns?: number; data: ArrayRef };
  /** The ground as finely as the app has asked for, in rows along x and then z, from the first place on. Twice a height over
   *  `low` in units of `unit`, counted from 1, and one more where somebody can stand. 0 where nobody knows how high it is. */
  ground?: { step: number; from: [number, number]; size: [number, number]; low: number; unit: number; data: ArrayRef };
  /** What moves about in it. */
  bodies?: BodyRecord[];
};

/** Collects the arrays of a file. */
export class Bytes {
  readonly parts: Uint8Array[] = [];
  size = 0;
  add(a: Numbers): ArrayRef {
    const type = (Object.keys(kinds) as (keyof typeof kinds)[]).find((k) => a instanceof kinds[k])!, bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength), ref: ArrayRef = { type, at: this.size, count: a.length };
    this.parts.push(bytes);
    this.size += bytes.length;
    const rest = -this.size & 3;
    if (rest) { this.parts.push(new Uint8Array(rest)); this.size += rest; }
    return ref;
  }
}
/** An array of a prepared scene, without copying it. */
export function view<A extends Numbers = Numbers>(data: ArrayBufferLike, { type, at, count }: ArrayRef, offset = 0): A {
  return new kinds[type](data as ArrayBuffer, offset + at, count) as unknown as A;
}
