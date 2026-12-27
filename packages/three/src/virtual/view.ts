// What the camera looks at, for the store: detail outside of the picture is seen by nobody.
import * as THREE from "three/webgpu";

/** Metres round the eye in which it does not matter where one looks: a head turns faster than a disk reads. */
const CLOSE = 30;
/** Radians beside the picture in which everything is as good as in it, and over which it falls off then. */
const MARGIN = 0.12, FALL = 0.6;
/** Seconds that a turn is followed ahead. */
const AHEAD = 0.6;

export class ViewCone {
  private readonly eye = new THREE.Vector3();
  private readonly ahead = new THREE.Vector3(0, 0, -1);
  private readonly last = new THREE.Vector3();
  private readonly to = new THREE.Vector3();
  /** Half of the angle of a cone round the whole picture, and what is added to it while the camera turns. */
  private half = Math.PI;
  private turn = 0;

  update(camera: THREE.PerspectiveCamera, dt: number) {
    const e = camera.matrixWorld.elements, p = camera.projectionMatrix.elements;
    this.last.copy(this.ahead);
    this.eye.set(e[12], e[13], e[14]);
    this.ahead.set(-e[8], -e[9], -e[10]).normalize();
    this.half = Math.atan(Math.hypot(1 / p[0], 1 / p[5]));
    const speed = dt > 0 ? this.last.angleTo(this.ahead) / dt : 0;
    // A cut is not a turn. A turn that ends is forgotten slowly: the next one mostly follows.
    this.turn = speed > 20 ? 0 : Math.max(this.turn * Math.exp(-dt * 2), Math.min(1.2, speed * AHEAD));
  }

  /** 0 in the picture, up to 1 well beside it. */
  beside(center: THREE.Vector3, radius: number): number {
    const d = this.to.copy(center).sub(this.eye).length();
    if (d < radius + CLOSE) return 0;
    const angle = Math.acos(THREE.MathUtils.clamp(this.to.dot(this.ahead) / d, -1, 1)) - Math.asin(radius / d);
    return THREE.MathUtils.clamp((angle - this.half - MARGIN - this.turn) / FALL, 0, 1);
  }
}

/** How much coarser things may be where memory is short by the factor `short`: those beside the picture go first, up to
 *  `most`, and only then the picture itself. */
export function share(short: number, most: number): { beside: number; picture: number } {
  return { beside: Math.min(short, most), picture: Math.max(1, short / most) };
}

/** How short memory is, a frame later, when what is wanted would fill it to `full` (1 is all of it). It rises within a few
 *  frames and falls slowly near the mark, so that the picture does not swing. The more room there is, the faster it falls:
 *  what one place needed says nothing about the next. */
export function shortage(short: number, full: number): number {
  if (full > 0.85) return short * Math.min(1.15, 1 + (full - 0.85));
  if (full < 0.75 && short > 1) return Math.max(1, short * (1 - Math.min(0.12, 0.01 + (0.75 - full) * 0.2)));
  return short;
}
