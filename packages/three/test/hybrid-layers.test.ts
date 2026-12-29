import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "../src/hybrid");
/** The directories of the hybrid renderer are layers. A file uses its own layer and those before it. What lies beside the
 * directories puts a frame together from all of them. */
const layers = ["graph", "settings", "shared", "scene", "tables", "view", "passes", "."];
/** These do not keep to it yet. Take a line away when it has become true, and add none. */
const exceptions = [
  "scene/batched.ts -> tables/motion.ts",
  "scene/triangles.ts -> tables/records.ts",
  "shared/pixels.ts -> tables/motion.ts",
  "shared/program.ts -> passes/hits/alpha.ts",
  "tables/bounce.ts -> passes/hits/alpha.ts",
  "tables/bounce.ts -> passes/hits/paths.ts",
  "tables/bounce.ts -> passes/prepare/particles.ts",
  "tables/bounce.ts -> passes/reflections/reflections.ts",
  "tables/materials/inputs.ts -> passes/prepare/particles.ts",
  "view/camera-draws.ts -> passes/reflections/panes.ts",
  "view/draws/copies.ts -> passes/surfaces/prepass.ts",
  "view/draws/early.ts -> passes/surfaces/prepass.ts",
  "view/draws/meshlet.ts -> passes/surfaces/prepass.ts",
];

const files = readdirSync(root, { recursive: true, encoding: "utf8" }).map(file => file.replaceAll("\\", "/")).filter(file => file.endsWith(".ts"));

test("a layer of the hybrid renderer uses only those below it", () => {
  const layer = (file: string) => {
    const level = layers.indexOf(file.includes("/") ? file.split("/")[0]! : ".");
    assert.ok(level >= 0, file + " is in no layer");
    return level;
  };
  const upward: string[] = [];
  for (const file of files) {
    for (const [, target] of readFileSync(join(root, file), "utf8").matchAll(/^(?:import|export)\s[^;"]*?from\s"(\.[^"]+)"/gm)) {
      const used = normalize(join(dirname(file), target!)).replaceAll("\\", "/");
      if (files.includes(used) && layer(used) > layer(file)) upward.push(file + " -> " + used);
    }
  }
  assert.deepEqual(upward.sort(), exceptions.sort());
});

/** Beside the graph only these give the GPU something to do. */
const alone = [
  // At once, for what three.js asks for in the middle of a draw, and for a history that gets another size.
  "graph/shader.ts",
  // Tables that move or arrive, and the textures that have no slot of their own.
  "scene/triangles.ts", "tables/textures/textures.ts",
  // Diagnostics that the script reads.
  "passes/reflections/reflection-debug.ts", "shared/counters.ts",
];

test("the passes of a frame are in the graph", () => {
  const submits = files.filter(file => readFileSync(join(root, file), "utf8").includes("queue.submit("));
  assert.deepEqual(submits.sort(), ["graph/graph.ts", ...alone].sort());
});
