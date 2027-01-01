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
  "scene/triangles.ts -> tables/records.ts",
  "shared/pixels.ts -> tables/motion.ts",
  "shared/program.ts -> passes/hits/alpha.ts",
  "tables/bounce.ts -> passes/hits/alpha.ts",
  "tables/bounce.ts -> passes/hits/paths.ts",
  "tables/bounce.ts -> passes/prepare/particles.ts",
  "tables/bounce.ts -> passes/reflections/reflections.ts",
  "tables/materials/inputs.ts -> passes/prepare/particles.ts",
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

const having = (text: string) => files.filter(file => readFileSync(join(root, file), "utf8").includes(text)).sort();

test("the passes of a frame are in the graph", () => {
  assert.deepEqual(having("queue.submit("), ["graph/graph.ts", ...alone].sort());
});

test("how a mesh is drawn is decided in one place", () => {
  assert.deepEqual(having("._draw ="), ["view/draws/calls.ts"]);
  // The poses of the batches belong to the view, and two readers of the instances write into it. Everything else goes
  // through the one entry.
  const users = files.filter(file => !file.startsWith("view/draws/")).flatMap(file =>
    [...readFileSync(join(root, file), "utf8").matchAll(/^import\s(?!type)[^;"]*?from\s"[^"]*view\/draws\/([^"]+)"/gm)].map(([, used]) => file + " -> " + used));
  assert.deepEqual(users.sort(), ["gather.ts -> meshlet.ts", "pass.ts -> draws.ts", "pass.ts -> meshlet.ts"]);
});

test("what puts meshes into the ray scene knows none of the tables that hear of them", () => {
  const readers = files.filter(file => /class \w+ (?:extends \w+ )?implements InstanceReader/.test(readFileSync(join(root, file), "utf8")));
  assert.deepEqual(readers.sort(), ["passes/reflections/emitter-sampling.ts", "tables/hit-reader.ts", "tables/motion-reader.ts",
    "tables/rays/clusters.ts", "view/draws/meshlet.ts", "view/draws/visible.ts"]);
  // They are named in one list.
  const placing = readFileSync(join(root, "tables/rays/placing.ts"), "utf8"), gather = readFileSync(join(root, "gather.ts"), "utf8");
  for (const file of readers) {
    const name = file.split("/").at(-1)!;
    assert.ok(!placing.includes("/" + name), "placing.ts uses " + name);
    for (const [, reader] of readFileSync(join(root, file), "utf8").matchAll(/class (\w+) (?:extends \w+ )?implements InstanceReader/g))
      assert.ok(gather.split("new " + reader + "(").length <= 2, reader + " is made more than once");
  }
});

test("where a mesh was in the last frame is known in one place", () => {
  const compared = files.filter(file => /\.equals\((?:\w+\.)?matrixWorld\)/.test(readFileSync(join(root, file), "utf8")));
  assert.deepEqual(compared.sort(), [
    // These stand in for what three.js does with a mesh when it draws it, whatever this renderer knows of it.
    "passes/surfaces/steady.ts", "passes/surfaces/varyings.ts", "view/draws/retained-prepass.ts",
    // Whether a skeleton hangs together.
    "scene/pose.ts",
    "scene/instances.ts",
  ].sort());
});
