import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { context, float, ivec2, screenCoordinate, textureLoad, vec3, vec4 } from "three/tsl";
import { CameraLighting, type CameraLightingFrame, type CameraLightingSetup } from "../src/hybrid/passes/camera/camera-lighting.ts";
import type { DirectLight } from "../src/hybrid/tables/lights/lights.ts";
import { shadowLightCapacity } from "../src/hybrid/shared/view.ts";
import { flow } from "../src/three-compat.ts";
import { ShadowMask } from "../src/hybrid/passes/shadows/shadow-mask.ts";
import { unfiltered } from "../src/hybrid/shared/unfiltered.ts";
import { cameraShader } from "./camera-shader.ts";

/** How many shadow maps a material binds that takes its shadows from the rays, in an application that has the maps too. */
function mapsOf(count: number, receives = true) {
  return shaderOf(count, receives).match(/: texture_depth_2d/g)?.length ?? 0;
}

function shaderOf(count: number, receives = true, mask: object = { first: vec4(1), ofPlace: () => vec3(1), readSlots() {} },
  material = new T.MeshStandardNodeMaterial()) {
  const candidates: DirectLight[] = Array.from({ length: count }, () => Object.assign(new T.DirectionalLight(), { castShadow: true }));
  const lighting = new CameraLighting({
    shadows: true, mask, outputs: [new T.Texture(), new T.Texture()], writer: {},
    media: { cameraCount: 0, camera: (color: unknown) => color }, specularVisibility: float(1), receives: () => receives,
  } as unknown as CameraLightingSetup);
  const frame = { original: context({}), lights: candidates.slice(0, shadowLightCapacity), candidates, variant: {}, grid: { reflection: 1 }, directSpecular: true };
  const { overrideNodes } = flow(lighting.update(frame as unknown as CameraLightingFrame, true));
  const code = cameraShader(material, candidates, () => overrideNodes ?? new Map(), true);
  lighting.dispose();
  return code;
}

test("a material binds no shadow maps where the rays have the shadows of all lamps", () => {
  assert.equal(mapsOf(5), 0);
  assert.equal(mapsOf(5, false), 5, "without light from the rays");
  assert.equal(mapsOf(shadowLightCapacity + 1), shadowLightCapacity + 1, "any lamp can be the one without a layer");
});

test("what the rays write takes no sampler from a material", () => {
  const material = new T.MeshStandardNodeMaterial();
  material.emissiveNode = textureLoad(unfiltered(new T.StorageTexture()), ivec2(screenCoordinate)).rgb;
  const code = shaderOf(2, true, new ShadowMask(3), material);
  assert.match(code, /: texture_2d<f32>/, "their light");
  assert.match(code, /: texture_2d_array<f32>/, "their shadows");
  // Nothing reads with a sampler that is only declared.
  const samplers = [...code.matchAll(/var (\w+_sampler) : sampler/g)].map(([, name]) => name!);
  assert.deepEqual(samplers.filter(name => code.split(name).length === 2), []);
});
