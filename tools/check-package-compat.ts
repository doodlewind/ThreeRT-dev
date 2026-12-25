// Instantiate the actual bundled page renderer, which can catch a setup
// error and quietly fall back to raster. Only pass trusted ThreeRT bundles.
// A real GPU run still needs to verify availability and presented frames.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script, createContext } from "node:vm";
import { packageHybrid, type PackageLighting } from "../android/catalog/hybrid-package.ts";
import { qualityNames } from "../packages/three/src/hybrid/settings/quality.ts";

export function checkPackageCompatibility(source: string, file: string, released = false) {
  const script = new Script(source, { filename: "three-hybrid.js" });
  let count = 0;
  function launch(game: PackageLighting, enabled = true) {
    const canvas = {
      width: 800, height: 450, style: {}, getContext: () => ({}),
      addEventListener() {}, removeEventListener() {}, setAttribute() {},
    };
    const page = createContext({
      console: { log() {}, warn() {}, error() {} },
      TextDecoder, TextEncoder, performance, atob, btoa, URL, URLSearchParams, setTimeout, clearTimeout,
      document: { createElement: () => canvas, createElementNS: () => canvas },
      navigator: { userAgent: "ThreeRT" }, __threertGpuCanvas: canvas,
      __boot: { desktop: "macos", game, rayTracing: enabled },
    });
    page.window = page.self = page;
    script.runInContext(page);
    const renderer = new page.THREE.WebGPURenderer({ canvas });
    assert.ok(renderer.rayTracing, file + " rejected " + JSON.stringify(game) + ": " + page.__hybridError);
    assert.equal(renderer.rayTracing.enabled, enabled, "wrong initial ray tracing state for " + file);
    if (!released) {
      page.__rayTracingApply(!enabled);
      assert.equal(renderer.rayTracing.enabled, !enabled);
      page.__rayTracingApply(enabled);
      assert.equal(renderer.rayTracing.enabled, enabled);
    }
    count++;
  }
  // A released host only forwards the original object to its JS runtime.
  for (const quality of qualityNames) {
    const plan = packageHybrid({
      quality, upscaler: "temporal", targetFps: 60, raySampling: "sobol", denoiser: "temporal",
      reflectionSamples: 4, diffuseBounces: 1, maxShadowLights: 11, renderScale: 0.75,
    });
    assert.equal("quality" in plan.hybrid, false);
    launch({ hybrid: plan.hybrid });
    if (!released) launch(plan);
  }
  if (!released) {
    for (const quality of qualityNames) launch({ hybrid: { quality } });
    launch({ hybrid: { quality: "future", effects: "world" }, hybridV2: { upscaler: "future" } });
    launch({ hybrid: { quality: "high" } }, false);
    launch(packageHybrid({ quality: "high" }), false);
  }
  return count;
}

if (import.meta.main) {
  const [current, ...released] = process.argv.slice(2);
  if (!current) throw new Error("Usage: node tools/check-package-compat.ts <current three-hybrid.js> [released three-hybrid.js ...]");
  for (const file of [current, ...released]) {
    const count = checkPackageCompatibility(readFileSync(file, "utf8"), file, file !== current);
    console.log("Package compatibility:", count, "renderer launches passed for", file);
  }
}
