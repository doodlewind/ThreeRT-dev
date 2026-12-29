// How far each level goes on this console, in pieces of 90 m ahead of the car: the finest to the first number, the middle one
// to the second, the coarsest to the third. In the forest what stands on a piece has up to 250,000 triangles, and nobody
// sees far: there the levels end sooner.
export const ROAD = [3, 8, 24], ROAD_WOODS = [2, 5, 24]
/** The second of the woods' is from the middle of a piece on. */
export const THINGS = [2, 5, 20], THINGS_WOODS = [1, 3, 20], THINGS_WOODS_LATE = 2
