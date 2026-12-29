// What an app says of itself for the consoles, in the terms of its own three.js code, and the tool that asks it:
//
//   node console/still/app/declare.ts <app.ts> <prepared scene> <out>
//
// `app.ts` has a `StillApp` as its default export. Its functions are those the browser version calls each frame. They run
// here, once for each moment, and what they return goes to <out>/app.json, for the packers of all consoles. Nothing in it
// names one.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CatmullRomCurve3, DataUtils, HalfFloatType, Matrix4, Vector3, type Color, type DataTexture } from "three/webgpu";
import { exposureSettings, type ExposureOptions, type LocalExposureOptions } from "../../../packages/three/src/hybrid/scene/exposure.ts";
import type { Look, Plan } from "../../../packages/three/src/prepare/file.ts";
import { FILM, filmed } from "../../../packages/three/src/prepare/film.ts";
import type { Moment } from "../../../packages/three/src/prepare/still-light.ts";
import type { Lit } from "./materials.ts";

/** What everything is worth at one time: the browser's `Moment`, where the sun is, and how far the eye is open. `wetness` and
 *  `rain` are the scene's weather, 0 to 1 as everywhere in ThreeRT: how much water lies where rain gets to, and how much falls. */
export type Instant = Moment & { exposure: number; wetness?: number; rain?: number };
/** Light that goes by the hour alone. */
export interface ByHours {
  /** The times that a vertex knows its look at, two to four, in order. Others are between two of them. */
  moments: Instant[];
  /** Light from a direction where there is nothing but sky. */
  sky(way: Vector3, now: Instant): Color;
  /** What the air adds before the far, and the distance at which a third of that still gets through. */
  haze(now: Instant): Color;
  reach: number;
  /** How many times its own `emissiveIntensity` a surface sends out. 1 if there is nothing to say. */
  glow?(surface: string, now: Instant): number;
}
/** Light whose parts change apart from each other. What each is worth the game's script says for every picture (`Light` in
 *  packages/three/src/prepare/play.ts), and a vertex knows its share of each. */
export interface ByLight {
  /** The parts of the sky, in the order in which the script has them: how bright each is towards a direction, where the sky
   *  is worth 1. All of an even sky is 1. */
  sky: Record<string, (way: Vector3) => number>;
  /** The groups of lamps, in the order in which the script has them: what each is worth when it has all of its power. What a
   *  surface sends out goes with its group (`describe(mesh, { group })`), and always is there without one. There may be groups that
   *  only bodies have: their lamps light nothing else. */
  lamps: Record<string, Color>;
  /** The picture of the sky's clouds: an equirectangular one like three.js's `scene.background`, in linear light, whose data is
   *  there. It spreads what the parts are worth over the sky, which stays as bright as a whole. */
  clouds?(): DataTexture;
  /** One sees the sun: so many degrees across, and a glare around it that the cosine of the angle to it, raised to this power,
   *  fades by. The script says what both are worth. */
  sun?: { across: number; glare: number };
  /** The eye gets used to how bright a picture is, as ThreeRT's `createExposureMeter` has it: what the script says of `exposure` is
   *  multiplied with that. `local`: and to a part of it that is far brighter or darker than the whole, as `localGain` of that has
   *  it, where a console works the sun out in every pixel: there one sees what it does. */
  adapts?: ExposureOptions & { local?: LocalExposureOptions };
  /** What is brighter than `threshold`, before the eye gets used to it, scatters light over the picture: the numbers of three.js's
   *  `bloom`. A console with no time for that leaves it out. */
  glows?: { strength: number; radius: number; threshold: number };
  /** Air hides the far by the square of the distance, as three.js's FogExp2 does. */
  squared?: boolean;
  /** Whether it ever rains. */
  rains?: boolean;
}
/** A camera that goes its way, and others that go theirs. */
export interface Walk {
  /** Where the camera goes by itself: places of the eye in the world, y up, joined to a smooth closed line. */
  route: readonly (readonly [number, number, number])[];
  /** Metres a second; how far ahead it looks, and how much higher than the line; degrees from top to bottom. */
  speed: number;
  ahead?: number;
  lift?: number;
  fov?: number;
  /** The time at the start of the walk and at its end. */
  hours: readonly [number, number];
  /** What goes its way by itself: `count` of a body of the scene (`describe(object, { body })`), evenly along a line for the
   *  place that its coordinates count from, at so many metres a second. The line is smooth and closed, or with `open` they
   *  come in at its start and leave at its end. */
  movers?: { body: string; route: readonly (readonly [number, number, number])[]; speed: number; count?: number; open?: boolean }[];
}
/** A script of its own. */
export interface Game {
  /** Where its `Play` is the default export (packages/three/src/prepare/play.ts). Paths count from the app's file. */
  play: string;
  /** The bodies of the scene in the order in which the script counts them. */
  cast?: readonly string[];
  /** Its HUD of components, for whoever has a touch screen and no pad (docs/HUD.md): it moves and looks around by itself, and
   *  shares the script's modules. A console with a pad has `words` instead. */
  hud?: string;
}
/** What a button does, in the names of a standard pad: LS, RS, L3, R3, A, B, X, Y, LB, RB, LT, RT, Start, Select, and arrows. */
export interface Control { keys: readonly string[]; label: string }
/** What somebody with a pad gets to read: a line when the picture is first there, and behind Select a page with all of it. That
 *  button is the page's own: a game never hears of it. */
