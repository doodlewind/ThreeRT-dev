// The light of a prepared scene, at the moment. Its file has, for each vertex, the shares it gets of what the parts of the
// sky, the sun at some places of its path and the groups of lamps are worth. Which parts and groups there are is the
// app's to say (facts.ts); here they are priced for the hour and added up, once for each vertex. And a material for it:
// everything at once onto the display, for a GPU that has no time for passes over the screen.
import * as T from "three/webgpu";
import { attribute, cameraPosition, diffuseColor, dot, float, mat3, mix, normalLocal, modelWorldMatrix, positionWorld, renderGroup, smoothstep, texture, uniform, uniformArray, uv, varying, vec2, vec3, vec4, vertexColor } from "three/tsl";
import type { Channel, Plan } from "./file.ts";
import type { StillSun } from "./still-sun.ts";

type Scalar = T.Node<"float">;
type Vector = T.Node<"vec3">;
type Four = T.Node<"vec4">;
/** What it is worth now, as the light that a white surface sends back which faces the sun, or has all of the sky before it.
 *  Lamps: their colour, times how much stronger they are than when they were described. */
export type Moment = { at: number; sky: Record<string, T.Color>; sun: T.Color; lamps?: Record<string, T.Color> };
export type LightPlan = Pick<Plan, "channels" | "sky" | "groups" | "suns">;

export class StillLight {
  /** What falls on a surface from everywhere but the sun itself, and how much of the sun does: the cosine to it, or less
   *  where something is in the way. To be read at its corners. */
  readonly around: Vector;
  readonly sunny: Scalar;
  /** What the sun is worth, and where it stands. */
  readonly sun = uniform(new T.Color()).setGroup(renderGroup) as unknown as T.UniformNode<"color", T.Color>;
  readonly towards = uniform(new T.Vector3(0, 1, 0)).setGroup(renderGroup) as unknown as T.UniformNode<"vec3", T.Vector3>;
  /** How much of the sky there is before it. */
  readonly open: Scalar;
  private readonly plan: LightPlan;
  /** For four channels at a time: what each is worth in red, green and blue. */
  private readonly worth: T.Vector4[];
  /** How much each place of the sun's path counts now, by channel. */
  private readonly path: T.Vector4[];

  constructor(plan: LightPlan, name = "light") {
    this.plan = plan;
    const blocks = Math.floor(plan.channels.length / 4), row = (c: number, is: (channel: Channel) => boolean) => new T.Vector4(...[0, 1, 2, 3].map((k) => (is(plan.channels[c + k]) ? plan.channels[c + k].full : 0)));
    this.worth = Array.from({ length: 3 * blocks }, () => new T.Vector4());
    this.path = Array.from({ length: blocks }, () => new T.Vector4());
    const [worth, path] = [this.worth, this.path].map((list) => uniformArray(list, "vec4").setGroup(renderGroup) as unknown as { element(i: number): Four });
    let sum = vec3(0) as unknown as Vector, open = float(0) as unknown as Scalar, sunny = float(0) as unknown as Scalar;
    for (let b = 0; b < blocks; b++) {
      const root = attribute(name + b, "vec4") as unknown as Four, share = root.mul(root) as unknown as Four, sky = row(4 * b, ({ kind }) => kind === "sky");
      const kinds = plan.channels.slice(4 * b, 4 * b + 4).map(({ kind }) => kind);
      if (kinds.includes("sun")) sunny = sunny.add(dot(share, path.element(b))) as unknown as Scalar;
      if (kinds.some((kind) => kind !== "sun")) sum = sum.add(vec3(dot(share, worth.element(3 * b)), dot(share, worth.element(3 * b + 1)), dot(share, worth.element(3 * b + 2)))) as unknown as Vector;
      if (sky.length()) open = open.add(dot(share, vec4(sky.x, sky.y, sky.z, sky.w))) as unknown as Scalar;
    }
    this.around = sum;
    this.sunny = sunny;
    this.open = open;
  }

