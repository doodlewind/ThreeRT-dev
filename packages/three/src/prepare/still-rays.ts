// A prepared scene and rays. The light that a surface gets from the sky, the lamps and other surfaces is known, so no ray
// has to look for it: neither for the picture nor where another ray ends. Rays are left for what cannot be known ahead,
// what shines and what the sun reaches. Two things take the light: the materials of the scene itself, at the corners
// of their triangles (stillLit), and whatever moves through it, from the air (StillAir).
import * as T from "three/webgpu";
import { cameraViewMatrix, context, diffuseColor, float, Fn, If, int, Loop, materialEmissive, metalness, mix, normalView, normalWorld, normalWorldGeometry, positionWorld, renderGroup, texture, uniform, uniformArray, uv, varying, vec2, vec3, vec4, vertexColor } from "three/tsl";
import { rayTraced } from "../nodes.ts";
import { FACES, view, type Channel, type Plan } from "./file.ts";
import { between, coloured, price, priced, type Moment, type StillLight } from "./still-light.ts";

type Scalar = T.Node<"float">;
type Vector = T.Node<"vec3">;
type Four = T.Node<"vec4">;
/** What reaches the surfaces of the scene, as the light that a white one sends back, how much of the sky they see, and what is
 *  from the lamps. */
const arrives = new WeakMap<T.Material, { around: Vector; open: Scalar; lamps: Vector }>();
const followed = ["roughness", "metalness", "opacity", "emissiveIntensity", "visible"] as const;

/** What moves through the scene leaves open of its sky and of its lamps, where rays look for that (`stillOcclusion`). */
const open = (Fn as unknown as (node: (b: { isRayTraced?: boolean; context: { stillOpen?(b: unknown): T.Node<"vec2"> | undefined } }) => T.Node<"vec2">) => () => T.Node<"vec2">)(
  (b) => (!b.isRayTraced && b.context.stillOpen?.(b)) || vec2(1))();
/** So much of what a lamp gives comes straight from it. The rest is by way of the street, and is hidden like the sky. */
const STRAIGHT = 0.85;

/** As many lamps as are looked at for a pixel. */
const LAMPS = 24;
const NO_LIGHT = { light: {}, shadowNode: null }, place = new T.Vector3();
const luma = (colour: Vector) => colour.dot(vec3(0.2126, 0.7152, 0.0722)) as unknown as Scalar;

/** A standard material that also sends back the light of a prepared scene, for the camera and for rays that meet it. What
 *  the app changes on its own material later changes here. */
export function stillLit(from: T.MeshStandardMaterial | T.MeshStandardNodeMaterial, light: StillLight): T.MeshStandardNodeMaterial {
  const lit = from instanceof T.MeshStandardNodeMaterial ? from : follow(from), own = <V>(get: () => V) => uniform(get() as never).onRenderUpdate(() => get() as never) as unknown;
  const tint = uniform(from.color) as unknown as Vector, painted = from.vertexColors ? (vertexColor() as unknown as Four).rgb : vec3(1);
  const bare = (lit.colorNode ? vec4(lit.colorNode as Four).rgb : from.map ? texture(from.map, uv()).rgb.mul(tint) : tint) as unknown as Vector;
  // The camera has worked its colour out already.
  const colour = rayTraced(diffuseColor.rgb, bare.mul(painted)) as unknown as Vector, smooth = own(() => from.metalness) as Scalar, metal = rayTraced(metalness, from.metalnessMap ? (texture(from.metalnessMap, uv()) as unknown as Four).b.mul(smooth) : smooth) as unknown as Scalar;
  // The relief of a stone is not in the light of its corners: what is turned to the sky gets more of it.
  const leans = from.normalMap || lit.normalNode ? rayTraced(normalWorld.y.sub(normalWorldGeometry.y).mul(0.7).add(1).clamp(0.3, 1.6), float(1)) as unknown as Scalar : float(1);
  const around = varying(light.rest).mul(open.x).add(varying(light.lamps).mul(mix(open.x, open.y, STRAIGHT))).mul(leans) as unknown as Vector, sent = colour.mul(metal.oneMinus()).mul(around);
  arrives.set(lit, { around, open: varying(light.open).mul(open.x) as unknown as Scalar, lamps: varying(light.lamps) as unknown as Vector });
  const glows = from.emissive.getHex() || from.emissiveMap;
  const glow = !glows ? vec3(0) : rayTraced(materialEmissive, (uniform(from.emissive) as unknown as Vector).mul(own(() => from.emissiveIntensity) as Scalar).mul(from.emissiveMap ? texture(from.emissiveMap, uv()).rgb : vec3(1)));
  lit.emissiveNode = sent.add(glow as unknown as Vector) as never;
  // What rays add to a hit from all around it is in there already.
  lit.aoNode = rayTraced(float(1), float(0)) as never;
  lit.userData.stillLit = true;
  return lit;
}

