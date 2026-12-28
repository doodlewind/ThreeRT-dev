// What a game says for each picture of a prepared scene, and what it may ask about that. The game's own script is behind it:
// whatever moves, whoever plays, whatever the weather does. Whoever draws knows no more of the game than this.
//
// There is little here but types. A console compiles the script ahead of time and has no three.js there, so nothing in it may
// import that, or anything that draws (docs/SIMULATION.md). All places are in the world of the scene, y up, in metres; angles are
// in radians.

export interface Place { x: number; y: number; z: number }

/** What a script may ask of the scene. */
export interface World {
  /** Whether somebody can stand there with so much room around them. */
  inside(x: number, z: number, room: number): boolean;
  /** How high the ground is, or NOWHERE. */
  floor(x: number, z: number): number;
  /** Ends the program, on a device that has no other way out. */
  leave?(): void;
}
/** Where nobody can stand. */
export const NOWHERE = -1e6;

/** One of the scene's bodies (`describe(object, { body })`), as it is in this picture. */
export interface Shown extends Place {
  /** Which body: its place in the app's `cast`. */
  body: number;
  /** Not there at all. */
  hidden: boolean;
  /** Where its +z leads, as the eye's yaw and pitch do, and how far it leans over to its right. */
  yaw: number;
  pitch: number;
  roll: number;
  /** How it moves: which of its clips (`poses.clips`), and how far it is through that. Whole numbers are one round, and one that
   *  goes through it `once` is at its end at 1. */
  clip: number;
  phase: number;
  /** What it goes over into: another clip, how far it is through that, and how much of it there is, 0 to 1. */
  into: number;
  then: number;
  share: number;
  /** What it hangs on: one that comes before it in the list, by its place there, or -1; and which of the `joints` of that, or -1
   *  for the place that it counts from. Its own place and angles are along the axes of that then: +x to its left, y up, z
   *  ahead. So a yaw of π / 2 is straight ahead. */
  on: number;
  joint: number;
}
/** One that stands still where the world counts from. */
export const still = (body: number): Shown => ({ body, hidden: false, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, clip: 0, phase: 0, into: 0, then: 0, share: 0, on: -1, joint: -1 });
export interface Colour { r: number; g: number; b: number }
/** What the light and the air are worth, for a game whose lamps, clouds and hours change apart from each other. Colours of
 *  light are what a white surface sends back that has all of it, as three.js counts them. */
export interface Light {
  exposure: number;
  /** Towards the sun, and what it is worth to a surface that faces it. Where on its path it is goes by the picture's `at`. */
  towards: Place;
  sun: Colour;
  /** The glare around the sun, where it is brightest, and the sun itself: for an app that says it can be seen (its `sun`). */
  glare?: Colour;
  disc?: Colour;
  /** Of each part of the sky, and of each group of lamps with how much of its power it has: in the order of the app's `sky`
   *  and `lamps`. */
  sky: Colour[];
  lamps: Colour[];
  /** What the air adds before the far, and the distance at which a third of that still gets through. */
  haze: Colour;
  reach: number;
  /** How much water lies where rain gets to, and how much falls: 0 to 1. */
  wetness: number;
  rain: number;
}
/** What a picture shows. One object whose shape never changes, and its lists stay as long as they are. */
export interface Picture {
  eye: Place;
  /** It looks towards (cos yaw cos pitch, sin pitch, sin yaw cos pitch). */
  yaw: number;
  pitch: number;
  /** Degrees from top to bottom. */
  fov: number;
  /** The time: where between the app's moments it is, or the sun on its path. */
  at: number;
  /** For an app that has no moments: what its light is worth. */
  light?: Light;
  shown: Shown[];
  /** A few words on how things are, plain ASCII, for the page of an app that has `words`. */
  says?: string;
}
/** What somebody does. Sticks are -1 to 1, to the right and down. */
export interface Pad { move: { x: number; y: number }; look: { x: number; y: number }; held: number; pressed: number }
/** The buttons of a standard pad, as a browser counts them: `held & (1 << BUTTONS.south)`. */
export const BUTTONS = { south: 0, east: 1, west: 2, north: 3, l1: 4, r1: 5, l2: 6, r2: 7, select: 8, start: 9, l3: 10, r3: 11, up: 12, down: 13, left: 14, right: 15 } as const;

/** What the script itself can do with less of, by the names of the axes in the app's `quality` (docs/STATS.md): each gets the
 *  level that it is to be at, 0 for all there is. */
export type Hands = Record<string, (level: number) => void>;
/** A game's script: it is made once, and `advance` leaves in `picture` what is to be drawn next. */
export type Play = (world: World) => { picture: Picture; advance(seconds: number, pad: Pad): void; hands?: Hands };
