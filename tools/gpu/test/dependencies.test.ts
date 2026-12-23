import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "../../..");
const workspaces = ["gpu", "renderer", "renderer/web", "runtime", "webgpu", "webgpu/wallpaper",
  "path", "raster", "android/native", "gpu/examples/tsn"];
const crates = ["wgpu", "wgpu-core", "wgpu-hal", "wgpu-types", "naga"];

test("the native hosts and the path tracer use one wgpu 31 release and the same patched crates", () => {
  // Cargo emits a separate [[package]] record per version and source.
  const records = (name: string) => readFileSync(join(root, name, "Cargo.lock"), "utf8")
    .replaceAll("\r\n", "\n").split("[[package]]\n");
  const reference = records("renderer").find(r => r.startsWith('name = "wgpu"\n'))!.split("\n")[1];
  assert.match(reference, /^version = "31\./);
  for (const name of workspaces) {
    const lock = records(name);
    for (const crate of crates) {
      const found = lock.filter(r => r.startsWith('name = "' + crate + '"\n'));
      assert.equal(found.length, 1, name + " should contain exactly one " + crate);
      assert.equal(found[0].split("\n")[1], reference, name + " has a different " + crate);
      if (["wgpu", "wgpu-core", "wgpu-hal"].includes(crate)) {
        assert.doesNotMatch(found[0], /^source = /m, name + " lost its local " + crate + " patch");
      }
    }
  }
  assert.doesNotMatch(records("gpu").join("\n"), /^name = "(pocket[-\w]*|threert-(render|webgpu|jsc))"/m);
});
