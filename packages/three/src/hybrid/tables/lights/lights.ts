import * as T from "three/webgpu";
import type { SunLight } from "three/addons/lights/SunLight.js";
import { lampRadius, lightRange, ownDiameter, ownRadius, sunDiameter } from "../../../light-size.ts";
import { Light, lightKind } from "../../shared/light.ts";
import type { LampPicture, SkyLight } from "./light-table.ts";

export type DirectLight = T.DirectionalLight | T.PointLight | T.SpotLight | SunLight;

// The addon can live in a game's own bundle. It has no target and its
// world position already gives the direction from the surface to the sun.
function isSun(light: T.Object3D): light is SunLight {
  return light instanceof T.Light && (light as SunLight).isSunLight === true && !!(light as SunLight).shadow;
}

export function isDirectLight(light: T.Object3D): light is DirectLight {
  return light instanceof T.DirectionalLight || light instanceof T.PointLight ||
    light instanceof T.SpotLight || isSun(light);
}

/** Whether range, cone and color say all about where a light reaches. A light with nodes of its own can go further. */
export function knownReach(light: DirectLight) {
  const kind = light.constructor;
  return !(light as { colorNode?: unknown }).colorNode &&
    (kind === T.DirectionalLight || kind === T.PointLight || kind === T.SpotLight || isSun(light));
}

// Ray masks are eight bits. AO, reflection, decals and the two path-budget
// filters occupy bits 1..5. Share each remaining bit across all lights with
// the same shadow camera layers, including lights in material-local lists.
const shadowBits = [1,64,128] as const;
export class ShadowLayers {
  private readonly masks: number[] = [];
  private camera = 1;
  overflow = false;

  begin(camera: T.Camera) {
    this.camera = camera.layers.mask;
    this.masks.length = 0;
    this.overflow = false;
  }

  light(light: DirectLight) {
    // ShadowNode temporarily inherits the view when no higher layer is set.
    const layers = light.shadow.camera.layers.mask;
    const mask = layers & ~1 ? layers : this.camera;
    let index = this.masks.indexOf(mask);
    if (index === -1) {
      if (this.masks.length === shadowBits.length) {
        this.overflow = true;
        return 0;
      }
      index = this.masks.push(mask)-1;
    }
    return shadowBits[index]!;
  }

  caster(object: T.Object3D) {
    const layers = object.layers.mask;
    let bits = 0;
    for (let i=0;i<this.masks.length;i++) if (layers & this.masks[i]!) bits |= shadowBits[i]!;
    return bits;
  }
}

/** Whether a light has no place, only a direction. */
export const isDistant = (light: T.Object3D): light is T.DirectionalLight | SunLight => light instanceof T.DirectionalLight || isSun(light);

/** Whether rays look for what stands in the way of a light. A shadow node does that by itself. */
export const castsShadow = (light: DirectLight) => light.castShadow && !light.shadow.shadowNode;

/** Whether a light shines through a picture, a function of the place in it, or the frame of a projector. */
const projects = (light: DirectLight): light is T.SpotLight => light instanceof T.SpotLight &&
  !!(light.map || (light as { colorNode?: unknown }).colorNode || light instanceof T.ProjectorLight);

/** Turns what a light projects along with it. Three.js r188 leaves that to the draw of its shadow map, and with a shadow
 * from rays there is none. */
export function turnProjection(light: DirectLight, { coordinateSystem }: T.Camera) {
  if (!projects(light)) return;
  const { shadow } = light, { camera } = shadow;
  // A map that waits for its next update is read by the matrix it was drawn with.
  if (light.castShadow && shadow.map && !shadow.autoUpdate && !shadow.needsUpdate) return;
  if (camera.coordinateSystem !== coordinateSystem) {
    camera.coordinateSystem = coordinateSystem;
    camera.updateProjectionMatrix();
  }
  shadow.updateMatrices(light);
}

const luminance = ({ color, intensity }: T.Light) => intensity * (0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b);