  /** `towards`: from the scene to the sun. Without it, it stands where the file has it at that moment. */
  set({ at, sky, sun, lamps }: Moment, towards?: T.Vector3) {
    const { channels, suns, groups, sky: parts } = this.plan, path = between(suns.map((s) => s.at), at);
    this.sun.value.copy(sun);
    if (towards) this.towards.value.copy(towards);
    else if (suns.length) { this.towards.value.setScalar(0); suns.forEach((s, i) => this.towards.value.addScaledVector(place.fromArray(s.towards), path[i])); this.towards.value.normalize(); }
    for (let c = 0; c < (4 * this.worth.length) / 3; c++) {
      const { kind, of, full } = channels[c], shines = kind === "sun-sent";
      this.path[c >> 2].setComponent(c & 3, kind === "sun" ? full * path[of] : 0);
      const colour = kind === "sky" ? sky[parts[of]] : shines ? sun : kind === "lamps" || kind === "lamps-sent" ? lamps?.[groups[of]] : undefined, much = shines ? full * path[of] : full;
      for (const [k, a] of (["r", "g", "b"] as const).entries()) this.worth[3 * (c >> 2) + k].setComponent(c & 3, colour ? colour[a] * much : 0);
    }
  }
}
/** How much each place of a path counts at a moment between two of them. */
export function between(places: readonly number[], at: number) {
  const out = places.map(() => 0);
  let i = places.findIndex((p) => p > at);
  if (i < 0) i = places.length;
  if (i === 0) out[0] = 1;
  else if (i === places.length) out[i - 1] = 1;
  else { const t = (at - places[i - 1]) / (places[i] - places[i - 1]); out[i - 1] = 1 - t; out[i] = t; }
  return out;
}

/** AgX as three.js has it (agxToneMapping) and the step to sRGB in one, for a phone: a polynomial of its logarithm, two
 *  powers and four matrices become a fraction and two. On 20 000 colours it is off by 2 of 255 on average, by 7 at most.
 *  The matrices by rows; the fraction's four factors and what is taken off. */
export const FILM = { into: [0.5448, 0.3738, 0.0814, 0.1404, 0.7541, 0.1054, 0.0888, 0.1789, 0.7323], curve: [12.7313, 9.1986, 12.3313, 14.6495, 0.0131], out: [1.9649, -0.8559, -0.1088, -0.2994, 1.3264, -0.027, -0.1644, -0.2382, 1.4025] } as const;
export const film = (light: Vector): Vector => {
  const [a, b, c, d, less] = FILM.curve, nine = mat3 as unknown as (...n: readonly number[]) => ReturnType<typeof mat3>, x = nine(...FILM.into).mul(light).toVar() as unknown as Vector;
  const y = x.mul(x.mul(a).add(b)).sub(less).div(x.mul(x.mul(c).add(d)).add(1)).max(0) as unknown as Vector;
  return nine(...FILM.out).mul(y).clamp(0, 1) as unknown as Vector;
};
/** The same for one colour, in numbers. */
export function filmed(light: readonly number[]): [number, number, number] {
  const [a, b, c, d, less] = FILM.curve, times = (m: readonly number[], v: readonly number[]) => [0, 1, 2].map((k) => m[3 * k] * v[0] + m[3 * k + 1] * v[1] + m[3 * k + 2] * v[2]);
  return times(FILM.out, times(FILM.into, light).map((x) => Math.max(0, (x * (a * x + b) - less) / (x * (c * x + d) + 1)))).map((x) => Math.min(1, Math.max(0, x))) as [number, number, number];
}

export type Surroundings = {
  light: StillLight;
  /** The sun's shadows close by. Without it they are as fine as the corners are. */
  sun?: StillSun;
  /** What a mirror shows of the sky in a direction in the world. Without it nothing shines. */
  sky?(direction: Vector): Vector;
  /** The air between: worked out at the corners. How much of what is behind it gets through, and what it adds. */
  air?(place: Vector): { clear: Scalar; haze: Vector };
  exposure: Scalar;
};
/** What a standard material looks like in the light of a prepared scene: its colour, map, roughness, metalness and what it
 *  sends out. `renderer` has no tone mapping and no colour space of its own then: this has both. */
