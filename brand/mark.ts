// ThreeRT's mark, "Three bounces", and the only place that says what it looks like.
//
// The mesh is three.js's triangle: equilateral, tilted as three.js draws it. Inside it runs a closed path of light:
// three.js's own inner triangle, which is also the shortest billiard orbit a triangle has. It bounces three times and
// leaves each edge at the angle it arrived. When the mark moves, the three bounces slide along the edges, and the path
// leaves afterimages (threert.dev, at the end of the page).
//
// The path is light, so it is a line and never a filled triangle, at any size.
//
// Whoever draws the mark takes it from here: TypeScript imports this file, everything else is written by
// brand/build.ts (SVG, Android, Swift, C#, Objective-C, pictures). Do not copy the numbers; brand/test finds them.

export type Point = readonly [number, number];
export type Triangle = readonly [Point, Point, Point];
/** One way to draw it: the mesh in the 64-unit box, and how wide the two lines are. */
export interface Drawing { mesh: Triangle; meshLine: number; pathLine: number }

export const BOX = 64;
/** The mark. From about 40 px. */
export const MARK: Drawing = { mesh: [[18.39, 59.5], [4.78, 4.5], [59.22, 20.21]], meshLine: 3.2, pathLine: 3.2 };
/** For 16 to 40 px: heavier lines, and the mesh a little smaller so that they stay in the box. */
export const SMALL: Drawing = { mesh: [[18.89, 58.5], [5.77, 5.5], [58.23, 20.64]], meshLine: 4.4, pathLine: 5 };
/** On the move, large: finer lines, for the afterimages. */
export const MOVING: Drawing = { mesh: MARK.mesh, meshLine: 2, pathLine: 1.8 };

export const COLOR = { bone: "#ECE8E1", ember: "#FF6A13", tungsten: "#FFB454", filament: "#FFEBC4", glow: "#FFAD4E" } as const;
/** On a light page: ink for the mesh, deeper light. */
export const COLOR_ON_LIGHT = { bone: "#111215", ember: "#C2410C", tungsten: "#EA7A0C", filament: "#F5A524" } as const;

/** The triangle inscribed in `mesh` whose corners have each gone `u` of the way along their edge: 0 is the mesh, 0.5 the
 *  path of light at rest, 1 the mesh again, 1.5 the path a third of a turn on. */
export function inscribed(mesh: Triangle, u: number): Triangle {
  const at = (s: number): Point => { const r = s % 3, i = Math.floor(r), f = r - i, a = mesh[i], b = mesh[(i + 1) % 3]; return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]; };
  return [at(u), at(1 + u), at(2 + u)];
}
export const pathOf = (mesh: Triangle): Triangle => inscribed(mesh, 0.5);
export const middle = (t: Triangle): Point => [(t[0][0] + t[1][0] + t[2][0]) / 3, (t[0][1] + t[1][1] + t[2][1]) / 3];
/** The light runs from the first bounce (ember) to the second (filament), tungsten half way. */
export const lightAxis = (mesh: Triangle): [Point, Point] => { const p = pathOf(mesh); return [p[0], p[1]]; };

/** A turn of a third, as threert.dev plays it. */
export const TURN = { ms: 1700, ghosts: 10, lag: 0.034, ghostLine: 0.6, ghostOpacity: 0.6, fade: 1.5 } as const;
const clamp = (t: number) => Math.max(0, Math.min(1, t));
export const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
/** Where the path is `t` of the way through a turn, and its afterimages from the newest to the oldest. */
export function turning(t: number, { ghosts, lag }: { ghosts: number; lag: number } = TURN): { u: number; ghosts: { u: number; opacity: number }[] } {
  const u = 0.5 + ease(clamp(t));
  return { u, ghosts: Array.from({ length: ghosts }, (_, k) => ({ u: 0.5 + ease(clamp(t - (k + 1) * lag)), opacity: TURN.ghostOpacity * (1 - k / ghosts) ** TURN.fade })).filter((g) => u - g.u >= 0.003) };
}
