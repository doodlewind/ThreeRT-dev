// What a game says for each picture of a prepared scene, and what it may ask about that. The game's own script is behind it:
// whatever moves, whoever plays, whatever the weather does. Whoever draws knows no more of the game than this.
//
// These are types alone. A console compiles the script ahead of time and has no three.js there, so nothing in it may import
// that, or anything that draws (docs/SIMULATION.md). All places are in the world of the scene, y up, in metres; angles are
// in radians.

export interface Place { x: number; y: number; z: number }

/** What a script may ask of the scene. */
export interface World {
  /** Whether somebody can stand there with so much room around them. */
  inside(x: number, z: number, room: number): boolean;
  /** How high the ground is, or NOWHERE. */
  floor(x: number, z: number): number;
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
  /** How far it is through its poses: whole numbers are one round. */
  phase: number;
}
/** What a picture shows. One object whose shape never changes, and its lists stay as long as they are. */
export interface Picture {
  eye: Place;
  /** It looks towards (cos yaw cos pitch, sin pitch, sin yaw cos pitch). */
  yaw: number;
  pitch: number;
  /** Degrees from top to bottom. */
  fov: number;
  /** The time: where between the app's moments it is. */
  at: number;
  shown: Shown[];
}
/** What somebody does. Sticks are -1 to 1, to the right and down. */
export interface Pad { move: { x: number; y: number }; look: { x: number; y: number }; held: number; pressed: number }
/** The buttons of a standard pad, as a browser counts them: `held & (1 << BUTTONS.south)`. */
export const BUTTONS = { south: 0, east: 1, west: 2, north: 3, l1: 4, r1: 5, l2: 6, r2: 7, select: 8, start: 9, l3: 10, r3: 11, up: 12, down: 13, left: 14, right: 15 } as const;

/** A game's script: it is made once, and `advance` leaves in `picture` what is to be drawn next. */
export type Play = (world: World) => { picture: Picture; advance(seconds: number, pad: Pad): void };
