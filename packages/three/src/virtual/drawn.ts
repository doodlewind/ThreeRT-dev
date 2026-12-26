import { uint } from "three/tsl";

/** What a pixel shows, for a picture of the clusters: the number of the triangle in the pool, `CLUSTER_TRIANGLES` to a cluster, and that of
 *  the instance in its draw. A material with `userData.threeRTDrawn` may read them; in any other draw they are nought. */
export const drawnTriangle = uint(0);
export const drawnInstance = uint(0);