export interface Words {
  title: string;
  under?: string;
  /** Those that the line has too, and those that only the page has. Each has the names that a device has for its buttons, and
   *  one without such a button does not have it. */
  controls: readonly Control[];
  more?: readonly Control[];
}
/** One thing that an app can do with less of: `quality.declare` of docs/STATS.md. */
interface Axis {
  name: string; relieves: readonly string[]; steps: readonly string[]; rank?: readonly number[];
  /** What applies it, if that is not called as it is: whoever draws a prepared scene has `detail` (what moves may be 1, 2, 4...
   *  times as far from its shape), `samples` (one to a pixel, not four) and `mirror` (wet ground without what is above it). */
  hand?: string;
}
export type StillApp = (ByHours | ByLight) & (Walk | Game) & {
  words?: Words;
  /** What it can do with less of on a device that is too slow. The script's own `hands` apply some axes. One that nobody has a hand
   *  for is none. */
  quality?: { rates?: readonly number[]; rateRank?: readonly number[]; axes: readonly Axis[] };
  /** The picture of a surface's `map`, and what its linear colours are multiplied by if not by 1. The surface's own colour times
   *  that is what one sees. Paths count from the app's file. `relief`: its `normalMap`, and what of that is on the surface, as
   *  `normalScale` has it, for a console that has the sun in every pixel. */
  map?(surface: string, look: Look): { file: string; scale?: number; relief?: { file: string; depth: number } } | undefined;
  /** Ground that gets wet where there is sky over it: it darkens then, and mirrors what is above it. How much of the moment's
   *  `wetness` it takes, 0 to 1. Without this nothing does. */
  wets?(surface: string): number;
  /** What is itself the water that stands somewhere: it is there only while there is some, and nothing of it is seen in dry weather. */
  water?(surface: string): boolean;
};

/** Rings and spokes of the sky's dome: closer together near the horizon, where it changes most. */
const RINGS = [-90, -45, -20, -8, -3, 0, 2, 4.5, 8, 13, 20, 30, 45, 65, 90], SPOKES = 48;
/** Metres between the places of the route in the file. */
const STEP = 0.5;

const three = ({ r, g, b }: Color) => [r, g, b], short = (v: number) => Number(v.toPrecision(6));

/** For what reflects a sky: a colour straight up, one at the horizon and how fast the one turns into the other. For several
 *  skies at once, each a colour for a direction. */
