import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { uniform, vec3 } from "three/tsl";
import { LightVolume } from "../src/hybrid/passes/air/light-volume.ts";
import { checkHybridOptions } from "../src/hybrid/settings/options.ts";
import { KeepLookup } from "../src/hybrid/passes/surfaces/overrides.ts";
import { takesAirLight } from "../src/hybrid/shared/receiver.ts";
import type { Builder } from "../src/three-compat.ts";
import { cameraShader } from "./camera-shader.ts";
import { shadersOf } from "./view-program.ts";

test("only a view with see-through surfaces has the light volume, with probes of its own", () => {
  const base = { paths: () => "// test", motion: true, radianceCache: true, screenProbes: true };
  const names = Object.keys(shadersOf(base));
  assert.ok(!names.some(name => name.startsWith("light volume")));
  const { "light volume": cells, "light volume rays": rays, ...others } = shadersOf({ ...base, lightVolume: true });
  assert.deepEqual(Object.keys(others), names);
  for (const pass of ["markAir", "keepAir", "seatAir", "rankAir", "pickAir", "traceAir", "filterAir", "lightCells"]) assert.ok(rays!.includes(`fn ${pass}(`), pass);
  for (const pass of ["measureCells", "blurCellsX", "blurCellsY", "blurCellsZ", "gatherCells"]) assert.ok(cells!.includes(`fn ${pass}(`), pass);
  // Nobody tells its probes which directions matter.
  assert.ok(!/fn (spread|split)Air\(|\blobes\b/.test(rays!));
  assert.ok(others.probes!.includes("fn splitWorld(") && !others.probes!.includes("Air("));
});

test("cells light what the camera sees through and three.js lights", () => {
  const glass = { transparent: true, opacity: 0.4 }, takes = (m: T.Material) => takesAirLight(m, null);
  for (const Lit of [T.MeshStandardMaterial, T.MeshPhysicalMaterial, T.MeshPhongMaterial, T.MeshLambertMaterial, T.MeshToonMaterial, T.MeshStandardNodeMaterial]) {
    assert.ok(takes(new Lit(glass)), Lit.name);
    assert.ok(!takes(new Lit()), "solid " + Lit.name);
  }
  assert.ok(takes(new T.MeshPhysicalMaterial({ transmission: 1 })), "transmission needs no blending");
  assert.ok(takes(new T.MeshStandardMaterial({ ...glass, blending: T.AdditiveBlending })));
  assert.ok(!takes(new T.MeshBasicMaterial(glass)), "unlit");
  assert.ok(!takes(new T.MeshStandardMaterial({ ...glass, envMap: new T.Texture() })), "its own environment");
  const sky = new T.Texture();
  assert.ok(takesAirLight(new T.MeshStandardMaterial({ ...glass, envMap: sky }), sky), "the sky of the scene");
  const own = new T.MeshStandardNodeMaterial(glass);
  own.fragmentNode = vec3(1);
  assert.ok(!takes(own));
});

test("a surface exchanges its indirect light once, before its BRDF reads it", () => {
  const air = new LightVolume({} as GPUDevice, 64);
  for (const clearcoat of [0, 1]) {
    const smoke = new T.MeshPhysicalNodeMaterial({ transparent: true, opacity: 0.4, clearcoat });
    smoke.envNode = vec3(0.2, 0.3, 0.4);
    const code = cameraShader(smoke, [new T.AmbientLight()], lights => new Map([[lights, (b: Builder) => {
      air.light(b, uniform(1), uniform(1));
      return new KeepLookup(lights, entries => entries);
    }]])).split("fn main(")[1]!;
    assert.equal(code.match(/_sampler, nodeVar\d+, 0\.0 \);/g)?.length, 2, "both textures once for all lobes");
    for (const gathered of ["irradiance", "radiance", ...(clearcoat ? ["clearcoatRadiance"] : [])])
      assert.equal(code.match(new RegExp(`\\b${gathered} = mix\\( ${gathered}, `, "g"))?.length, 1, gathered);
    assert.ok(code.lastIndexOf(" radiance = mix(") < code.indexOf("indirectSpecular = ( indirectSpecular +"));
  }
  air.dispose();
});

test("the switch is checked", () => {
  assert.throws(() => checkHybridOptions({ lightVolume: 1 as unknown as boolean }), /lightVolume/);
  checkHybridOptions({ lightVolume: false });
});
