import { vec3 } from "three/tsl";

/** From where a point of a mesh is to where it was in the last frame, in the space of the mesh: nothing, unless a
 *  drawing pipeline that moves vertices says otherwise. The velocity of rigid draws adds it. */
export const cameFrom = vec3(0, 0, 0);
/** The same in the axes of the world, for the motion of the lighting and of an upscaler. */
export const cameFromInWorld = vec3(0, 0, 0);