/** A node material that stays what another one is. */
function follow(from: T.MeshStandardMaterial) {
  const to = new T.MeshStandardNodeMaterial(), { name, side, transparent, depthWrite, map, normalMap, roughnessMap, metalnessMap, emissiveMap, vertexColors, alphaTest, polygonOffset, polygonOffsetFactor, polygonOffsetUnits, envMapIntensity, userData } = from;
  Object.assign(to, { name, side, transparent, depthWrite, map, normalMap, roughnessMap, metalnessMap, emissiveMap, vertexColors, alphaTest, polygonOffset, polygonOffsetFactor, polygonOffsetUnits, envMapIntensity, userData: { ...userData } });
  for (const key of ["color", "emissive", "normalScale"] as const) (to as unknown as Record<string, unknown>)[key] = from[key];
  for (const key of followed) Object.defineProperty(to, key, { get: () => from[key], set() {} });
  return to;
}

/** The light over the ground for all that moves there, in a small picture that is worked out anew for each moment, with a
 *  part for each way that a surface can face. */
export class StillAir {
  private readonly plan: Plan;
  private readonly channels: Channel[];
  private readonly worth: T.Vector4[];
  private readonly target: T.RenderTarget;
  private readonly quad: T.QuadMesh;
  /** How much of each lamp there is to see over each square, four of them side by side. */
  private readonly seen: T.DataTexture;
  /** The lamps that are on: their places and ranges, then their colours, each with its number in the file. */
  private readonly rows = Array.from({ length: 2 * LAMPS }, () => new T.Vector4());
  private readonly shining = uniformArray(this.rows, "vec4").setGroup(renderGroup) as unknown as { element(i: T.Node<"int">): Four };
  private readonly count = uniform(0, "int").setGroup(renderGroup);
  private lamps: readonly T.PointLight[] = [];

  constructor(plan: Plan, data: ArrayBufferLike) {
    if (!plan.air) throw new Error("The prepared scene has no light in the air");
    const { size: [wide, deep], channels, data: ref } = plan.air, bytes = view<Uint8Array>(data, ref), step = bytes.length / (wide * deep), blocks = Math.ceil(channels.length / 4);
    if (step !== FACES * channels.length + plan.lamps.length + (plan.air.suns ?? 0)) throw new Error("The light in the air is of an earlier tool. Prepare the scene again");
    this.plan = plan;
    this.channels = channels;
    this.worth = Array.from({ length: 3 * blocks }, () => new T.Vector4());
    const from = nearest(bytes, step, FACES * channels.length, wide, deep), worth = uniformArray(this.worth, "vec4").setGroup(renderGroup) as unknown as { element(i: number): Four };
    let sum = vec3(0) as unknown as Vector, above = vec3(0) as unknown as Vector, open = float(0) as unknown as Scalar;
    for (let b = 0; b < blocks; b++) {
      const image = new Uint8Array(4 * wide * deep * FACES);
      for (let face = 0; face < FACES; face++) for (let i = 0; i < wide * deep; i++) for (let k = 0; k < 4 && 4 * b + k < channels.length; k++)
        image[4 * (i + face * wide * deep) + k] = bytes[from[i] * step + face * channels.length + 4 * b + k];
      const map = new T.DataTexture(image, wide, FACES * deep, T.RGBAFormat, T.UnsignedByteType);
      map.needsUpdate = true;
      const root = texture(map, uv()) as unknown as Four, share = root.mul(root);
      const some = channels.slice(4 * b, 4 * b + 4), parts = priced(some.map(({ kind }) => kind), share, (row) => worth.element(3 * b + row));
      for (const part of [parts.lamps, parts.others]) if (part) sum = sum.add(part) as unknown as Vector;
      if (!parts.sky) continue;
      above = above.add(parts.sky) as unknown as Vector;
      open = open.add(share.dot(vec4(...([0, 1, 2, 3].map((k) => (some[k]?.kind === "sky" ? some[k].full : 0)) as [number, number, number, number])))) as unknown as Scalar;
    }
    const bulbs = plan.lamps.length, sheets = Math.max(1, Math.ceil(bulbs / 4)), sight = new Uint8Array(4 * wide * deep * sheets);
    for (let k = 0; k < bulbs; k++) for (let i = 0; i < wide * deep; i++) sight[4 * (i + (k >> 2) * wide * deep) + (k & 3)] = 255 * bytes[from[i] * step + FACES * channels.length + k];
    this.seen = new T.DataTexture(sight, wide, sheets * deep, T.RGBAFormat, T.UnsignedByteType);
    Object.assign(this.seen, { minFilter: T.LinearFilter, magFilter: T.LinearFilter, needsUpdate: true });
    this.target = new T.RenderTarget(wide, FACES * deep, { type: T.HalfFloatType, minFilter: T.LinearFilter, magFilter: T.LinearFilter, depthBuffer: false, generateMipmaps: false });
    this.target.texture.name = "Still air";
    const material = new T.NodeMaterial();
    material.fragmentNode = vec4(sum.add(coloured(plan, above, open)), 1) as never;
    material.blending = T.NoBlending;
    this.quad = new T.QuadMesh(material);
  }

