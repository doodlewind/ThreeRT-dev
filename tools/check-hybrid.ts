// After node tools/build.ts --renderer hybrid. No golden images: compare
// draws on the same device, including one with camera-invisible casters.
//
// node tools/check-hybrid.ts [--only shadow-api,geometry] [--jobs 4] [--window]
// --list names the checks. They are in hybrid-checks, a file for each group.
import { inspectApplication } from "./hybrid-checks/application.ts";
import { application, checks, entry, flag, jobs, option, perform, requireDLSS, requireFSR, requireOIDN, run, type Check } from "./hybrid-checks/harness.ts";

if (application) {
  await inspectApplication();
  process.exit(0);
}
if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error("Expected --jobs N with N > 0");

const groups = new Map<string, Check[]>();
for (const group of ["entries", "materials", "geometry", "lights", "effects", "reflections", "views",
    ...flag("--window") || flag("--dx12") ? ["window"] : []]) {
  const first = checks.length;
  await import(`./hybrid-checks/${group}.ts`);
  groups.set(group, checks.slice(first));
}
if (flag("--list")) {
  for (const [group, members] of groups) console.log(group + ": " + members.map(check => check.name).join(" "));
  process.exit(0);
}
let chosen = option("--only")?.split(",").flatMap(name => {
  const found = groups.get(name) ?? checks.filter(check => check.name === name);
  if (!found.length) throw new Error("There is no check or group " + name + ". --list names them");
  return found;
}) ?? checks;

const probe = await run(["--script", await entry("still")], true);
console.log(probe.split("\n")[0]);
if (!probe.includes("hardware ray queries: true")) {
  if (flag("--require-rt") || requireFSR || requireDLSS || requireOIDN) throw new Error("No hardware ray queries");
  chosen = chosen.filter(check => !check.rays);
  console.log("[hybrid] Fallback only. GPU assertions skipped.");
}

const start = performance.now(), failed: string[] = [];
async function report(check: Check) {
  const { notes, wrong, seconds } = await perform(check);
  if (wrong.length) failed.push(check.name);
  console.log([`[hybrid] ${wrong.length ? "FAILED" : "passed"} ${check.name}, ${seconds.toFixed(1)} s`, ...notes, ...wrong].join("\n    "));
}
const together = chosen.filter(check => !check.alone);
await Promise.all(Array.from({ length: jobs }, async () => {
  for (let next; next = together.shift();) await report(next);
}));
for (const check of chosen) if (check.alone) await report(check);
console.log(`[hybrid] ${chosen.length - failed.length} of ${chosen.length} checks passed in ${Math.round((performance.now() - start) / 1000)} s`);
if (failed.length) {
  console.error("[hybrid] Failed: " + failed.join(" "));
  process.exitCode = 1;
}
