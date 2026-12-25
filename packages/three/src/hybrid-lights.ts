import * as T from "three/webgpu";
import type { SunLight } from "three/addons/lights/SunLight.js";
import type { RenderGraph } from "./hybrid-graph.ts";
import { buildLightGrid, gridBytes, gridStride, placeGrid } from "./hybrid-light-grid.ts";
import { Rows } from "./hybrid-surface.ts";
import { Light, type ViewParams } from "./hybrid-view.ts";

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

// The lights with a shadow at the camera are in the parameters of the view. Every other
// one is a row with the same four vectors, in a list of variable length.
export class LightWriter {
  defaultRadius = 0.06;
  finiteLightSpecular = false;
  private readonly position = new T.Vector3();
  private readonly target = new T.Vector3();
  private readonly color = new T.Color();
  private readonly axes = new T.Matrix4();

  /** The direction of the sky at `at`, and its two colors in the next vectors. */
  sky(light: T.HemisphereLight, data: Float32Array, at = 0) {
    light.getWorldPosition(this.position).normalize().toArray(data, at);
    this.color.copy(light.color).multiplyScalar(light.intensity).toArray(data, at + 4);
    this.color.copy(light.groundColor).multiplyScalar(light.intensity).toArray(data, at + 8);
  }

  /** The center at `at`, then the radiance and half of the width and of the height. The local -Z emits. Like Three,
   * ignore parent scale for width and height, retaining the orientation and world center. */
  area(light: T.RectAreaLight, data: Float32Array, at = 0) {
    light.getWorldPosition(this.position).toArray(data, at);
    this.color.copy(light.color).multiplyScalar(light.intensity).toArray(data, at + 4);
    this.axes.extractRotation(light.matrixWorld);
    this.position.setFromMatrixColumn(this.axes, 0).multiplyScalar(light.width * 0.5).toArray(data, at + 8);
    this.position.setFromMatrixColumn(this.axes, 1).multiplyScalar(light.height * 0.5).toArray(data, at + 12);
  }

  write(light: DirectLight, data: Light) {
    const pos = light.getWorldPosition(this.position);
    const distant = light instanceof T.DirectionalLight || isSun(light);
    if (light instanceof T.DirectionalLight) pos.sub(light.target.getWorldPosition(this.target));
    if (distant) pos.normalize();
    pos.toArray(data.position);
    data.local = distant ? 0 : 1;
    this.color.copy(light.color).multiplyScalar(light.intensity).toArray(data.color);
    data.shadow = light.castShadow && !light.shadow.shadowNode ? light.shadow.intensity : 0;
    data.range = data.decay = data.outerCone = data.innerCone = 0;
    data.direction.fill(0);
    if (!distant) {
      // An endless range is the same as none.
      data.range = light.distance > 0 && light.distance < Infinity ? light.distance : 0;
      data.decay = light.decay;
      data.outerCone = -1;
      if (light instanceof T.SpotLight) {
        data.outerCone = Math.cos(light.angle);
        data.innerCone = Math.cos(light.angle * (1 - light.penumbra));
        pos.sub(light.target.getWorldPosition(this.target)).normalize().toArray(data.direction);
      }
    }
    data.radius = sourceRadius(light, this.defaultRadius);
  }
}

export function sourceRadius(light: DirectLight, fallback: number) {
  const distant = light instanceof T.DirectionalLight || isSun(light);
  // Use the path renderer's light metadata. Directional sampling offsets
  // a disk one unit away, so turn the full angle in degrees into a slope.
  const size: unknown = distant ? light.userData?.angularDiameter : light.userData?.radius;
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0 || (distant && size >= 180)) {
    return fallback;
  }
  return Math.min(1000, distant ? Math.tan(size * Math.PI / 360) : size);
}

type List = { offset: number; missing: string[]; area?: boolean };
export type LightTerm = {program:number; properties:number; direct:boolean};
export type LightResult = LightTerm[] | { missing: string } | undefined;

