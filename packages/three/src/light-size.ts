// What both renderers take from a light beside what Three.js knows about it. Three.js draws every light as a point;
// rays give it a size, which decides how soft its shadows are.
import type * as THREE from "three";

/** The full angle of a distant light in degrees: the sun as it is seen from the earth. `userData.angularDiameter` overrides it. */
export const sunDiameter = 0.5357;
/** The radius of a point or spot light in world units, a bulb in metres. `userData.radius` overrides it. */
export const lampRadius = 0.025;

const own = (value: unknown, end = Infinity) => typeof value === "number" && value >= 0 && value < end ? value : undefined;

/** The size that the application gives a light, or undefined without a usable one. */
export const ownDiameter = (light: THREE.Object3D) => own(light.userData?.angularDiameter, 180);
export const ownRadius = (light: THREE.Object3D) => own(light.userData?.radius);

/** Where a point or spot light ends, zero for nowhere. An endless range is the same as none. */
export const lightRange = ({ distance }: { distance: number }) => distance > 0 && distance < Infinity ? distance : 0;
