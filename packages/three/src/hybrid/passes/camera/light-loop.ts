// Point and spot lights in one loop. Three r188 writes the whole BRDF into a material once for every light of the
// scene: a street of twenty lamps makes a fragment shader of 90 KB whose registers and instructions no longer fit a
// mobile GPU, and it costs the same with every lamp switched off (8 of 13 ms at 960x540 on an Adreno 740; branches
// around the lights did not change that). A loop holds one copy of the BRDF, and only the lights that can reach
// something in the camera's view are in it.
import * as T from "three/webgpu";
import {
  Fn, If, Loop, clearcoatNormalView, getDistanceAttenuation, int, normalView, positionView, renderGroup, smoothstep,
  uniform, uniformArray, wgslFn,
} from "three/tsl";
import { Light } from "../../shared/light.ts";
import type { LightWriter } from "../../tables/lights/lights.ts";
import { nativeBackend, type Builder } from "../../../three-compat.ts";
import type { RenderGraph } from "../../graph/graph.ts";
import { LightTiles, TILE_LIGHTS } from "./light-tiles.ts";

type Local = T.PointLight | T.SpotLight;
type Data = Parameters<T.LightsNode["setupDirectLight"]>[2];
type Reflected = Parameters<T.LightingModel["direct"]>[0]["reflectedLight"];

export function localSource(light: T.Light | null): light is Local {
  return light?.constructor === T.PointLight || light?.constructor === T.SpotLight;
}

/** A light the loop can hold: a texture it projects needs derivatives, which a loop does not have. */
export function loops(light: T.Light) {
  const { map, colorNode } = light as T.SpotLight & { colorNode?: unknown };
  return localSource(light) && !map && !colorNode && !light.shadow.shadowNode;
}

const ROWS = 4;

/** What the traced visibility of a light does to its colour. The slot is negative without one. */
export type TracedShadow = (builder: Builder, slot: T.Node<"int">) => T.Node<"vec3">;

const lowest = wgslFn(/* wgsl */ `fn lowestBit(bits: u32) -> i32 { return i32(countTrailingZeros(bits)); }`) as unknown as
  (bits: T.Node<"uint">) => T.Node<"int">;

/** The lights of one list, shared by all of its materials. */
export class LightLoop {
  readonly lights: Local[];
  private readonly rows: T.Vector4[];
  /** Absent with more than TILE_LIGHTS. Then every fragment looks at all of them. */
  readonly tiles?: LightTiles;
  readonly data;
  readonly count = uniform(0, "int").setGroup(renderGroup);
  private readonly frustum = new T.Frustum();
  private readonly matrix = new T.Matrix4();
  private readonly sphere = new T.Sphere();
  private readonly vector = new T.Vector3();
  private readonly lamp = Light.create();

  constructor(lights: Local[], tiled = false) {
    this.lights = lights;
    this.rows = Array.from({ length: lights.length * ROWS }, () => new T.Vector4());
    this.data = uniformArray(this.rows, "vec4").setGroup(renderGroup);
    if (tiled && lights.length <= TILE_LIGHTS) this.tiles = new LightTiles(lights.length);
  }

  /** Put the lights that matter to this view first. `traced` has a slot for each light with a shadow. */
  update(camera: T.Camera, traced: readonly T.Light[], writer: LightWriter) {
    const { frustum, sphere, vector, lamp, rows } = this;
    frustum.setFromProjectionMatrix(
      this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), camera.coordinateSystem, camera.reversedDepth);
    let n = 0;
    for (const light of this.lights) {
      writer.write(light, lamp);
      const { color: [r, g, b], range } = lamp;
      if (!r && !g && !b) continue;
      sphere.center.fromArray(lamp.position);
      sphere.radius = range;
      if (range > 0 && !frustum.intersectsSphere(sphere)) continue;
      const at = ROWS * n++;
      vector.copy(sphere.center).applyMatrix4(camera.matrixWorldInverse);
      rows[at].set(vector.x, vector.y, vector.z, range);
      rows[at + 1].set(r, g, b, lamp.decay);
      vector.fromArray(lamp.direction).transformDirection(camera.matrixWorldInverse);
      // A point light is a cone that everything is inside of.
      const everywhere = lamp.outerCone <= -1;
      rows[at + 2].set(vector.x, vector.y, vector.z, everywhere ? -2 : lamp.outerCone);
      rows[at + 3].set(everywhere ? -1 : lamp.innerCone, traced.indexOf(light), writer.finiteLightSpecular ? lamp.radius : 0, 0);
    }
    this.count.value = n;
  }

  /** Before the picture is drawn, with its depth. */
  tile(renderer: T.WebGPURenderer, device: GPUDevice, graph: RenderGraph | undefined, camera: T.Camera, depth: GPUTexture, width: number, height: number) {
    this.tiles?.run(renderer, device, graph, camera, depth, width, height, this.rows, ROWS, this.count.value);
  }

  dispose() { this.tiles?.dispose(); }
}

/** The loops of a view, one for each list of lights that its materials use. */
export class LightLoops {
  private readonly loops = new Map<T.LightsNode, LightLoop>();
  private readonly renderer: T.WebGPURenderer;
  private readonly device: GPUDevice;
  private readonly writer: LightWriter;
  private view!: { camera: T.Camera; traced: readonly T.Light[]; surfaces: T.RenderTarget };