// One header per distinct lights([...]) node. Index zero denotes scene
// lights. Empty lists are meaningful and must not fall back to the scene.
// The scene's own list also has a grid, so that a hit point only visits the
// lights that can reach it.
export class MaterialLights {
  private readonly custom?: (light: T.Light) => LightResult;
  private readonly layers?: ShadowLayers;
  constructor(custom?: (light: T.Light) => LightResult, layers?: ShadowLayers, writer = new LightWriter()) {
    this.custom = custom;
    this.layers = layers;
    this.writer = writer;
  }
  readonly rows = new Rows(16,true);
  private readonly writer: LightWriter;
  private readonly lists = new Map<T.LightsNode,List>();
  private readonly position = new T.Vector3();
  private readonly color = new T.Color();
  private readonly row = new Float32Array(16);
  /** The same row, of a direct light. */
  private readonly light = Light.view(this.row.buffer);
  private readonly eye = new T.Vector3();
  private stale = true;
  private next = 1;
  private materialBytes = 0;
  private bindings?: WeakMap<T.Material, number>;
  materialChanged = false;
  readonly scene: T.Light[] = [];
  sceneMissing: string[] = [];
  sceneArea = false;

  begin() {
    this.lists.clear();
    this.materialChanged = false;
    this.sceneArea = false;
    this.scene.length = this.sceneMissing.length = 0;
    this.rows.begin();
    this.next = 1;
  }

  // Reuse the three shadow-light uniforms and sky vectors when possible.
  // Otherwise the same list format handles all analytic scene lights, even
  // ones which contribute illumination without casting a primary shadow.
  finishScene(selected: readonly T.Light[], params: ViewParams, camera: T.Camera) {
    // Material lists precede the scene list. Check this prefix before adding
    // scene rows, whose finite lights already have local invalidation.
    // Removing the last list can change the binding without writing a row.
    this.materialChanged ||= this.rows.bytes !== this.materialBytes || this.rows.changed;
    this.materialBytes = this.rows.bytes;
    // Keep the secondary reduction and its history invariant to traversal.
    if (this.scene.length > 1) this.scene.sort((a,b) => a.id-b.id);
    let sky: T.HemisphereLight | undefined;
    let r = 0, g = 0, b = 0;
    for (const light of this.scene) {
      if (light instanceof T.AmbientLight) {
        r += light.color.r * light.intensity;
        g += light.color.g * light.intensity;
        b += light.color.b * light.intensity;
      } else if (light instanceof T.HemisphereLight && !sky) {
        sky = light;
      } else if (!selected.includes(light) || (light instanceof T.SpotLight && light.map)) {
        this.eye.setFromMatrixPosition(camera.matrixWorld);
        const list = this.pack(this.scene, this.eye);
        params.lightList = list.offset;
        this.row.fill(0);
        this.row[0] = list.offset;
        this.rows.set(0, this.row);
        this.sceneMissing = list.missing;
        this.sceneArea = !!list.area;
        return;
      }
    }
    if (sky) {
      this.color.copy(sky.color).multiplyScalar(sky.intensity).toArray(params.skyLight);
      this.color.copy(sky.groundColor).multiplyScalar(sky.intensity).toArray(params.groundLight);
      sky.getWorldPosition(this.position).normalize().toArray(params.skyDirection);
    }
    for (const color of [params.skyLight, params.groundLight]) {
      color[0] += r;
      color[1] += g;
      color[2] += b;
    }
  }

  // A material can switch between two already packed lists without a row edit.
  bind(material: T.Material, node?: T.LightsNode | null) {
    const list = node ? this.add(node) : undefined;
    const offset = list?.offset ?? 0;
    if (offset !== (this.bindings?.get(material) ?? 0)) {
      this.materialChanged = true;
      if (offset) (this.bindings ??= new WeakMap()).set(material, offset);
      else this.bindings?.delete(material);
    }
    return list;
  }

  add(node: T.LightsNode): List {
    const known = this.lists.get(node);
    if (known) return known;
    // Custom LightingNodes run arbitrary setup code in Three's camera pass.
    const result = node.constructor === T.LightsNode ? this.pack(node.getLights())
      : {offset:0,missing:["custom LightsNode"]};
    this.lists.set(node,result);
    return result;
  }

  upload(device: GPUDevice) {
    const { buffer } = this.rows;
    const bytes = this.rows.upload(device);
    this.stale ||= bytes > 0 || buffer !== this.rows.buffer;
    return bytes;
  }

  updateGrid(graph: RenderGraph) {
    if (!this.rows.tail || !this.stale) return;
    buildLightGrid(graph, this.rows.buffer!);
    this.stale = false;
  }

