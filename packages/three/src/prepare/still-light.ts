// The light of a prepared scene, at the moment. Its file has, for each vertex, the shares it gets of what the parts of the
// sky, the sun at some places of its path and the groups of lamps are worth. Which parts and groups there are is the
// app's to say (facts.ts); here they are priced for the hour and added up, once for each vertex. And a material for it:
// everything at once onto the display, for a GPU that has no time for passes over the screen.
import * as T from "three/webgpu";
import { attribute, cameraPosition, diffuseColor, dot, float, mix, normalLocal, modelWorldMatrix, positionWorld, renderGroup, smoothstep, texture, uniform, uniformArray, uv, varying, vec2, vec3, vec4, vertexColor } from "three/tsl";
import type { Channel, Plan } from "./file.ts";
import { FILM } from "./film.ts";
import type { StillSun } from "./still-sun.ts";

export { FILM, filmed } from "./film.ts";

type Scalar = T.Node<"float">;
type Vector = T.Node<"vec3">;
type Four = T.Node<"vec4">;
/** What it is worth now, as the light that a white surface sends back which faces the sun, or has all of the sky before it.
 *  Lamps: their colour, times how much stronger they are than when they were described. */
export type Moment = { at: number; sky: Record<string, T.Color>; sun: T.Color; lamps?: Record<string, T.Color> };
export type LightPlan = Pick<Plan, "channels" | "sky" | "groups" | "suns" | "sent">;
/** Four channels in the light of the moment: those of the sky, and the others but the sun itself. */
export function priced(kinds: readonly Channel["kind"][], share: Four, worth: (row: number) => Four): { sky?: Vector; lamps?: Vector; others?: Vector } {
  const part = (is: (kind: Channel["kind"]) => boolean) => {
    const mask = [0, 1, 2, 3].map((k) => Number(k < kinds.length && is(kinds[k]))) as [number, number, number, number];
    if (!mask.some(Boolean)) return;
    const of = (mask.every(Boolean) ? share : share.mul(vec4(...mask))) as unknown as Four;
    return vec3(dot(of, worth(0)), dot(of, worth(1)), dot(of, worth(2))) as unknown as Vector;
  };
  return { sky: part((kind) => kind === "sky"), lamps: part((kind) => kind === "lamps"), others: part((kind) => kind !== "sky" && kind !== "sun" && kind !== "lamps") };
}
/** Light of the sky with the colour of the surfaces it came by: `open` is how much of the sky there is, that light included. */
export const coloured = ({ sent }: Pick<Plan, "sent">, light: Vector, open: Scalar) =>
  (sent ? light.mul(mix(vec3(1), vec3(...sent.colour), float(sent.sky[0]).sub(open.mul(sent.sky[1])).clamp(0, 1))) : light) as unknown as Vector;

export class StillLight {
  /** What falls on a surface from everywhere but the sun itself, and how much of the sun does: the cosine to it, or less
   *  where something is in the way. To be read at its corners. */
  readonly around: Vector;
  /** Its two parts: from the lamps, and from the sky and the surfaces that the sun shines on. */
  readonly lamps: Vector;
  readonly rest: Vector;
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
    let sum = vec3(0) as unknown as Vector, lit = vec3(0) as unknown as Vector, above = vec3(0) as unknown as Vector, open = float(0) as unknown as Scalar, sunny = float(0) as unknown as Scalar;
    for (let b = 0; b < blocks; b++) {
      const root = attribute(name + b, "vec4") as unknown as Four, share = root.mul(root) as unknown as Four, sky = row(4 * b, ({ kind }) => kind === "sky");
      const kinds = plan.channels.slice(4 * b, 4 * b + 4).map(({ kind }) => kind);
      if (kinds.includes("sun")) sunny = sunny.add(dot(share, path.element(b))) as unknown as Scalar;
      const parts = priced(kinds, share, (row) => worth.element(3 * b + row));
      if (parts.sky) above = above.add(parts.sky) as unknown as Vector;
      if (parts.lamps) lit = lit.add(parts.lamps) as unknown as Vector;
      if (parts.others) sum = sum.add(parts.others) as unknown as Vector;
      if (sky.length()) open = open.add(dot(share, vec4(sky.x, sky.y, sky.z, sky.w))) as unknown as Scalar;
    }
    this.lamps = lit;
    this.rest = sum.add(coloured(plan, above, open)) as unknown as Vector;
    this.around = lit.add(this.rest) as unknown as Vector;
    this.sunny = sunny;
    this.open = open;
  }

  /** `towards`: from the scene to the sun. Without it, it stands where the file has it at that moment. */
  set(moment: Moment, towards?: T.Vector3) {
    const { channels, suns } = this.plan, path = between(suns.map((s) => s.at), moment.at);
    this.sun.value.copy(moment.sun);
    if (towards) this.towards.value.copy(towards);
    else if (suns.length) { this.towards.value.setScalar(0); suns.forEach((s, i) => this.towards.value.addScaledVector(place.fromArray(s.towards), path[i])); this.towards.value.normalize(); }
    for (let c = 0; c < (4 * this.worth.length) / 3; c++) this.path[c >> 2].setComponent(c & 3, channels[c].kind === "sun" ? channels[c].full * path[channels[c].of] : 0);
    price(this.plan, channels, moment, path, this.worth);
  }
}
/** What each channel is worth in red, green and blue at a moment: three rows for each four of them. */
export function price({ sky: parts, groups, sent }: Pick<Plan, "sky" | "groups" | "sent">, channels: readonly Channel[], { sky, sun, lamps }: Moment, path: readonly number[], worth: readonly T.Vector4[]) {
  for (let c = 0; c < (4 * worth.length) / 3; c++) {
    const channel = channels[c], shines = channel?.kind === "sun-sent";
    const colour = !channel ? undefined : channel.kind === "sky" ? sky[parts[channel.of]] : shines ? sun : channel.kind === "lamps" || channel.kind === "lamps-sent" ? lamps?.[groups[channel.of]] : undefined;
    const by = channel?.kind.endsWith("-sent") ? sent?.colour : undefined, much = !channel ? 0 : shines ? channel.full * path[channel.of] : channel.full;
    for (const [k, a] of (["r", "g", "b"] as const).entries()) worth[3 * (c >> 2) + k].setComponent(c & 3, colour ? colour[a] * much * (by?.[k] ?? 1) : 0);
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

/** `FILM` as a node. */
export const film = (light: Vector): Vector => {
  const { grey, a, b, less, much, off } = FILM, three = (of: readonly [number, number, number]) => vec3(...of) as unknown as Vector;
  const x = light.add(light.dot(three(grey))).toVar() as unknown as Vector, y = x.sub(less).mul(x.mul(x.add(a)).add(b).inverseSqrt()).toVar() as unknown as Vector;
  return y.mul(much).sub(y.dot(three(off))).clamp(0, 1) as unknown as Vector;
};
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
      if (from.emissiveMap) sent = sent.mul(texture(from.emissiveMap, varying(uv())).rgb) as unknown as Vector;
      else if (painted) sent = sent.mul(varying(vertexColor().rgb)) as unknown as Vector;
      seen = seen.add(sent) as unknown as Vector;
    }
    return film(seen.add(veil) as unknown as Vector) as never;
  }
}
const glow = new T.Color(), place = new T.Vector3();