/** The one of two distant lights that is the sun of the scene: with a shadow before without, then the stronger one. */
export function sunOf(a: DirectLight | undefined, b: DirectLight) {
  const power = luminance(b);
  if (!(power > 0)) return a;
  if (!a) return b;
  if (castsShadow(a) !== castsShadow(b)) return castsShadow(b) ? b : a;
  return power > luminance(a) ? b : a;
}

/** The radius of a disk one unit away that is seen under a full angle in degrees. */
const slope = (degrees: number) => Math.tan(degrees * Math.PI / 360);

// Every light is written here, whatever table it goes to.
export class LightWriter {
  /** Of the lights that do not say their size, as `sourceRadius` gives it. */
  lampRadius = lampRadius;
  sunRadius = slope(sunDiameter);
  finiteLightSpecular = false;
  private readonly position = new T.Vector3();
  private readonly target = new T.Vector3();
  private readonly color = new T.Color();
  private readonly axes = new T.Matrix4();

  sky(light: T.HemisphereLight, data: SkyLight) {
    light.getWorldPosition(this.position).normalize().toArray(data.direction);
    this.color.copy(light.color).multiplyScalar(light.intensity).toArray(data.sky);
    this.color.copy(light.groundColor).multiplyScalar(light.intensity).toArray(data.ground);
  }

  /** The local -Z emits. Like Three, ignore parent scale for width and height, retaining the orientation and world center. */
  area(light: T.RectAreaLight, data: Light) {
    data.kind = lightKind.area;
    data.shadow = data.innerCone = data.radius = 0;
    light.getWorldPosition(this.position).toArray(data.position);
    this.color.copy(light.color).multiplyScalar(light.intensity).toArray(data.color);
    this.axes.extractRotation(light.matrixWorld);
    const half = this.position.setFromMatrixColumn(this.axes, 0).multiplyScalar(light.width * 0.5);
    data.range = half.x;
    data.decay = half.y;
    data.outerCone = half.z;
    this.position.setFromMatrixColumn(this.axes, 1).multiplyScalar(light.height * 0.5).toArray(data.direction);
  }

  /** What a light projects that has been turned (`turnProjection`), with the place of its picture among the textures. */
  picture(light: T.SpotLight, map: number, data: LampPicture) {
    const { camera: { near, far }, matrix: { elements: m } } = light.shadow;
    for (const [row, to] of [[0, data.x], [1, data.y], [3, data.away]] as const) for (let i = 0; i < 4; i++) to[i] = m[row + 4 * i]!;
    data.map = map;
    data.near = near;
    data.far = far;
    data.frame = light instanceof T.ProjectorLight ? 2 / Math.max(light.angle * (1 - light.penumbra), Math.acos(0.99999)) : 0;
  }

  /** `casters` is the ray mask of what casts its shadow. */
  write(light: DirectLight, data: Light, casters = 0) {
    const pos = light.getWorldPosition(this.position);
    const distant = isDistant(light);
    if (light instanceof T.DirectionalLight) pos.sub(light.target.getWorldPosition(this.target));
    if (distant) pos.normalize();
    pos.toArray(data.position);
    data.kind = (distant ? lightKind.distant : lightKind.local) | casters << 8 | Number(!knownReach(light)) << 16;
    this.color.copy(light.color).multiplyScalar(light.intensity).toArray(data.color);
    data.shadow = castsShadow(light) ? light.shadow.intensity : 0;
    data.range = data.decay = data.outerCone = data.innerCone = 0;
    data.direction.fill(0);
    if (!distant) {
      data.range = lightRange(light);
      data.decay = light.decay;
      data.outerCone = -1;
      if (light instanceof T.SpotLight) {
        data.outerCone = Math.cos(light.angle);
        data.innerCone = Math.cos(light.angle * (1 - light.penumbra));
        pos.sub(light.target.getWorldPosition(this.target)).normalize().toArray(data.direction);
      }
    }
    data.radius = sourceRadius(light, distant ? this.sunRadius : this.lampRadius);
  }
}

/** The radius in the world, and for a distant light that of its disk one unit away. */
export function sourceRadius(light: DirectLight, fallback: number) {
  const distant = isDistant(light), size = distant ? ownDiameter(light) : ownRadius(light);
  return size === undefined ? fallback : Math.min(1000, distant ? slope(size) : size);
}
