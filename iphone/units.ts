// Every script the iPhone client evaluates to open one package, for tools/tsn/build.ts: a script that is missing here is
// an error when the page asks for it.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { packageUnits, swiftString, type Unit } from "../tools/tsn/build.ts";

const root = resolve(import.meta.dirname, "..");

/** `page`: the folder iphone/build.ts stages the scripts in; `dir`: a built package. */
export function clientUnits(page: string, dir: string): Unit[] {
  const hybrid = JSON.parse(readFileSync(join(dir, "files.json"), "utf8")).renderer === "hybrid";
  const read = (name: string, file: string) => ({ name, source: readFileSync(file, "utf8") });
  return [
    // android/native: `install`
    read("threert-runtime.js", join(page, "runtime.js")),
    // ThreeRT/Page.swift
    { name: "gpu-probe.js", source: swiftString(readFileSync(join(root, "macos/ThreeRT/RayTracing.swift"), "utf8"), "probe") },
    ...[hybrid ? "three-hybrid.js" : "three.js", "pad.js", "player.js"].map(name => read(name, join(page, name))),
    // android/runtime/modules.ts
    ...packageUnits(dir),
  ];
}