  constructor(renderer: T.WebGPURenderer, device: GPUDevice, writer: LightWriter) {
    this.renderer = renderer;
    this.device = device;
    this.writer = writer;
  }

  /** Before the camera pass, with the depth of its surfaces. */
  update(camera: T.Camera, traced: readonly T.Light[], surfaces: T.RenderTarget, graph?: RenderGraph) {
    this.view = { camera, traced, surfaces };
    for (const loop of this.loops.values()) this.prepare(loop, graph);
  }

  of(list: T.LightsNode) {
    const lights = list.getLights().filter(loops) as Local[];
    let loop = this.loops.get(list);
    if (!loop || loop.lights.length !== lights.length || lights.some((light, i) => light !== loop!.lights[i])) {
      loop?.dispose();
      this.loops.set(list, loop = new LightLoop(lights, true));
      // Three.js asks in the middle of its draw, which comes too late for a pass.
      this.prepare(loop);
    }
    return loop;
  }

  private prepare(loop: LightLoop, graph?: RenderGraph) {
    const { renderer, device, writer, view: { camera, traced, surfaces } } = this, depth = surfaces.depthTexture!;
    loop.update(camera, traced, writer);
    renderer.initTexture(depth);
    loop.tile(renderer, device, graph, camera, nativeBackend(renderer).get(depth).texture, surfaces.width, surfaces.height);
  }

  dispose() {
    for (const loop of this.loops.values()) loop.dispose();
    this.loops.clear();
  }
}

/** Whether the depth buffer has the surface of a draw. */
export type Solid = (builder: Builder) => boolean;

/** Adds one light with a finite radius (passes/hits/highlights.ts), or a point. */
export type AddLight = (builder: T.NodeBuilder, data: Data, vector: T.Node<"vec3">, radius: T.Node<"float">) => void;

/** The rest of a light list, followed by the loop. */
export class LoopedLights extends T.LightsNode {
  loop!: LightLoop;
  shadow?: TracedShadow;
  solid?: Solid;
  add!: AddLight;
  /** Tells apart loops with and without a finite radius. */
  kind = "";

  // Nodes with equal hashes are shared. A light list must not stand in for
  // the standard one it replaces.
  override getHash(builder: T.NodeBuilder) {
    return `loop${this.loop.data.id}${this.kind}${+this.behind(builder)}-${super.getHash(builder)}`;
  }

  private behind(builder: T.NodeBuilder) { return !this.solid?.(builder as unknown as Builder); }

  override setupLights(builder: T.NodeBuilder, nodes: Parameters<T.LightsNode["setupLights"]>[1]) {
    const { lightingModel: model, reflectedLight, positionView: position = positionView } = builder.context as {
      lightingModel: T.PhysicalLightingModel;
      reflectedLight: Reflected;
      positionView?: T.Node<"vec3">;
    };
    // Declare the accumulators outside the loop that adds to them, and so the
    // normals: their maps need derivatives.
    for (const value of [reflectedLight.directDiffuse, reflectedLight.directSpecular,
      model.clearcoatSpecularDirect, model.sheenSpecularDirect,
      normalView, model.clearcoat ? clearcoatNormalView : null]) (value as T.Node<"vec3"> | null)?.toStack();
    super.setupLights(builder, nodes);
    const { data, count, tiles } = this.loop, b = builder as unknown as Builder;
    const shadowed = b.object.receiveShadow && b.renderer.shadowMap.enabled ? this.shadow : undefined;
    Fn(() => {
      const each = (body: (i: T.Node<"int">) => void) => {
        if (!tiles) return Loop(count, ({ i }) => body(int(i)));
        const solid = !this.behind(builder);
        const word = (first?: T.Node<"int">) => {
          const bits = tiles.at(solid, first).toVar();
          Loop(bits.notEqual(0) as unknown as T.Node<"int">, () => {
            const i = lowest(bits).toVar();
            bits.assign(bits.bitAnd(bits.sub(1)));
            body(first ? i.add(first.mul(32)) : i);
          });
        };
        if (tiles.words === 1) return word();
        return Loop(tiles.words, ({ i }) => word(int(i).toVar()));
      };
      each(i => {
        const row = (k: number) => data.element(i.mul(ROWS).add(k)) as unknown as T.Node<"vec4">;
        const place = row(0).toVar(), range = place.w;
        const vector = place.xyz.sub(position).toVar();
        let reaches = range.lessThanEqual(0).or(vector.dot(vector).lessThan(range.mul(range)));
        // A coat has a normal of its own.
        if (!model.clearcoat && !model.retroreflection) reaches = reaches.and(normalView.dot(vector).greaterThan(0));
        If(reaches, () => {
          const color = row(1).toVar(), cone = row(2).toVar(), more = row(3).toVar();
          const direction = vector.normalize().toVar();
          const spot = smoothstep(cone.w, more.x, direction.dot(cone.xyz));
          let light: T.Node<"vec3"> = color.rgb.mul(spot).mul(getDistanceAttenuation({ lightDistance: vector.length(), cutoffDistance: range, decayExponent: color.w }));
          if (shadowed) light = light.mul(shadowed(b, int(more.y)));
          this.add(builder, { lightDirection: direction, lightColor: light.toVar() } as unknown as Data, vector, more.z);
        });
      });
    }, "void")();
  }
}
