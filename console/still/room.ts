// A device's share of a prepared scene, where it has room for so many bytes and time for so many triangles:
//
//   node console/still/room.ts <prepared> <share> '<room>' <views.json>
//
// The room is that of packages/three/src/prepare/fit.ts, the views are those of look/, with the triangles that a picture
// may have. Fine triangles that a device can keep and has no time to draw are of no use: errors would have to grow until
// a picture is drawn in time, everywhere and whatever they are errors of. fit knows better what nobody would miss. So
// this gives the geometry less room until pictures keep to their budgets with errors of a pixel, and tries that at some
// of the places. What a mirror shows may be coarser and has no say in it. All names without their ending.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fit, type Room } from "../../packages/three/src/prepare/fit.ts";
import { load } from "../../packages/three/src/prepare/fit-file.ts";
import { save } from "../../packages/three/src/prepare/prepare.ts";

/** Places that are tried, and the part of them that has to keep to the budget. For the others look/ allows larger errors. */
const PLACES = 48, MOST = 0.95;
/** It is near enough when that much of a budget is used. */
const ENOUGH = 0.94, TRIES = 7;

/** Which part of the largest room pictures have time for: `cost` says how much of its budget the worst view takes there. */
export function search(cost: (part: number) => number): number {
  let high = 1, over = cost(1), low = 0, under = 0;
  if (over <= 1) return 1;
  for (let n = 0; n < TRIES; n++) {
    // Between what was too much and what was not, where a straight line says; not too near to either.
    const part = low + (high - low) * Math.min(0.85, Math.max(0.15, (0.97 - under) / (over - under))), now = cost(part);
    if (now > 1) (high = part), (over = now);
    else {
      (low = part), (under = now);
      if (now >= ENOUGH) break;
    }
  }
  if (!low) throw new Error("room: no share has as few triangles as the pictures may");
  return low;
}

type View = { budget: number; mirror?: boolean };
/** The part of its budget that `MOST` of the places keep to, for the view that takes most of its own. */
export function taken(most: Uint32Array, views: View[]): number {
  return Math.max(...views.map(({ budget, mirror }, k) => {
    if (mirror) return 0;
    const all = most.filter((n, i) => i % views.length === k && n > 0).sort();
    return all.length ? all[Math.min(all.length - 1, Math.floor(all.length * MOST))] / budget : 0;
  }));
}

if (import.meta.main) {
  const [from, to, given, pictures] = process.argv.slice(2);
  if (!pictures) throw new Error("room.ts <prepared> <share> '<room>' <views.json>");
  const look = process.env.LOOK ?? join(import.meta.dirname, "look/target/release/threert-look");
  if (!existsSync(look)) throw new Error(`${look}: build it with cargo build --release in console/still/look`);
  const room = JSON.parse(given) as Room, { plan, data } = load(from), { geometry } = room, tried = `${to}-tried`;
  const { views } = JSON.parse(readFileSync(pictures, "utf8")) as { views: View[] };
  let last = 0;
  const share = (part: number) => {
    const bytes = typeof geometry === "number" ? geometry * part : { vertices: geometry.vertices * part, indices: geometry.indices * part };
    const done = fit(plan, data, { ...room, geometry: bytes });
    save(done, to);
    last = part;
    return done;
  };
  const cost = (part: number) => {
    const { loss } = share(part).plan, places = new Uint32Array(data, plan.sight.table.at, plan.sight.table.count).filter((row) => row > 0).length;
    execFileSync(look, [to, tried, pictures, `every=${Math.max(1, Math.floor(places / PLACES))}`, "at=1"], { stdio: ["ignore", "ignore", "inherit"] });
    const { most } = JSON.parse(readFileSync(`${tried}.json`, "utf8")) as { most: { at: number; count: number } }, file = readFileSync(`${tried}.bin`);
    const now = taken(new Uint32Array(file.buffer.slice(file.byteOffset + most.at, file.byteOffset + most.at + 4 * most.count)), views);
    console.log(`${(part * 100).toFixed(0)} % of the room: ${(now * 100).toFixed(0)} % of the triangles, loss ${loss.toFixed(2)}`);
    return now;
  };
  const part = search(cost);
  if (part !== last) share(part);
  for (const ending of [".json", ".bin"]) rmSync(tried + ending);
  console.log(`${to}: ${(part * 100).toFixed(0)} % of the room`);
}