  /** What a white surface sends back that stands at a place in the world and faces some way. */
  at(place: Vector, normal: Vector): Vector {
    const got = this.square(place, FACES);
    // A render target's first row is its top one.
    const seen = (a: number, along: Scalar) => (texture(this.target.texture, vec2(got.x, got.y.add(along.lessThan(0).select(float(2 * a + 1), float(2 * a)).div(FACES)))) as unknown as { level(l: Scalar): Four }).level(float(0) as unknown as Scalar).rgb.mul(along.mul(along));
    return seen(0, normal.x as unknown as Scalar).add(seen(1, normal.y as unknown as Scalar)).add(seen(2, normal.z as unknown as Scalar)) as unknown as Vector;
  }

  /** Where a place is in a picture of the ground that has so many of them below each other. */
  private square(place: Vector, sheets: number) {
    const { square, from: [x, z], size: [wide, deep] } = this.plan.air!;
    return place.xz.sub(vec2(x, z)).div(square).clamp(vec2(0.5), vec2(wide - 0.5, deep - 0.5)).div(vec2(wide, sheets * deep));
  }

  /** What comes straight from the lamps, for the camera. The scene has that in its light already, but nothing there shines
   *  because of it: it gets the gloss alone, as far as its light says that lamps reach it. Who moves gets all of it: rays
   *  find what is in the way of the lamps (`stillOcclusion`), or without them the squares of the ground know. */
  straight(builder: T.NodeBuilder) {
    const { lightingModel: model, reflectedLight, stillOpen } = builder.context as unknown as {
      lightingModel: T.PhysicalLightingModel; reflectedLight: Parameters<T.LightingModel["direct"]>[0]["reflectedLight"]; stillOpen?(b: unknown): T.Node<"vec2"> | undefined };
    const own = arrives.get((builder as unknown as { material: T.Material }).material), traced = stillOpen?.(builder), sheets = this.seen.image.height / this.plan.air!.size[1], ground = this.square(positionWorld as unknown as Vector, sheets).toVar();
    // Outside of the loop: their maps need derivatives.
    (normalView as unknown as Vector).toStack();
    const diffuse = vec3(0).toVar(), gloss = vec3(0).toVar(), free = float(0).toVar();
    for (const value of [model.clearcoatSpecularDirect, model.sheenSpecularDirect]) (value as unknown as Vector | null)?.toStack();
    (Fn(() => {
      Loop(this.count, ({ i }) => {
        const at = int(i).mul(2) as unknown as T.Node<"int">, lamp = this.shining.element(at).toVar() as unknown as Four, to = lamp.xyz.sub(positionWorld).toVar() as unknown as Vector, square = to.dot(to).toVar();
        If(square.lessThan(lamp.w.mul(lamp.w)), () => {
          const light = this.shining.element(at.add(1) as unknown as T.Node<"int">).toVar() as unknown as Four, share = square.div(lamp.w.mul(lamp.w)), edge = share.mul(share).oneMinus();
          const direction = (cameraViewMatrix.mul(vec4(to, 0)) as unknown as Four).xyz.normalize().toVar() as unknown as Vector;
          let colour = light.rgb.mul(edge.mul(edge)).div(square.max(0.01)) as unknown as Vector;
          if (own) free.addAssign(luma(colour).mul((normalView as unknown as Vector).dot(direction).max(0)).div(Math.PI));
          else if (!traced) {
            // A lamp that is not in the file has nothing in its way.
            const number = int(light.w), which = number.mod(4), of = texture(this.seen, vec2(ground.x, ground.y.add(float(number.div(4)).div(sheets)))) as unknown as { level(l: Scalar): Four };
            const picked = vec4(...([0, 1, 2, 3].map((k) => which.equal(k).select(1, 0)) as unknown as [number, number, number, number]));
            colour = colour.mul(number.lessThan(0).select(float(1), of.level(float(0) as unknown as Scalar).dot(picked))) as unknown as Vector;
          }
          model.direct({ lightDirection: direction, lightColor: colour, lightNode: NO_LIGHT, reflectedLight: { ...reflectedLight, directDiffuse: diffuse, directSpecular: gloss } } as never, builder);
        });
      });
    }, "void") as unknown as () => T.Node)().toStack();
    const through = own ? luma(own.lamps).div(free.max(1e-6)).clamp(0, 1).mul(traced ? traced.y : 1) : traced ? traced.y : float(1);
    if (!own) (reflectedLight.directDiffuse as unknown as { addAssign(v: unknown): void }).addAssign(diffuse.mul(through));
    (reflectedLight.directSpecular as unknown as { addAssign(v: unknown): void }).addAssign(gloss.mul(through));
  }