function fit(skies: ((way: Vector3) => number[])[]) {
  const heights = Array.from({ length: 40 }, (_, i) => (i + 0.5) / 40), around = (y: number) => Array.from({ length: 16 }, (_, i) => new Vector3(Math.cos((i * Math.PI) / 8) * Math.sqrt(1 - y * y), y, Math.sin((i * Math.PI) / 8) * Math.sqrt(1 - y * y)));
  const mean = (list: number[][]) => [0, 1, 2].map((c) => list.reduce((sum, v) => sum + v[c]!, 0) / list.length), profile = skies.map((at) => heights.map((y) => mean(around(y).map(at))));
  return [1, 2, 3, 4.5, 6.5, 9, 13].map((band) => {
    // Least squares for the two colours.
    let off = 0;
    const ends = profile.map((rows) => {
      let [aa, ab, bb] = [0, 0, 0];
      const a = [0, 0, 0], b = [0, 0, 0];
      rows.forEach((v, i) => { const h = Math.exp(-band * heights[i]!), z = 1 - h; aa += h * h; ab += h * z; bb += z * z; v.forEach((c, k) => { a[k]! += h * c; b[k]! += z * c; }); });
      const det = aa * bb - ab * ab, horizon = a.map((v, k) => (v * bb - b[k]! * ab) / det), zenith = b.map((v, k) => (v * aa - a[k]! * ab) / det), most = Math.max(1e-6, ...rows.flat());
      rows.forEach((v, i) => { const h = Math.exp(-band * heights[i]!); v.forEach((c, k) => { off += ((horizon[k]! * h + zenith[k]! * (1 - h) - c) / most) ** 2; }); });
      return { zenith: zenith.map((v) => Math.max(0, v)), horizon: horizon.map((v) => Math.max(0, v)) };
    });
    return { band, off, ends };
  }).sort((a, b) => a.off - b.off)[0]!;
}
/** What of the dome is seen, by ring and spoke. */
const dome = <V>(of: (way: Vector3) => V) => ({ rings: RINGS, spokes: SPOKES, colours: RINGS.map((degrees) => Array.from({ length: SPOKES }, (_, i) => {
  const a = (i * 2 * Math.PI) / SPOKES, e = (degrees * Math.PI) / 180;
  return of(new Vector3(Math.cos(a) * Math.cos(e), Math.sin(e), Math.sin(a) * Math.cos(e)));
})) });
/** Pixels of the sky's picture to a side. From straight above it is a disc whose rim is the horizon. */
const HEAVEN = 512;
/** Where a direction is in that, 0 to 1. Below the horizon it is what is as far above. */
export const heavenly = ({ x, y, z }: { x: number; y: number; z: number }) => [x, z].map((v) => 0.5 + ((0.5 - 1 / HEAVEN) * v) / (1 + Math.abs(y)));
/** An equirectangular picture as that: linear light, the mean of what falls on level ground being 1. */
function clouded({ image, type }: DataTexture) {
  const { data, width, height } = image as { data: ArrayLike<number>; width: number; height: number }, channels = data.length / (width * height), light = (i: number) => (type === HalfFloatType ? DataUtils.fromHalfFloat(data[i]!) : data[i]!);
  const out = new Float32Array(3 * HEAVEN * HEAVEN), mean = [0, 0, 0], FINE = 4;
  let all = 0;
  for (let j = 0; j < HEAVEN; j++) for (let i = 0; i < HEAVEN; i++) for (let k = 0; k < FINE * FINE; k++) {
    let x = ((i + ((k % FINE) + 0.5) / FINE) / HEAVEN - 0.5) / (0.5 - 1 / HEAVEN), z = ((j + (Math.floor(k / FINE) + 0.5) / FINE) / HEAVEN - 0.5) / (0.5 - 1 / HEAVEN);
    const far = Math.hypot(x, z), rim = Math.min(1, far), y = (1 - rim * rim) / (1 + rim * rim);
    if (far > 1) { x /= far; z /= far; }
    // three.js's `equirectUV`: the first row is straight down.
    const u = (Math.atan2(z, x) / (2 * Math.PI) + 0.5) * width - 0.5, v = Math.min(height - 1, (Math.asin(y) / Math.PI + 0.5) * height - 0.5), a = Math.floor(u), b = Math.floor(v);
    for (let c = 0; c < 3; c++) {
      let got = 0;
      for (let n = 0; n < 4; n++) got += (n & 1 ? u - a : 1 - u + a) * (n & 2 ? v - b : 1 - v + b) * light(channels * (Math.min(height - 1, b + (n >> 1)) * width + ((a + (n & 1) + width) % width)) + c);
      out[3 * (j * HEAVEN + i) + c]! += got / (FINE * FINE);
      // As large as it is in the sky, times how it falls on the ground.
      if (far < 1) mean[c]! += got * y * (1 + y) ** 2;
    }
    if (far < 1) all += y * (1 + y) ** 2;
  }
  return out.map((v, i) => (v * all) / mean[i % 3]!);
}
type Asked = Pick<Plan, "surfaces" | "world" | "sky" | "groups" | "bodies" | "suns">;
/** What it says of its light. `values`: the names of what is worth something, parts of the sky and then groups of lamps. The sun
 *  comes after them. */
