import assert from "node:assert/strict";
import test from "node:test";
import { rayTracingOptions } from "../src/hybrid.ts";
import { probeSpacing } from "../src/hybrid/passes/indirect/probes.ts";
import { planSampling, type HybridOptions } from "../src/hybrid/settings/options.ts";
import { shadersOf } from "./view-program.ts";

const spacing = (options: HybridOptions) => probeSpacing(planSampling(options));

test("probes stand closer where diffuse rays run at full rate, as in the ultra preset", () => {
  assert.deepEqual((["medium", "high", "ultra"] as const).map(quality => spacing(rayTracingOptions({ quality }))), [32, 32, 16]);
  assert.equal(spacing(rayTracingOptions({ diffuseRayScale: 1 })), 16);
  assert.equal(spacing(rayTracingOptions({ quality: "ultra", diffuseRayScale: 0.5 })), 32);
  // The rays of the other effects have grids of their own, and a joint denoiser changes only those of the receivers.
  assert.equal(spacing(rayTracingOptions({ reflectionRayScale: 1, shadowRayScale: 1 })), 32);
  assert.equal(spacing(rayTracingOptions({ denoiser: "dlss-rr" })), 32);
});

test("all shaders of a view agree on where the probes are, and as many of those in the world trace in a frame", () => {
  const numbers = (code: string, name: string) => [...code.matchAll(new RegExp(`const ${name} = (\\d+)u;`, "g"))].map(m => Number(m[1]));
  for (const [probeSpacing, budget] of [[16, 600], [32, 150]] as const) {
    const shaders = shadersOf({ paths: () => "// test", motion: true, radianceCache: true, screenProbes: true, occlusion: true, probeSpacing });
    const users = Object.values(shaders).filter(code => code.includes("probeTable"));
    assert.ok(users.length > 2);
    for (const code of users) assert.deepEqual(numbers(code, "PROBE_SPACING"), [probeSpacing]);
    assert.match(shaders.occlusion!, new RegExp(`halfPixel \\* ${probeSpacing}\\.0`));
    // In quarters of the rays of a probe. The coarse ones never send more than one.
    assert.deepEqual(numbers(shaders.probes!, "WORLD_BUDGET"), [budget]);
    assert.match(shaders.probes!, new RegExp(`select\\(1u, 4u, distance\\(.*\\) < ${probeSpacing === 16 ? 40 : 0}\\.0\\)`));
    // Four texels have the light of their middle.
    assert.ok(shaders.probes!.includes(`(vec2f(texel) + ${probeSpacing === 16 ? 0.25 : 0.5}) / 16.0`));
  }
});
