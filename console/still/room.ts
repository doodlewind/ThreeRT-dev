// A device's share of a prepared scene, where it has room for so many bytes and time for so many triangles:
//
//   node console/still/room.ts <prepared> <share> '<room>' <views.json>
//
// The room is that of packages/three/src/prepare/fit.ts, the views are those of look/, with the triangles that a picture
// may have. Fine triangles that a device can keep and has no time to draw are of no use: look/ lets errors grow until a
// picture is drawn in time, and then everything is coarser, whatever it is. With less room fit leaves out what is seen
// least, and errors have to grow less. Both cost the same thing, how often the error that is seen would have to be halved:
// `loss` for what is not there, and the logarithm of how much larger than a pixel the errors are. So this looks for the
// room with the least of both together, at some of the places. What a mirror shows may be coarser and has no say in it.
// All names without their ending.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fit, type Room } from "../../packages/three/src/prepare/fit.ts";
import { load } from "../../packages/three/src/prepare/fit-file.ts";
import { save } from "../../packages/three/src/prepare/prepare.ts";

/** Places that are tried. */
const PLACES = 48;
/** Each room is that much of the last one, down to so little. */
const LESS = Math.SQRT1_2, LEAST = 0.05;

/** The part of the largest room with the least `cost`. It falls to one side and rises to the other, by and large. */
export function search(cost: (part: number) => { loss: number; larger: number }): number {
  let best = 1, least = Infinity, worse = 0;
  for (let part = 1; part > LEAST && worse < 2; part *= LESS) {
    const { loss, larger } = cost(part), sum = loss + larger;
    if (sum < least) (best = part), (least = sum), (worse = 0);
    else worse++;
    // With less room errors would not be smaller than a pixel.
    if (larger < 0.05) break;
  }
  return best;
}

type View = { budget: number; mirror?: boolean; radians?: number };
/** How often errors had to double for the budgets, on average. `radians` and `most` have a number for each place and view. */
export function larger(radians: Float32Array, most: Uint32Array, views: View[], pixel: number): number {
  let sum = 0, count = 0;
  radians.forEach((r, i) => {
    const view = views[i % views.length]!;
    if (!view.mirror && most[i]! > 0) (sum += Math.log2(r / (view.radians ?? pixel))), count++;
  });
  return sum / Math.max(1, count);
}

if (import.meta.main) {
  const [from, to, given, pictures] = process.argv.slice(2);
  if (!pictures) throw new Error("room.ts <prepared> <share> '<room>' <views.json>");
  const look = process.env.LOOK ?? join(import.meta.dirname, "look/target/release/threert-look");
  if (!existsSync(look)) throw new Error(`${look}: build it with cargo build --release in console/still/look`);
  const room = JSON.parse(given) as Room, { plan, data } = load(from), { geometry } = room, tried = `${to}-tried`;
  const { views, radians } = JSON.parse(readFileSync(pictures, "utf8")) as { views: View[]; radians: number };
  let last = 0;
  const share = (part: number) => {
    const bytes = typeof geometry === "number" ? geometry * part : { vertices: geometry.vertices * part, indices: geometry.indices * part };
    const done = fit(plan, data, { ...room, geometry: bytes });
    save(done, to);
    last = part;
    return done.plan;
  };
  const places = new Uint32Array(data, plan.sight.table.at, plan.sight.table.count).filter((row) => row > 0).length;
  const part = search((part) => {
    const { loss } = share(part);
    execFileSync(look, [to, tried, pictures, `every=${Math.max(1, Math.floor(places / PLACES))}`], { stdio: ["ignore", "ignore", "inherit"] });
    const shown = JSON.parse(readFileSync(`${tried}.json`, "utf8")) as Record<"radians" | "most", { at: number; count: number }>, file = readFileSync(`${tried}.bin`);
    const four = ({ at, count }: { at: number; count: number }) => file.buffer.slice(file.byteOffset + at, file.byteOffset + at + 4 * count);
    const grown = larger(new Float32Array(four(shown.radians)), new Uint32Array(four(shown.most)), views, radians);
    console.log(`${(part * 100).toFixed(0)} % of the room: ${loss.toFixed(2)} for what is not there and ${grown.toFixed(2)} for errors of ${(2 ** grown).toFixed(1)} pixels`);
    return { loss, larger: grown };
  });
  if (part !== last) share(part);
  for (const ending of [".json", ".bin"]) rmSync(tried + ending);
  console.log(`${to}: ${(part * 100).toFixed(0)} % of the room`);
}
