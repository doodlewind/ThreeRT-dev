// What an app knows about its scene and nobody can work out from it: what never moves, along which path a light can go,
// which lamps are switched together, where a camera can be. Said once, about the three.js objects themselves. Which device
// makes what of it is not the app's to say. What is not declared is taken to be able to do anything: that costs speed,
// and is never wrong.
import type { Object3D } from "three/webgpu";

type Place = { x: number; y: number; z: number };
export type Facts = {
  /** Of a light. `"freely"`: anywhere, so nothing about it can be worked out ahead. A path: only there. `towards` leads
   *  from the scene to the light, in the world, at each of `at`: numbers that the app gives its places, as hours. */
  moves?: "freely" | { at: readonly number[]; towards(at: number): Place };
  /** Of a light that stays where it is: its colour and power change. Lights of one group change together. */
  changes?: "power";
  group?: string;
  /** Of a light that comes from the whole sky: its parts that change apart from each other, each with how bright it is
   *  towards a direction in the world. The app names them. */
  sky?: Record<string, (towards: Place) => number>;
  /** Of a mesh that lights others: how much for a texture coordinate, as a share of what `group`'s lamps are worth. What its
   *  material sends out goes with `group` too, and a mesh that only shines itself has just that. */
  glow?: number | ((u: number, v: number) => number);
  /** Of a mesh: what lies behind it can be seen. By default what its material says. */
  thin?: boolean;
  /** Of a mesh: what it shares with others that can be drawn as one with it. By default its material. */
  surface?: string;
  /** Errors in its shape count this many times over: letters, faces. */
  importance?: number;
  /** Of a mesh whose material has a `map`: how bright that is on average, as linear light. Pictures are not opened here, and
   *  this is for the light that it sends on. 1 if nothing is said. */
  mapped?: number;
  /** Of a mesh: many small loose parts that are seen as one: leaves, grass, gravel. From afar there are fewer and larger ones. */
  crowd?: boolean;
  /** Of an object: it moves as one, with all that hangs on it, and where to is not known. It is prepared by itself, in its own
   *  coordinates, for wherever it gets: +y is up, and with `lookAt` it goes towards +z. The name is that of what it looks
   *  like. Objects of one name are alike, and the first is prepared. */
  body?: string;
  /** Of a body: it is not stiff, but goes through so many poses, over and over, in so many seconds. `set` puts it into one
   *  of them, by its bones or anything else that moves its corners. With `clips` it has several ways to move, one after the
   *  other in the count: how many poses each has. One that goes through them `once` has an end, and does not come round. */
  poses?: { count: number; seconds: number; set(pose: number): void; clips?: Readonly<Record<string, number | { count: number; once: true }>> };
  /** Of a body: places on it that something else can hang on, by name. They are followed through its poses. */
  joints?: Readonly<Record<string, Object3D>>;
  /** Of a camera: where it can be. The area is x and z in the world, `floor` the height it stands over, or nothing where
   *  nobody gets to. `eyes` are the least and the largest height over that. `ground`: what a game's script asks of it, at places
   *  so many metres apart from the area's first corner on: where somebody can stand is where `floor` is something, and `height`
   *  is for a game that knows more of the ground than that, as a road that nobody walks on. That may have an area of its own. */
  within?: {
    area: readonly [x0: number, z0: number, x1: number, z1: number]; floor(x: number, z: number): number | undefined; eyes: readonly [number, number];
    ground?: { step: number; height?(x: number, z: number): number | undefined; area?: readonly [x0: number, z0: number, x1: number, z1: number] };
  };
};

const known = new WeakMap<Object3D, Facts>();
/** Says something about an object. What was said before stays, if it is not said anew. */
export function describe<O extends Object3D>(object: O, facts: Facts): O {
  known.set(object, { ...known.get(object), ...facts });
  return object;
}
export const factsOf = (object: Object3D): Facts => known.get(object) ?? {};
