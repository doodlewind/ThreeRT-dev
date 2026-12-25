// Asks an installed browser what tools/three/test/dom-elements.test.ts asks the page model, and keeps the answers.
//   node tools/check-dom-browser.ts          compares them with those kept (tools/three/test/browser/answers.json)
//   node tools/check-dom-browser.ts --write  keeps them
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { chromium } from "playwright-core";
import { ask, probes } from "./three/test/browser/probes.ts";

const file = new URL("three/test/browser/answers.json", import.meta.url);
const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome" });
const page = await browser.newPage();
await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><html><head></head><body></body></html>" }));
await page.goto("http://localhost/");
const answers = await page.evaluate(`(${ask})(${JSON.stringify(probes)})`) as unknown[];
const version = browser.version();
await browser.close();
if (process.argv.includes("--write")) {
  writeFileSync(file, `[\n${answers.map((answer) => `  ${JSON.stringify(answer)}`).join(",\n")}\n]\n`);
  console.log(`kept ${answers.length} answers of version ${version}`);
} else {
  const kept: unknown[] = JSON.parse(readFileSync(file, "utf8"));
  const other = probes.filter((_, i) => !isDeepStrictEqual(kept[i], answers[i]));
  for (const probe of other) console.log(probe);
  console.log(`${other.length} of ${probes.length} are answered in another way by version ${version}`);
  process.exitCode = other.length ? 1 : 0;
}
