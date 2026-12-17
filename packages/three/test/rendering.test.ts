import assert from "node:assert/strict";
import test from "node:test";
import type * as Scene from "../../scene/src/rendering.ts";
import { PathTracedRenderer } from "../src/index.ts";
import type { PathEngine, RenderingRequest, RenderingStatus } from "../src/index.ts";

// The layer's rendering types are the engine's (`@threert/scene`'s `rendering`: the same wire), member for member:
// where one differs, one of these two lines is an error of the type check.
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const sameRequest: Same<RenderingRequest, Scene.RenderingRequest> = true;
const sameStatus: Same<RenderingStatus, Scene.RenderingStatus> = true;

test("a rendering request goes to the engine as it is typed, and the status comes back as the engine writes it", () => {
  assert.ok(sameRequest && sameStatus);
  const sent: string[] = [];
  // What renderer/src/live/rendering.rs writes (`RenderingControl::status`).
  const status: RenderingStatus = {
    quality: { requested: "0.5", scale: 0.5, dynamic: false },
    reconstruction: { requested: "metalfx-denoised,builtin", active: "builtin", denoise: "builtin", upscale: "builtin", fallback: "unavailable", skipped: [{ method: "metalfx-denoised", reason: "unavailable", detail: "no MetalFX on this device" }] },
    frameGeneration: { requested: "auto", active: "off", method: null, fallback: null, detail: null },
    latency: { requested: "auto", active: "off", framesInFlight: 2 },
  };
  const engine = { setRendering: (json: string) => void sent.push(json), renderingStatus: () => JSON.stringify(status) } as unknown as PathEngine;
  // A scale is a number, as the engine reads one (an object with a `scale` it refuses).
  const request: RenderingRequest = { quality: 0.5, reconstruction: ["metalfx-denoised", "builtin"], frameGeneration: "auto", latency: "auto" };
  const renderer = new PathTracedRenderer({ engine, rendering: request });
  assert.deepEqual(sent.map((s) => JSON.parse(s)), [request]);
  renderer.setRendering({ quality: "balanced" });
  assert.deepEqual(JSON.parse(sent[1]!), { quality: "balanced" });
  assert.deepEqual(renderer.getRenderingStatus(), status);
  assert.equal(renderer.getRenderingStatus()!.quality.scale, 0.5);
  renderer.dispose();
});
