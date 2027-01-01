// Compare consecutive frames (never the oldest accumulated frame), so a slow
// orbit or a fade can keep converging.
import * as T from "three/webgpu";
import { writeGradient } from "./environment.ts";
import { isDistant, LightWriter } from "./lights.ts";
import { Light } from "../../shared/light.ts";
import type { ViewParams } from "../../shared/view.ts";

export function writeEnvironmentTint(params: ViewParams, scene: T.Scene, tracedSky: boolean) {
  writeGradient(params,scene,tracedSky);
  const c = tracedSky ? scene.userData.threeRTEnvironmentTint as T.Color | undefined : undefined;
  const valid = c?.isColor && Math.min(c.r,c.g,c.b) >= 0 && Number.isFinite(Math.fround(Math.max(c.r,c.g,c.b)));
  if (valid) c.toArray(params.environmentTint);
  else params.environmentTint.fill(1);
}

// Compare the whole RGB vector. Adding a tiny blue component to a bright
// red source shouldn't be treated as a cut.
function changed(x: number, y: number, z: number, a: number, b: number, c: number, floor: number, relative = 0) {
  const dx = x-a, dy = y-b, dz = z-c;
  const scale = relative ? Math.max(x*x + y*y + z*z, a*a + b*b + c*c) : 0;
  return dx*dx + dy*dy + dz*dz > floor*floor + relative*relative*scale;
}

// Observe the emissive materials already visited for ray hits. A panel
// outside the camera frustum can be the only light in a room. Track it
// once per material, independently of draw order and the number of meshes.
type Emitter = { r: number; g: number; b: number; map: number; frame: number };
export class EmissionHistory {
  private readonly previous = new Map<number, Emitter>();
  private frame = 0;
  private cut = false;

  begin() { this.frame++; this.cut = false; }

  record(material: Pick<T.MeshStandardMaterial, "id" | "emissive" | "emissiveIntensity" | "emissiveMap">) {
    this.recordSource(material.id, material.emissive, material.emissiveIntensity ?? 1, material.emissiveMap);
  }

  // Unlit surfaces return their base colour as emission on secondary hits.
  // Their masks, like ordinary emissive maps, are tracked by texture identity.
  recordSource(id: number, color: T.Color, power: number, texture?: T.Texture | null) {
    if (!power || !(color.r || color.g || color.b)) return;
    let old = this.previous.get(id);
    if (old?.frame === this.frame) return;
    const map = texture?.id ?? -1;
    const r = color.r*power, g = color.g*power, b = color.b*power;
    if (!old) {
      old = { r: 0, g: 0, b: 0, map, frame: this.frame };
      this.previous.set(id, old);
    }
    if (changed(r,g,b, old.r,old.g,old.b, 0.05,0.45) ||
        (map !== old.map && Math.max(r,g,b) > 0.05)) this.cut = true;
    old.r = r; old.g = g; old.b = b; old.map = map; old.frame = this.frame;
  }

  finish() {
    // Turning the last emitter off and removing it have the same effect.
    for (const [id, old] of this.previous) {
      if (old.frame === this.frame) continue;
      if (changed(0,0,0, old.r,old.g,old.b, 0.05,0.45)) this.cut = true;
      this.previous.delete(id);
    }
    return this.cut;
  }
}

type Lamp = { light: Light; map?: T.Texture | null; frame: number; moved: boolean };

const same = (a: Float32Array, b: Float32Array) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

// Follows the light of the whole scene. A change of one light says nothing about what the others do, so it takes no
// history from them. In the distance everything lives on the light of the sun and of the sky, and it takes many frames
// until that has made its way there. So a jump of either is worth a new start.
export class LightHistory {
  /** The sun or the sky is four times as bright as in the last frame, or a quarter. */
  jumped = false;
  /** Any lamp or panel is not as it was in the last frame. */
  changed = false;
  private sun = 0;
  private sky = 0;
  private frame = 0;
  private readonly lamps = new Map<number, Lamp>();
  private readonly now = Light.create();
  writer = new LightWriter();

  /** Whether the last frame has the shadow of a lamp from elsewhere, or had it reach another part of the scene. */
  moved(light: T.Light) {
    return this.lamps.get(light.id)?.moved ?? false;
  }

  private follow(light: T.PointLight | T.SpotLight | T.RectAreaLight) {
    const { now, lamps, frame } = this, lamp = lamps.get(light.id), { map } = light as T.SpotLight;
    if (lamp?.frame === frame) return;
    if (light instanceof T.RectAreaLight) this.writer.area(light, now);
    else this.writer.write(light, now);
    if (!lamp) {
      lamps.set(light.id, { light: Light.copy(now), map, frame, moved: false });
      this.changed = true;
      return;
    }
    const last = lamp.light;
    lamp.frame = frame;
    lamp.moved = !same(now.position, last.position) || !same(now.direction, last.direction) || now.radius !== last.radius ||
      now.range !== last.range || now.outerCone !== last.outerCone;
    if (!lamp.moved && same(now.color, last.color) && now.decay === last.decay && now.innerCone === last.innerCone &&
      now.shadow === last.shadow && map === lamp.map) return;
    this.changed = true;
    lamp.map = map;
    Light.set(last, now);
  }

  /** With the lights of the scene, and those that cast the shadows of the view. A material can have some of its own. */
  update(params: ViewParams, scene: T.Scene, lights: readonly T.Light[], shadows: readonly T.Light[] = lights) {
    this.frame++;
    this.changed = false;
    // What a surface gets from the brightest sun, and from all of the sky. The sky has pi times its radiance to give.
    let sun = 0, sky = scene.environment ? Math.PI * scene.environmentIntensity * Math.max(...params.environmentTint) : 0;
    for (const light of lights) {
      if (light instanceof T.PointLight || light instanceof T.SpotLight || light instanceof T.RectAreaLight) {
        this.follow(light);
        continue;
      }
      const { color: c, intensity: k } = light, peak = k * Math.max(c.r,c.g,c.b);
      if (isDistant(light)) sun = Math.max(sun,peak);
      else sky += peak;
    }
    for (const light of shadows) if (light instanceof T.PointLight || light instanceof T.SpotLight) this.follow(light);
    for (const [id, lamp] of this.lamps) {
      if (lamp.frame === this.frame) continue;
      this.lamps.delete(id);
      this.changed = true;
    }
    // The last step of a sunset is as large as any in proportion. Nobody can see it, but a new start brings noise.
    const dark = 0.01 / params.exposure, jump = (a: number, b: number) => Math.max(a,b) > 4 * Math.max(Math.min(a,b),dark);
    this.jumped = jump(sun,this.sun) || jump(sky,this.sky);
    this.sun = sun;
    this.sky = sky;
  }
}