export class StillMaterial extends T.NodeMaterial {
  private readonly from: T.MeshStandardMaterial;
  private readonly around: Surroundings;
  constructor(from: T.MeshStandardMaterial, around: Surroundings) {
    super();
    const { name, side, transparent, depthWrite, polygonOffset, polygonOffsetFactor, polygonOffsetUnits, opacity } = from;
    Object.assign(this, { name, side, transparent, depthWrite, polygonOffset, polygonOffsetFactor, polygonOffsetUnits, opacity });
    this.lights = this.fog = false;
    this.from = from;
    this.around = around;
  }
  private get shines() { return !!this.around.sky && (this.from.metalness > 0.1 || this.from.roughness < 0.45); }
  override customProgramCacheKey() {
    const { map, emissiveMap, vertexColors, metalness } = this.from;
    return [super.customProgramCacheKey(), !!this.around.sun, !!map, !!emissiveMap, vertexColors, this.shines, metalness > 0].join();
  }
  override setupDiffuseColor() { diffuseColor.assign(vec4(1)); }
  override setupLighting(builder: T.NodeBuilder) {
    const { from, around: { light, sun, sky, air, exposure } } = this, world = positionWorld as unknown as Vector, painted = from.vertexColors && builder.geometry!.hasAttribute("color");
    const own = <V>(get: () => V) => uniform(get() as never).onRenderUpdate(() => get() as never) as unknown;
    const colour = own(() => from.color) as Vector, tint = (painted ? vertexColor().rgb.mul(colour) : colour) as unknown as Vector;
    const { clear, haze } = air?.(world) ?? { clear: float(1) as unknown as Scalar, haze: vec3(0) as unknown as Vector };
    // At the corners, with the eye's opening: a phone has few steps for a pixel.
    const eye = cameraPosition.sub(world) as unknown as Vector, normal = modelWorldMatrix.mul(vec4(normalLocal, 0)).xyz.normalize() as unknown as Vector;
    const gain = exposure.mul(clear) as unknown as Scalar, ambient = varying(vec4(light.around.mul(gain), gain)) as unknown as Four, veil = varying(haze.mul(exposure).mul(clear.oneMinus())) as unknown as Vector;
    let received: Four;
    if (sun) {
      // Sheets are seen from both sides. The corners know how much of the sun gets there, and the pixels how it falls.
      const face = normal.mul(normal.dot(eye).lessThan(0).select(float(-1), float(1))) as unknown as Vector, facing = face.dot(light.towards) as unknown as Scalar;
      const shine = varying(vec2(facing, light.sunny.div(facing.max(0.08)).min(1))) as unknown as T.Node<"vec2">, lit = sun.through(world, face, shine.x, shine.y, varying as never);
      received = vec4(ambient.rgb.add((light.sun as unknown as Vector).mul(shine.x.max(0).mul(lit).mul(ambient.a))), ambient.a).toVar() as unknown as Four;
    } else received = ambient.add(varying(vec4((light.sun as unknown as Vector).mul(light.sunny).mul(gain), 0))) as unknown as Four;
    let shade = varying(tint) as unknown as Vector;
    if (from.map) shade = shade.mul(texture(from.map, varying(uv())).rgb) as unknown as Vector;
    let seen = shade.mul(received.rgb) as unknown as Vector;
    if (this.shines) {
      const n = varying(normal).normalize().toVar() as unknown as Vector, towards = varying(eye.normalize()) as unknown as Vector, across = n.dot(towards).abs().toVar(), r = n.mul(across.mul(2)).sub(towards).toVar() as unknown as Vector;
      const rough = own(() => from.roughness) as Scalar, metal = own(() => from.metalness) as Scalar, open = varying(light.open.mul(1.7).clamp(0, 1)) as unknown as Scalar;
      const slant = across.clamp(0, 1).oneMinus().toVar(), square = slant.mul(slant), least = mix(vec3(0.04), shade, metal) as unknown as Vector;
      const share = least.add((vec3(rough.oneMinus()) as unknown as Vector).max(least).sub(least).mul(square.mul(square).mul(slant)));
      // The sky where that is open, and what stands around elsewhere.
      const mirrored = mix(ambient.rgb.mul(0.42), sky!(r).mul(received.a), open.mul(smoothstep(0.02, 0.45, r.y))).mul(share);
      seen = seen.mul(metal.oneMinus()).add(mirrored) as unknown as Vector;
    }
    if (from.emissive.getHex() || from.emissiveMap) {
      let sent = (own(() => glow.copy(from.emissive).multiplyScalar(from.emissiveIntensity)) as Vector).mul(received.a) as unknown as Vector;
      sent = sent.mul(from.emissiveMap ? texture(from.emissiveMap, varying(uv())).rgb : shade) as unknown as Vector;
      seen = seen.add(sent) as unknown as Vector;
    }
    return film(seen.add(veil) as unknown as Vector) as never;
  }
}
const glow = new T.Color(), place = new T.Vector3();
