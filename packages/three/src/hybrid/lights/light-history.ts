// Light objects usually survive a change of time of day. Keep the effective
// energy, not just their IDs. Compare consecutive frames (never the oldest
// accumulated frame), so a slow orbit or a fade can keep converging.
import * as T from "three/webgpu";
import { writeGradient } from "./environment.ts";
import type { LightRegions } from "./relight.ts";
import { SkyLight } from "./light-table.ts";
import { isDirectLight, LightWriter } from "./lights.ts";
import { Light } from "../view/light.ts";
import type { ViewParams } from "../view/view.ts";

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

export class LightHistory {
  private readonly values: number[] = [];
  private cursor = 0;
  private cut = false;
  private environment: T.Texture | null = null;
  private readonly radiance = new T.Color(0);
  private readonly rotation = new T.Quaternion();
  private readonly next = new T.Quaternion();
  private readonly light = Light.create();
  private readonly sky = SkyLight.create();
  writer?: LightWriter;

  private vector(x: number, y: number, z: number, floor: number, relative = 0) {
    const v = this.values;
    const i = this.cursor;
    if (!this.cut && i + 2 < v.length) {
      this.cut = changed(x,y,z, v[i],v[i+1],v[i+2], floor,relative);
    }
    v[i] = x;
    v[i + 1] = y;
    v[i + 2] = z;
    this.cursor += 3;
  }

  // Use the same world-space light representation for primary shadows and
  // secondary rays. The latter also see lights outside the three shadow slots.
  private source(light: T.Light, data: Light) {
    const local = light instanceof T.PointLight || light instanceof T.SpotLight;
    // A sun can hand its slot to a dark moon at the horizon. Record its new
    // pose without invalidating the view until its energy changes abruptly.
    const { color, position, direction, radius } = data;
    const dark = color[0]**2 + color[1]**2 + color[2]**2 < 0.05**2;
    this.vector(position[0], position[1], position[2], dark ? Infinity : local ? 4 : 0.35);
    this.vector(radius, 0, 0, dark ? Infinity : 0.005, 0.45);
    this.vector(data.shadow, local ? light.decay : 0, 0, dark ? Infinity : 0.35);
    if (local) {
      // Zero is unlimited. A change between a finite range and zero is
      // significant even when the scene is authored in very small units.
      this.vector(light.distance, 0, 0, dark ? Infinity : 0, 0.45);
    }
    if (light instanceof T.SpotLight) {
      this.vector(direction[0], direction[1], direction[2], dark ? Infinity : 0.35);
      this.vector(light.angle, light.angle * (1-light.penumbra), 0, dark ? Infinity : 0.005, 0.35);
    }
  }

  update(params: ViewParams, scene: T.Scene, selected: readonly T.Light[], lights = selected, regions?: LightRegions) {
    // Writing an appended light grows the array in place. Compare with
    // its size before this frame so additions invalidate history too.
    const before = this.values.length;
    this.cursor = 0;
    this.cut = this.environment !== scene.environment;
    this.environment = scene.environment;
    if (this.environment) {
      const value = scene.environmentIntensity;
      const old = this.radiance;
      const [tintR, tintG, tintB] = params.environmentTint;
      const r = params.environment ? value * tintR : value;
      const g = params.environment ? value * tintG : value;
      const b = params.environment ? value * tintB : value;
      // A neutral tint retains the scalar intensity threshold exactly.
      const delta = Math.max(Math.abs(r-old.r), Math.abs(g-old.g), Math.abs(b-old.b));
      this.next.setFromEuler(scene.environmentRotation);
      if (delta > 0.01 + 0.45 * Math.max(r,g,b,old.r,old.g,old.b) ||
          Math.abs(this.rotation.dot(this.next)) < 0.985) this.cut = true;
      old.setRGB(r,g,b);
      this.rotation.copy(this.next);
      if (params.environment && params.horizonFalloff>0) {
        const { horizonTint: h, glowTint: g, glowDirection: d, glowExponent } = params;
        this.vector(h[0]*value,h[1]*value,h[2]*value,0.04,0.45);
        if (glowExponent>0) this.vector(g[0]*value,g[1]*value,g[2]*value,0.06,0.45);
        else this.vector(0,0,0,0.06,0.45);
        this.vector(params.horizonFalloff,glowExponent,0,0.2,0.45);
        if (glowExponent>0) this.vector(d[0],d[1],d[2],0.35);
      }
    }
    // Keep the comparison layout in scene order. Camera-dependent shadow
    // routing must not change where a source's pose is compared.
    for (const light of lights) {
      if (regions?.handles(light)) continue;
      if (this.values[this.cursor] !== light.id) this.cut = true;
      this.values[this.cursor++] = light.id;
      const { color: c, intensity: k } = light;
      const local = light instanceof T.PointLight || light instanceof T.SpotLight;
      this.vector(c.r*k, c.g*k, c.b*k, local ? 0.5 : 0.05, 0.45);
      if (isDirectLight(light)) {
        const slot = selected.indexOf(light);
        if (slot >= 0) this.source(light, params.lights[slot]);
        else {
          (this.writer ??= new LightWriter()).write(light, this.light);
          this.source(light, this.light);
        }
      }
      if (light instanceof T.HemisphereLight) {
        const { sky } = this, { ground, direction } = sky;
        (this.writer ??= new LightWriter()).sky(light, sky);
        this.vector(ground[0], ground[1], ground[2], 0.05, 0.45);
        this.vector(direction[0], direction[1], direction[2], 0.35);
      } else if (light instanceof T.RectAreaLight) {
        const { light: data } = this, { color, position, direction } = data;
        (this.writer ??= new LightWriter()).area(light, data);
        const dark = Math.hypot(color[0], color[1], color[2]) < 0.05;
        this.vector(position[0], position[1], position[2], dark ? Infinity : 4);
        // Half of the width and of the height tell the size, the direction and the roll.
        this.vector(data.range, data.decay, data.outerCone, dark ? Infinity : 0.005, 0.45);
        this.vector(direction[0], direction[1], direction[2], dark ? Infinity : 0.005, 0.45);
      }
    }
    if (before !== this.cursor) this.cut = true;
    this.values.length = this.cursor;
    return this.cut;
  }
}
