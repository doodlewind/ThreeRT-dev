// node fit-file.ts <prepared> <out> '<room>': one device's share of a prepared scene (fit.ts). All names without their ending.
import { openSync, fstatSync, readSync, readFileSync } from "node:fs";
import { fit, type Room } from "./fit.ts";
import type { Plan } from "./file.ts";
import { save } from "./prepare.ts";

export function load(name: string): { plan: Plan; data: ArrayBuffer } {
  const file = openSync(name + ".bin", "r"), data = new ArrayBuffer(fstatSync(file).size), bytes = new Uint8Array(data);
  for (let at = 0; at < bytes.length; ) at += readSync(file, bytes, at, Math.min(bytes.length - at, 1 << 28), null);
  return { plan: JSON.parse(readFileSync(name + ".json", "utf8")), data };
}
if (import.meta.main) {
  const [from, to, room] = process.argv.slice(2), began = performance.now(), { plan, data } = load(from), done = fit(plan, data, JSON.parse(room) as Room);
  save(done, to);
  const triangles = done.plan.surfaces.reduce((s, { index }) => s + index.count / 3, 0), vertices = done.plan.surfaces.reduce((s, v) => s + v.vertices, 0);
  console.log(`${vertices} of ${plan.surfaces.reduce((s, v) => s + v.vertices, 0)} vertices, ${triangles} triangles on all levels, ${done.plan.runs} of ${plan.runs} runs, errors from ${(done.plan.finest * 100).toFixed(1)} cm, ${(done.plan.bytes / 1048576).toFixed(0)} MiB, ${((performance.now() - began) / 1000).toFixed(1)} s`);
}