function byHours(app: ByHours, plan: Asked, keys: string[]) {
  const weather = (what: "wetness" | "rain", now: Instant) => { const v = now[what] ?? 0; if (!(v >= 0 && v <= 1)) throw new Error(`${what} of ${v} at ${now.at}: it is 0 to 1`); return v; };
  const { moments, reach } = app;
  if (moments.length < 1 || moments.length > 4 || moments.some((m, i) => i && !(m.at > moments[i - 1]!.at))) throw new Error("one to four moments, in order");
  const colours = moments.map((now) => (way: Vector3) => filmed(three(app.sky(way, now)).map((v) => v * now.exposure))), { band, ends } = fit(colours);
  return {
    light: { moments: moments.length } as Lit, values: { sky: plan.sky, lamps: plan.groups }, reach, band, rains: moments.some((now) => now.rain),
    moments: moments.map((now, i) => {
      for (const [names, given] of [[plan.sky, now.sky], [plan.groups, now.lamps ?? {}]] as const) for (const name of names) if (!given[name]) throw new Error(`nothing is said of ${name} at ${now.at}`);
      return {
        at: now.at, exposure: now.exposure, wetness: weather("wetness", now), rain: weather("rain", now), sun: three(now.sun), sky: Object.fromEntries(plan.sky.map((name) => [name, three(now.sky[name]!)])), lamps: Object.fromEntries(plan.groups.map((name) => [name, three(now.lamps![name]!)])),
        haze: filmed(three(app.haze(now)).map((v) => v * now.exposure)), zenith: ends[i]!.zenith.map((v) => Math.min(1, v)), horizon: ends[i]!.horizon.map((v) => Math.min(1, v)),
        glow: Object.fromEntries(keys.map((key) => [key, app.glow?.(key, now) ?? 1])),
      };
    }),
    /** A colour of the display for each moment. */
    dome: dome((way) => colours.map((of) => of(way).map(short))),
  };
}
function byLight(app: ByLight, plan: Asked) {
  const sky = Object.keys(app.sky), lamps = Object.keys(app.lamps), sends = ({ look, lamps }: { look: Look; lamps?: string }) => (look.opacity === 1 && look.intensity * Math.max(...look.emissive) > 0 ? [lamps ?? ""] : []);
  for (const [names, given] of [[plan.sky, sky], [plan.groups, lamps]] as const) for (const name of names) if (!given.includes(name)) throw new Error(`nothing is said of ${name}`);
  const parts = (plan.bodies ?? []).flatMap((body) => body.parts), of = (names: string[]) => [...new Set(names)].sort(), standing = of(plan.surfaces.flatMap(sends)), moving = of(parts.flatMap(sends));
  for (const name of [...standing, ...moving]) if (name && !lamps.includes(name)) throw new Error(`nothing is said of ${name}`);
  if (moving.length > 4) throw new Error(`bodies have lamps of ${moving.length} groups: up to four`);
  if (sky.length > 4) throw new Error(`${sky.length} parts of the sky: up to four`);
  const at = (group: string) => (group ? sky.length + lamps.indexOf(group) : sky.length + lamps.length + 1), seen = Object.values(app.sky), { band, ends } = fit(seen.map((of) => (way) => { const v = of(way); return [v, v, v]; }));
  /** What a vertex has a share of: `of` is its place among the values, `sun` that of the sun on its path. After all others there
   *  is what always is worth 1. A group that lights nothing that stands may light up a surface. */
  const lights = [...plan.sky.map((name) => ({ of: sky.indexOf(name) })), ...plan.groups.map((name) => ({ of: at(name) })), ...plan.suns.map((_, sun) => ({ of: sky.length + lamps.length, sun })), ...standing.filter((name) => !plan.groups.includes(name)).map((name) => ({ of: at(name) }))];
  const clouds = app.clouds && clouded(app.clouds()), most = clouds?.reduce((a, b) => Math.max(a, b), 0);
  return {
    light: { shares: lights.length, skies: plan.sky.length, suns: [plan.sky.length + plan.groups.length, plan.suns.length], ...(app.squared && { squared: true }), ...(most && { clouds: short(most) }), ...(app.sun && { sun: { across: (app.sun.across * Math.PI) / 180, glare: app.sun.glare } }),
      ...(app.adapts?.local && { local: { strength: 0.3, shadows: 1.25, highlights: 1.5, ...app.adapts.local, middle: exposureSettings(app.adapts).middleGrey } }),
    } as Lit, clouds, values: { sky, lamps }, lights, band, rains: !!app.rains,
    lamps: Object.fromEntries(lamps.map((name) => [name, three(app.lamps[name]!)])), switches: moving, ...(app.adapts && { adapts: exposureSettings(app.adapts) }), ...(app.glows && { glows: app.glows }), ends: ends.map(({ zenith, horizon }) => [zenith[0]!, horizon[0]!]),
    /** How bright each part of the sky is. */
    dome: dome((way) => seen.map((of) => short(of(way)))),
  };
}
/** Surfaces with one picture share it, under one name: that of its file, or of another one so called and a number. */
function pictured(maps: { key: string; file: string; scale: number; flipY: boolean; relief?: { file: string; depth: number } }[]) {
  const names = new Map<string, string>(), taken = (name: string) => [...names.values()].includes(name);
  return Object.fromEntries(maps.map(({ key, ...map }) => {
    const one = `${map.file} ${map.flipY} ${map.relief?.file}`, plain = basename(map.file, extname(map.file)).replace(/[^\w-]/g, "_");
    let name = names.get(one) ?? plain;
    for (let n = 2; !names.has(one) && taken(name); n++) name = `${plain}-${n}`;
    names.set(one, name);
    return [key, { name, ...map }];
  }));
}
const lies = <T extends { light: Lit }>(made: T, relief: boolean): T => (relief ? { ...made, light: { ...made.light, relief } } : made);
/** All that a packer has to know, in plain numbers. */
export function declared(app: StillApp, plan: Asked) {
  const bodies = plan.bodies ?? [], names = bodies.map(({ name }) => name), known = (name: string) => { if (!names.includes(name)) throw new Error(`the scene has no body ${name}`); return name; };
  // Of what stands and what moves: both can send out light.
  const looks = new Map([...plan.surfaces, ...bodies.flatMap(({ parts }) => parts)].map(({ key, look }) => [key, look])), keys = [...looks.keys()];
  const path = (route: Walk["route"], closed: boolean) => {
    const line = new CatmullRomCurve3(route.map((p) => new Vector3(...p)), closed, "centripetal"), long = line.getLength(), steps = Math.max(1, Math.round(long / STEP)), at = new Vector3();
    return { step: long / steps, route: Array.from({ length: closed ? steps : steps + 1 }, (_, i) => { line.getPointAt(i / steps, at); return [at.x, at.y, at.z].map(short); }) };
  };
  const walk = ({ route, speed, hours, ahead = 7, lift = 0.75, fov = 49, movers = [] }: Walk) => ({
    speed, ahead, lift, fov, hours, ...path(route, true),
    movers: movers.map(({ body, route, speed, count = 1, open = false }) => ({ body: known(body), speed, count, open, ...path(route, !open) })),
  });
  const plainly = ({ keys, label }: Control) => ({ keys: [...keys], label });
  const words = app.words && { title: app.words.title, under: app.words.under ?? "", controls: app.words.controls.map(plainly), more: (app.words.more ?? []).map(plainly) };
  if (!("moments" in app) && !("play" in app)) throw new Error("light that does not go by the hour needs a script that says what it is worth: `play`");
  return {
    film: FILM, ...("moments" in app ? byHours(app, plan, keys) : lies(byLight(app, plan), keys.some((key) => app.map?.(key, looks.get(key)!)?.relief))),
    maps: pictured(keys.flatMap((key) => { const look = looks.get(key)!, map = app.map?.(key, look); return map ? [{ key, scale: 1, ...map, flipY: look.flipY ?? true }] : []; })),
    wets: Object.fromEntries(plan.surfaces.flatMap(({ key }) => { const share = Math.min(1, app.wets?.(key) ?? 0); return share > 0 ? [[key, share]] : []; })),
    waters: plan.surfaces.map(({ key }) => key).filter((key, i, all) => all.indexOf(key) === i && app.water?.(key)),
    ...("play" in app ? { play: app.play, ...(app.hud && { hud: app.hud }), cast: (app.cast ?? []).map(known) } : { walk: walk(app), cast: names }),
    ...(words && { words }),
    ...(app.quality && { quality: { rates: app.quality.rates, rateRank: app.quality.rateRank, axes: app.quality.axes } }),
    /** From the world to the coordinates of the file, by columns. */
    inside: new Matrix4().fromArray(plan.world).invert().toArray(),
  };
}