  // The header holds the ambient light and the number of rows, then the place
  // of the grid, then its first vector, its vectors per cell and the numbers
  // of hemisphere lights and of lights without a range. The hemisphere lights
  // come first, for rays that only need those.
  private pack(lights: readonly T.Light[], eye?: T.Vector3): List {
    const result: List = {offset:0,missing:[]};
    const { missing } = result;
    // inputs.w holds ten flags and a positive 14-bit index, exact in f32.
    if (this.next >= 0x4000) {
      missing.push("light list offset");
      return result;
    }
    const header = result.offset = this.next++;
    const {row} = this;
    let r = 0, g = 0, b = 0, reach = 0, ranges = 0, ranged = 0, endless = 0;
    const skies = lights.filter(light => light instanceof T.HemisphereLight);
    if (skies.length) lights = [...skies, ...lights.filter(light => !(light instanceof T.HemisphereLight))];
    for (const light of lights) {
      if (light instanceof T.AmbientLight) {
        r += light.color.r*light.intensity;
        g += light.color.g*light.intensity;
        b += light.color.b*light.intensity;
        continue;
      }
      row.fill(0);
      if (light instanceof T.HemisphereLight) {
        this.writer.sky(light,row);
        row[3] = -1;
      } else if (light instanceof T.RectAreaLight) {
        this.writer.area(light,row);
        row[3] = 2;
        result.area = true;
      } else if (isDirectLight(light)) {
        if (light.shadow.shadowNode) missing.push("light.shadow.shadowNode");
        if (light instanceof T.SpotLight && light.map) missing.push("SpotLight.map");
        this.writer.write(light,this.light);
        if (eye && row[3] === 1) {
          const away = Math.max(Math.abs(row[0]!-eye.x), Math.abs(row[1]!-eye.y), Math.abs(row[2]!-eye.z));
          reach = Math.max(reach, away + row[8]!);
          if (row[8]! > 0) { ranges += Math.log(row[8]!); ranged++; }
          else endless++;
        }
        // Keep a four-vector row. The nonnegative kind occupies two
        // bits, leaving room for the 8-bit caster mask in the same word.
        if (row[7]! > 0) row[3] += 4 * (this.layers?.light(light) ?? 1);
      } else {
        const terms = light instanceof T.Light ? this.custom?.(light) : undefined;
        if (terms && "missing" in terms) {
          missing.push(light.type + " (" + terms.missing + ")");
        } else if (terms) {
          for (const term of terms) {
            row.set([term.program,term.properties,0,term.direct ? -3 : -2]);
            this.rows.set(this.next++,row);
          }
        } else missing.push(light?.type || "custom LightingNode");
        continue;
      }
      this.rows.set(this.next++,row);
    }
    row.fill(0);
    const count = this.next-header-1;
    row.set([r,g,b,count]);
    row[10] = skies.length;
    row[11] = endless;
    if (eye && count) {
      placeGrid(eye, reach, ranged ? Math.exp(ranges / ranged) : Infinity, row, 4);
      row[8] = 4 * this.rows.capacity;
      row[9] = gridStride(count);
      this.rows.tail = gridBytes(count);
    }
    this.rows.set(header,row);
    return result;
  }
}

export const lightListsWGSL = /* wgsl */ `
struct ListedLight { source: vec4f, energy: vec4f, falloff: vec4f, spot: vec4f }
@group(0) var<storage,read> materialLights: array<vec4u>;

fn listedVector(row: u32, k: u32) -> vec4f { return bitcast<vec4f>(materialLights[4u*row + k]); }
fn listedLight(row: u32) -> ListedLight {
  return ListedLight(listedVector(row,0u), listedVector(row,1u), listedVector(row,2u), listedVector(row,3u));
}

fn listedMask(light: ListedLight) -> u32 {
  return u32(max(0.0, light.source.w)) >> 2u;
}
fn listedSource(light: ListedLight) -> vec4f {
  // Negative kinds identify hemisphere and custom light functions.
  return vec4f(light.source.xyz, light.source.w - f32(listedMask(light) << 2u));
}

// Vector irradiance of a one-sided spherical polygon. Its length accounts
// for the aperture and its axis is a representative direction for the BRDF.
// This needs no extra texture units for the camera's LTC lookup tables.
fn sphericalEdge(a: vec3f, b: vec3f) -> vec3f {
  let n = cross(a,b);
  let sine = length(n);
  return n * (atan2(sine,dot(a,b))/max(1e-7,sine));
}
fn rectangleIrradiance(center: vec3f, w: vec3f, h: vec3f) -> vec3f {
  if (dot(center,cross(w,h)) <= 0.0) { return vec3f(0); }
  let a = normalize(center-w-h);
  let b = normalize(center+w-h);
  let c = normalize(center+w+h);
  let d = normalize(center-w+h);
  return .5*(sphericalEdge(a,b)+sphericalEdge(b,c)+sphericalEdge(c,d)+sphericalEdge(d,a));
}
`;
