import * as T from "three/webgpu";
import type { RenderGraph } from "../../graph/graph.ts";
import { Rows } from "../../graph/rows.ts";
import { Light, lightKind, pictureShift } from "../../shared/light.ts";
import { buildLightGrid, gridBytes, gridStride, placeGrid } from "./light-grid.ts";
import { LampPicture, LightList, rowSize, SkyLight } from "./light-table.ts";
import { castsShadow, isDirectLight, isDistant, LightWriter, type ShadowLayers } from "./lights.ts";

type List = { offset: number; missing: string[]; area?: boolean };
export type LightTerm = {program:number; properties:number; direct:boolean};
export type LightResult = LightTerm[] | { missing: string } | undefined;

// A few lights cost less than to find the cell of a point.
const fewLights = 3;
// The rows of pictures are below this. Above it the kind of a light could be NaN as a float, which is how rows are compared.
const pictureRows = 0x3fc0;

// The lights of the scene for the rays, whether they cast a shadow at the camera or not, and one more list for each
// distinct lights([...]) node. The scene's list is number zero, which every material has that names no other. Empty
// lists are meaningful and must not fall back to the scene. With more than a few lights the scene's list also has a
// grid, so that a hit point only visits the lights that can reach it.
export class LightLists {
  private readonly custom?: (light: T.Light) => LightResult;
  private readonly layers?: ShadowLayers;
  private readonly texture?: (light: T.SpotLight) => number;
  /** `texture` turns what a light projects along with it, and gives its picture a place in the table of textures. */
  constructor(custom?: (light: T.Light) => LightResult, layers?: ShadowLayers, writer = new LightWriter(), texture?: (light: T.SpotLight) => number) {
    this.custom = custom;
    this.layers = layers;
    this.writer = writer;
    this.texture = texture;
  }
  readonly rows = new Rows(rowSize / 4, true);
  private readonly writer: LightWriter;
  private readonly lists = new Map<T.LightsNode,List>();
  private readonly row = new Float32Array(rowSize / 4);
  /** The same row, by what is in it. */
  private readonly light = Light.view(this.row.buffer);
  private readonly sky = SkyLight.view(this.row.buffer);
  private readonly head = LightList.view(this.row.buffer);
  private readonly picture = LampPicture.view(this.row.buffer);
  /** The rows of what the lights project, zero where that is missing. */
  private readonly pictures = new Map<T.SpotLight, number>();
  /** Some light has one. */
  projected = false;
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
    this.pictures.clear();
    this.projected = false;
    this.materialChanged = false;
    this.sceneArea = false;
    this.scene.length = this.sceneMissing.length = 0;
    this.rows.begin();
    this.next = 1;
  }

  finishScene(camera: T.Camera) {
    // The lists of materials precede the lights of the scene. Check this prefix before adding those, which the history
    // of the lights follows one by one.
    // Removing the last list can change the binding without writing a row.
    this.materialChanged ||= this.rows.bytes !== this.materialBytes || this.rows.changed;
    this.materialBytes = this.rows.bytes;
    // Keep the secondary reduction and its history invariant to traversal.
    if (this.scene.length > 1) this.scene.sort((a,b) => a.id-b.id);
    const list = this.pack(this.scene, 0, this.eye.setFromMatrixPosition(camera.matrixWorld));
    this.sceneMissing = list.missing;
    this.sceneArea = !!list.area;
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
    const result = node.constructor !== T.LightsNode ? {offset:0,missing:["custom LightsNode"]}
      // inputs.w holds ten flags and a positive 14-bit index, exact in f32.
      : this.next >= 0x4000 ? {offset:0,missing:["light list offset"]} : this.pack(node.getLights(), this.next++);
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

  /** All the lists share the row of a light. */
  private project(light: T.SpotLight) {
    const { row, picture, pictures, texture } = this;
    if (!texture || pictures.has(light) || !(light.map || light instanceof T.ProjectorLight)) return;
    const map = texture(light), at = this.next < pictureRows && (map > 0 || !light.map) ? this.next++ : 0;
    pictures.set(light, at);
    if (!at) return;
    this.writer.picture(light, map, picture);
    this.rows.set(at, row);
    this.projected = true;
  }

  /** The head of a list comes last, when all of its rows are known. With the position of the camera it can have a grid. */
  private pack(lights: readonly T.Light[], offset: number, eye?: T.Vector3): List {
    const result: List = {offset,missing:[]};
    const { missing } = result;
    const { row, light: data, writer } = this;
    for (const light of lights) if (light instanceof T.SpotLight) this.project(light);
    const start = this.next;
    let r = 0, g = 0, b = 0, reach = 0, ranges = 0, ranged = 0, endless = 0;
    for (const light of lights) {
      if (!(light instanceof T.HemisphereLight)) continue;
      row.fill(0);
      writer.sky(light, this.sky);
      this.rows.set(this.next++, row);
    }
    const first = this.next;
    for (const light of lights) {
      if (light instanceof T.HemisphereLight) continue;
      if (light instanceof T.AmbientLight) {
        r += light.color.r*light.intensity;
        g += light.color.g*light.intensity;
        b += light.color.b*light.intensity;
        continue;
      }
      row.fill(0);
      if (light instanceof T.RectAreaLight) {
        writer.area(light, data);
        result.area = true;
      } else if (isDirectLight(light)) {
        if (light.shadow.shadowNode) missing.push("light.shadow.shadowNode");
        const casters = castsShadow(light) && light.shadow.intensity > 0 ? this.layers?.light(light) ?? 1 : 0;
        writer.write(light, data, casters);
        if (light instanceof T.SpotLight) {
          const picture = this.pictures.get(light) ?? 0;
          if (light.map && !picture) missing.push("SpotLight.map");
          data.kind |= picture << pictureShift;
        }
        if (!isDistant(light)) {
          if (data.range > 0) { ranges += Math.log(data.range); ranged++; }
          else endless++;
          if (eye) {
            const [x, y, z] = data.position;
            reach = Math.max(reach, data.range + Math.max(Math.abs(x - eye.x), Math.abs(y - eye.y), Math.abs(z - eye.z)));
          }
        }
      } else {
        const terms = light instanceof T.Light ? this.custom?.(light) : undefined;
        if (terms && "missing" in terms) {
          missing.push(light.type + " (" + terms.missing + ")");
        } else if (terms) {
          for (const term of terms) {
            data.position.set([term.program, term.properties]);
            data.kind = term.direct ? lightKind.radiance : lightKind.irradiance;
            this.rows.set(this.next++,row);
          }
        } else missing.push(light?.type || "custom LightingNode");
        continue;
      }
      this.rows.set(this.next++,row);
    }
    row.fill(0);
    const { head } = this, count = this.next - first;
    head.ambient.set([r, g, b]);
    head.count = count;
    head.first = first;
    head.skies = first - start;
    head.endless = endless;
    if (eye && count > fewLights) {
      head.width = placeGrid(eye, reach, ranged ? Math.exp(ranges / ranged) : Infinity, head.center);
      head.cells = rowSize / 16 * this.rows.capacity;
      head.stride = gridStride(count);
      this.rows.tail = gridBytes(count);
    }
    this.rows.set(offset,row);
    return result;
  }
}
