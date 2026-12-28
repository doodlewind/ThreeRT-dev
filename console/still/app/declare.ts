// What an app says of itself for the consoles, in the terms of its own three.js code, and the tool that asks it:
//
//   node console/still/app/declare.ts <app.ts> <prepared scene> <out>
//
// `app.ts` has a `StillApp` as its default export. Its functions are those the browser version calls each frame. They run
// here, once for each moment, and what they return goes to <out>/app.json, for the packers of all consoles. Nothing in it
// names one.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CatmullRomCurve3, Matrix4, Vector3, type Color } from "three/webgpu";
import type { Plan } from "../../../packages/three/src/prepare/file.ts";
import { FILM, filmed, type Moment } from "../../../packages/three/src/prepare/still-light.ts";

/** What everything is worth at one time: the browser's `Moment`, where the sun is, and how far the eye is open. `wetness` and
 *  `rain` are the scene's weather, 0 to 1 as everywhere in ThreeRT: how much water lies where rain gets to, and how much falls. */
export type Instant = Moment & { exposure: number; wetness?: number; rain?: number };
export interface StillApp {
  /** The times that a vertex knows its look at, two to four, in order. Others are between two of them. */
  moments: Instant[];
  /** Light from a direction where there is nothing but sky. */
  sky(way: Vector3, now: Instant): Color;
  /** What the air adds before the far, and the distance at which a third of that still gets through. */
  haze(now: Instant): Color;
  reach: number;
  /** How many times its own `emissiveIntensity` a surface sends out. 1 if there is nothing to say. */
  glow?(surface: string, now: Instant): number;
  /** The picture of a surface's `map`, and what its linear colours are multiplied by. The surface's own colour times that is
   *  what one sees: in what stands still they are one on average. Paths count from the app's file. */
  map?(surface: string): { file: string; scale: number } | undefined;
  /** Ground that gets wet where there is sky over it: it darkens then, and mirrors what is above it. How much of the moment's
   *  `wetness` it takes, 0 to 1. Without this nothing does. */
  wets?(surface: string): number;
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

/** Rings and spokes of the sky's dome: closer together near the horizon, where it changes most. */
const RINGS = [-90, -45, -20, -8, -3, 0, 2, 4.5, 8, 13, 20, 30, 45, 65, 90], SPOKES = 48;
/** Metres between the places of the route in the file. */
const STEP = 0.5;

const three = ({ r, g, b }: Color) => [r, g, b], short = (v: number) => Number(v.toPrecision(6));

/** All that a packer has to know, in plain numbers. */
export function declared(app: StillApp, plan: Pick<Plan, "surfaces" | "world" | "sky" | "groups" | "bodies">) {
  const weather = (what: "wetness" | "rain", now: Instant) => { const v = now[what] ?? 0; if (!(v >= 0 && v <= 1)) throw new Error(`${what} of ${v} at ${now.at}: it is 0 to 1`); return v; };
  const { moments, reach, route, speed, hours, ahead = 7, lift = 0.75, fov = 49 } = app;
  if (moments.length < 1 || moments.length > 4 || moments.some((m, i) => i && !(m.at > moments[i - 1]!.at))) throw new Error("one to four moments, in order");
  const colours = moments.map((now) => (way: Vector3) => filmed(three(app.sky(way, now)).map((v) => v * now.exposure)));
  // For what reflects the sky, a colour straight up, one at the horizon and how fast the one turns into the other.
  const heights = Array.from({ length: 40 }, (_, i) => (i + 0.5) / 40), around = (y: number) => Array.from({ length: 16 }, (_, i) => new Vector3(Math.cos((i * Math.PI) / 8) * Math.sqrt(1 - y * y), y, Math.sin((i * Math.PI) / 8) * Math.sqrt(1 - y * y)));
  const mean = (list: number[][]) => [0, 1, 2].map((c) => list.reduce((sum, v) => sum + v[c]!, 0) / list.length), profile = colours.map((at) => heights.map((y) => mean(around(y).map(at))));
  const fits = [1, 2, 3, 4.5, 6.5, 9, 13].map((band) => {
    // Least squares for the two colours.
    let off = 0;
    const ends = profile.map((rows) => {
      let [aa, ab, bb] = [0, 0, 0];
      const a = [0, 0, 0], b = [0, 0, 0];
      rows.forEach((v, i) => { const h = Math.exp(-band * heights[i]!), z = 1 - h; aa += h * h; ab += h * z; bb += z * z; v.forEach((c, k) => { a[k]! += h * c; b[k]! += z * c; }); });
      const det = aa * bb - ab * ab, horizon = a.map((v, k) => (v * bb - b[k]! * ab) / det), zenith = b.map((v, k) => (v * aa - a[k]! * ab) / det);
      rows.forEach((v, i) => { const h = Math.exp(-band * heights[i]!); v.forEach((c, k) => { off += (horizon[k]! * h + zenith[k]! * (1 - h) - c) ** 2; }); });
      return { zenith: zenith.map((v) => Math.min(1, Math.max(0, v))), horizon: horizon.map((v) => Math.min(1, Math.max(0, v))) };
    });
    return { band, off, ends };
  }).sort((a, b) => a.off - b.off)[0]!;
  const path = (route: StillApp["route"], closed: boolean) => {
    const line = new CatmullRomCurve3(route.map((p) => new Vector3(...p)), closed, "centripetal"), long = line.getLength(), steps = Math.max(1, Math.round(long / STEP)), at = new Vector3();
    return { step: long / steps, route: Array.from({ length: closed ? steps : steps + 1 }, (_, i) => { line.getPointAt(i / steps, at); return [at.x, at.y, at.z].map(short); }) };
  };
  // Of what stands and what moves: both can send out light.
  const looks = new Map([...plan.surfaces, ...(plan.bodies ?? []).flatMap(({ parts }) => parts)].map(({ key, look }) => [key, look])), keys = [...looks.keys()];
  return {
    film: FILM, reach, speed, ahead, lift, fov, hours, band: fits.band,
    moments: moments.map((now, i) => {
      for (const [names, given] of [[plan.sky, now.sky], [plan.groups, now.lamps ?? {}]] as const) for (const name of names) if (!given[name]) throw new Error(`nothing is said of ${name} at ${now.at}`);
      return {
        at: now.at, exposure: now.exposure, wetness: weather("wetness", now), rain: weather("rain", now), sun: three(now.sun), sky: Object.fromEntries(plan.sky.map((name) => [name, three(now.sky[name]!)])), lamps: Object.fromEntries(plan.groups.map((name) => [name, three(now.lamps![name]!)])),
        haze: filmed(three(app.haze(now)).map((v) => v * now.exposure)), ...fits.ends[i]!,
        glow: Object.fromEntries(keys.map((key) => [key, app.glow?.(key, now) ?? 1])),
      };
    }),
    dome: {
      rings: RINGS, spokes: SPOKES,
      /** By ring and spoke, a colour of the display for each moment. */
      colours: RINGS.map((degrees) => Array.from({ length: SPOKES }, (_, i) => {
        const a = (i * 2 * Math.PI) / SPOKES, e = (degrees * Math.PI) / 180;
        return colours.map((of) => of(new Vector3(Math.cos(a) * Math.cos(e), Math.sin(e), Math.sin(a) * Math.cos(e))).map(short));
      })),
    },
    maps: Object.fromEntries(keys.flatMap((key) => { const map = app.map?.(key); return map ? [[key, { ...map, flipY: looks.get(key)?.flipY ?? true }]] : []; })),
    wets: Object.fromEntries(plan.surfaces.flatMap(({ key }) => { const share = Math.min(1, app.wets?.(key) ?? 0); return share > 0 ? [[key, share]] : []; })),
    ...path(route, true),
    movers: (app.movers ?? []).map(({ body, route, speed, count = 1, open = false }) => {
      if (!plan.bodies?.some(({ name }) => name === body)) throw new Error(`the scene has no body ${body}`);
      return { body, speed, count, open, ...path(route, !open) };
    }),
    /** From the world to the coordinates of the file, by columns. */
    inside: new Matrix4().fromArray(plan.world).invert().toArray(),
  };
}

if (import.meta.main) {
  const [path, scene, out] = process.argv.slice(2);
  if (!out) throw new Error("declare.ts <app.ts> <prepared scene, without its ending> <out>");
  const app = (await import(pathToFileURL(resolve(path!)).href)).default as StillApp, plan = JSON.parse(readFileSync(`${scene}.json`, "utf8")) as Plan;
  const made = declared(app, plan), from = dirname(resolve(path!));
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "app.json"), JSON.stringify({ ...made, maps: Object.fromEntries(Object.entries(made.maps).map(([key, map]) => [key, { ...map, file: resolve(from, map.file) }])) }));
  console.log(`${made.moments.length} moments, ${Object.keys(made.maps).length} maps, a walk of ${(made.route.length * made.step).toFixed(0)} m; the sky fits exp(-${made.band} y)`);
}
