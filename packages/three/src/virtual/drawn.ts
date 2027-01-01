import { uint, vec3 } from "three/tsl";

/** What a pixel shows, for a picture of the clusters: the number of the triangle in the pool, `CLUSTER_TRIANGLES` to a cluster, and that of
 *  the instance in its draw. A material with `userData.threeRTDrawn` may read them; in any other draw they are nought.
 *  What a ray meets has a triangle too. */
export const drawnTriangle = uint(0);
export const drawnInstance = uint(0);
/** Where in the triangle that is: how much of each corner, one at the corner and nought on the side across from it. */
export const drawnCorners = vec3(0);