  /** Before the picture of a moment is drawn. */
  set(renderer: T.WebGPURenderer, moment: Moment) {
    let on = 0;
    for (const lamp of this.lamps) {
      const { color: { r, g, b }, intensity } = lamp;
      if (!(intensity > 0) || on === LAMPS) continue;
      const { x, y, z } = lamp.getWorldPosition(place), number = this.plan.lamps.findIndex((l) => Math.hypot(l[0] - x, l[1] - y, l[2] - z) < 0.3);
      this.rows[2 * on].set(x, y, z, lamp.distance > 0 ? lamp.distance : 1e4);
      this.rows[2 * on++ + 1].set(r * intensity, g * intensity, b * intensity, number);
    }
    this.count.value = on;
    price(this.plan, this.channels, moment, between(this.plan.suns.map((s) => s.at), moment.at), this.worth);
    const before = renderer.getRenderTarget(), { toneMapping, outputColorSpace } = renderer;
    renderer.setRenderTarget(this.target);
    this.quad.render(renderer);
    renderer.setRenderTarget(before);
    Object.assign(renderer, { toneMapping, outputColorSpace });
  }

  /** For the node context of the pass that draws the scene: what is not of it takes its light from the air. */
  context() {
    const source = (builder: unknown) => (builder as { material: T.Material }).material.userData.stillLit ? vec4(0, 0, 0, 1) : vec4(this.at(positionWorld as unknown as Vector, normalWorld as unknown as Vector).mul(Math.PI), 1);
    // A rough gloss has the light of all of them as well.
    const softRadiance = ({ material }: { material: T.Material }, environment: Vector) => {
      const own = arrives.get(material);
      return own ? mix(own.around, environment, own.open.mul(0.5).clamp(0, 0.5)) : this.at(positionWorld as unknown as Vector, normalWorld as unknown as Vector);
    };
    return context({ indirectDiffuse: (Fn(source as never) as unknown as () => Four)(), softRadiance } as never);
  }

  /** The same where rays end. The camera has it from the context. `lamps`: those whose light is in the file, for the rays
   *  that find who stands in it (`stillOcclusion`). They need not be visible. */
  light(lamps: readonly T.PointLight[] = []) { this.lamps = lamps; return new AirLight(this, lamps); }
}

class AirLight extends T.Light {
  readonly isStillAir = true;
  readonly air: StillAir;
  readonly lamps: readonly T.PointLight[];
  constructor(air: StillAir, lamps: readonly T.PointLight[]) { super(); this.air = air; this.lamps = lamps; this.name = "Still air"; }
}
class AirLightNode extends T.AnalyticLightNode<AirLight> {
  static get type() { return "AirLightNode"; }
  setup(builder: T.NodeBuilder) {
    if (!(builder as unknown as { isRayTraced?: boolean }).isRayTraced) {
      const { air, lamps } = this.light!, { lightingModel } = builder.context as { lightingModel?: unknown };
      if (lamps.length && lightingModel instanceof T.PhysicalLightingModel) air.straight(builder);
      return undefined as never;
    }
    (builder.context as unknown as { irradiance: Vector & { addAssign(v: Vector): void } }).irradiance.addAssign(this.light!.air.at(positionWorld as unknown as Vector, normalWorld as unknown as Vector).mul(Math.PI) as unknown as Vector);
    return undefined as never;
  }
}
(AirLight as unknown as { registerNode?(node: unknown): void }).registerNode?.(AirLightNode);

/** For each square the nearest one with light: nobody walks where there is none, but a car may stand there. */
function nearest(bytes: Uint8Array, step: number, used: number, wide: number, deep: number) {
  const out = new Int32Array(wide * deep).fill(-1), queue: number[] = [];
  for (let i = 0; i < out.length; i++) for (let k = 0; k < used; k++) if (bytes[i * step + k]) { out[i] = i; queue.push(i); break; }
  for (let q = 0; q < queue.length; q++) {
    const at = queue[q], x = at % wide, z = Math.floor(at / wide);
    for (const [i, j] of [[x - 1, z], [x + 1, z], [x, z - 1], [x, z + 1]]) if (i >= 0 && j >= 0 && i < wide && j < deep && out[i + j * wide] < 0) { out[i + j * wide] = out[at]; queue.push(i + j * wide); }
  }
  return out.map((v) => Math.max(0, v));
}
