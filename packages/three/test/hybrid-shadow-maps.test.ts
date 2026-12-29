import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { context, float, vec3, vec4 } from "three/tsl";
import { CameraLighting, type CameraLightingFrame, type CameraLightingSetup } from "../src/hybrid/passes/camera/camera-lighting.ts";
import type { DirectLight } from "../src/hybrid/tables/lights/lights.ts";
import { shadowLightCapacity } from "../src/hybrid/shared/view.ts";
import { flow } from "../src/three-compat.ts";
import { cameraShader } from "./camera-shader.ts";

/** How many shadow maps a material binds that takes its shadows from the rays, in an application that has the maps too. */
function mapsOf(count: number, receives = true) {
  const candidates: DirectLight[] = Array.from({ length: count }, () => Object.assign(new T.DirectionalLight(), { castShadow: true }));
  const lighting = new CameraLighting({
    shadows: true, mask: { first: vec4(1), ofPlace: () => vec3(1), readSlots() {} }, outputs: [new T.Texture(), new T.Texture()], writer: {},
    media: { cameraCount: 0, camera: (color: unknown) => color }, specularVisibility: float(1), receives: () => receives,
  } as unknown as CameraLightingSetup);
  const frame = { original: context({}), lights: candidates.slice(0, shadowLightCapacity), candidates, variant: {}, grid: { reflection: 1 }, directSpecular: true };
  const { overrideNodes } = flow(lighting.update(frame as unknown as CameraLightingFrame, true));
  const code = cameraShader(new T.MeshStandardNodeMaterial(), candidates, () => overrideNodes ?? new Map(), true);
  lighting.dispose();
  return code.match(/: texture_depth_2d/g)?.length ?? 0;
}

test("a material binds no shadow maps where the rays have the shadows of all lamps", () => {
  assert.equal(mapsOf(5), 0);
  assert.equal(mapsOf(5, false), 5, "without light from the rays");
  assert.equal(mapsOf(shadowLightCapacity + 1), shadowLightCapacity + 1, "any lamp can be the one without a layer");
});
