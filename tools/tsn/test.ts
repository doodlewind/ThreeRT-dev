// Compiles runtime/crates/jsc/tests/tsn/*.js and runs the backend's test on them: as is, and with the collector under stress.
//   node tools/tsn/test.ts [--out <dir>]
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PARAMETERS } from "../../android/runtime/modules.ts";
import { buildPage, targetFlags } from "./build.ts";

const root = resolve(import.meta.dirname, "../.."), fixtures = join(root, "runtime/crates/jsc/tests/tsn");
const at = process.argv.indexOf("--out"), out = at > 0 ? process.argv[at + 1] : join(root, "out/tsn-test");
const unit = (name: string, parameters?: string[]) => ({ name, source: readFileSync(join(fixtures, name), "utf8"), parameters });
const page = await buildPage({ out, units: [unit("page.js"), unit("throws.js"), unit("module.js", PARAMETERS)], wasm: [join(fixtures, "divide.wasm")], log: console.log });
for (const [name, env] of [["as is", {}], ["under stress", { TSN2_GC_STRESS: "1" }]] as const) {
  const run = spawnSync("cargo", ["test", "--locked", "-p", "threert-jsc", "--features", "tsn", "--test", "tsn", "--", "--nocapture"],
    { cwd: join(root, "runtime"), stdio: "inherit", env: { ...process.env, THREERT_TSN_PAGE: out, ...targetFlags(page), ...env } });
  if (run.status) { console.error(`tsn backend, ${name}: failed`); process.exit(1); }
  console.log(`tsn backend, ${name}: passed`);
}