if (import.meta.main) {
  const [path, scene, out] = process.argv.slice(2);
  if (!out) throw new Error("declare.ts <app.ts> <prepared scene, without its ending> <out>");
  const app = (await import(pathToFileURL(resolve(path!)).href)).default as StillApp, plan = JSON.parse(readFileSync(`${scene}.json`, "utf8")) as Plan;
  const { clouds, ...made } = { clouds: undefined, ...declared(app, plan) } as ReturnType<typeof declared> & { clouds?: Float32Array }, from = (file: string) => resolve(dirname(resolve(path!)), file);
  mkdirSync(out, { recursive: true });
  if (clouds) writeFileSync(join(out, "clouds.f32"), clouds);
  writeFileSync(join(out, "app.json"), JSON.stringify({ ...made, ...(clouds && { clouds: { file: resolve(out, "clouds.f32"), size: HEAVEN } }), ...("play" in made && { play: from(made.play!), ...(made.hud && { hud: from(made.hud) }) }), maps: Object.fromEntries(Object.entries(made.maps).map(([key, map]) => [key, { ...map, file: from(map.file), ...(map.relief && { relief: { ...map.relief, file: from(map.relief.file) } }) }])) }));
  const light = "moments" in made.light ? `${made.light.moments} moments` : `${made.light.shares} lights`;
  console.log(`${light}, ${Object.keys(made.maps).length} maps, ${"walk" in made && made.walk ? `a walk of ${(made.walk.route.length * made.walk.step).toFixed(0)} m` : "a script of its own"}; the sky fits exp(-${made.band} y)`);
}
