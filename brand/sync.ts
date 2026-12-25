// Gives another repository the mark. It lists its copies in a brand.json at its root, and this fills them in:
//
//   { "files": { "public/favicon.svg": "favicon.svg", "app/MarkShape.swift": "macos/ThreeRT/MarkShape.swift" } }
//
// On the left their file, on the right one of site/brand/, or the path of any other file brand/build.ts writes.
//
//   node <ThreeRT>/brand/sync.ts <their checkout>           write the copies
//   node <ThreeRT>/brand/sync.ts <their checkout> --check   fail if one differs, or if the mark is drawn anywhere else
//
// It needs only Node, so a workflow can run it from a sparse checkout of brand/ and site/brand/.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { copies } from "./find.ts";

const target = process.argv[2] && resolve(process.argv[2]), check = process.argv.includes("--check"), root = join(import.meta.dirname, "..");
if (!target || !existsSync(join(target, "brand.json"))) { console.error("usage: node brand/sync.ts <a checkout with a brand.json> [--check]"); process.exit(2); }
const { files, others = [] } = JSON.parse(readFileSync(join(target, "brand.json"), "utf8")) as { files: Record<string, string>; /** Files that may hold the mark for a reason of their own. */ others?: string[] };
let bad = 0;
for (const [theirs, name] of Object.entries(files)) {
  const fresh = readFileSync(join(root, name.includes("/") ? "" : "site/brand", name)), at = join(target, theirs);
  if (existsSync(at) && readFileSync(at).equals(fresh)) continue;
  if (check) { bad++; console.error(`${theirs} is not ThreeRT's ${name}`); continue; }
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, fresh);
  console.log(`wrote ${theirs}`);
}
for (const f of copies(target, (f) => f in files || others.includes(f))) { bad++; console.error(`${f} draws ThreeRT's mark itself: use a file of brand.json`); }
if (bad) { console.error("\nThe mark is made in https://github.com/meshy-dev/ThreeRT/tree/main/brand and only copied from there."); process.exit(1); }
console.log("ThreeRT's mark is up to date.");
