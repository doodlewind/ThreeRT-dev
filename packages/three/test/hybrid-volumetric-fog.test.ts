import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { context, densityFogFactor, fog, rangeFogFactor, reference, uniform, vec4 } from "three/tsl";
import { VolumetricFog } from "../src/hybrid/passes/air/volumetric-fog.ts";
import { HitMedia } from "../src/hybrid/tables/materials/media.ts";
import { CameraLighting, type CameraLightingFrame, type CameraLightingSetup } from "../src/hybrid/passes/camera/camera-lighting.ts";
import { checkHybridOptions } from "../src/hybrid/settings/options.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import { flow } from "../src/three-compat.ts";
import { cameraShader } from "./camera-shader.ts";
import { shadersOf } from "./view-program.ts";

test("rays and cells know the fog of the scene", () => {
  const media = new HitMedia(), scene = new T.Scene(), params = ViewParams.create(), color = new T.Color(0.125, 0.25, 0.375);
  const now = () => {
    media.begin(scene, params);
    return [media.fog, params.linearFog, params.fogStart, params.fogEnd, params.fogDensity, ...params.fogColor];
  };
  scene.fog = new T.Fog(color, 2, 20);
  assert.deepEqual(now(), [true, 1, 2, 20, 0, 0.125, 0.25, 0.375]);
  scene.fog = new T.FogExp2(color, 0.0625);
  assert.deepEqual(now(), [true, 0, 0, 0, 0.0625, 0.125, 0.25, 0.375]);
  scene.fog = null;
  const [fogged, linear, , , density] = now();
  assert.deepEqual([fogged, linear, density], [false, 0, 0]);
});

test("only a view that lights its fog has the passes for it", () => {
  const base = { paths: () => "// test", motion: true, radianceCache: true, screenProbes: true, lightVolume: true };
  const { fog: rays, "fog sum": sum, ...others } = shadersOf({ ...base, volumetricFog: true });
  assert.ok(rays!.includes("fn lightFog(") && sum!.includes("fn sumFog("));
  assert.deepEqual(others, shadersOf(base));
});

const setup = (lit: VolumetricFog) => ({ mask: { first: vec4(1) }, outputs: [new T.Texture(), new T.Texture()], fog: lit,
  media: { cameraCount: 0, camera: (color: unknown) => color }, writer: {}, loops: { of: () => undefined },
  specularVisibility: uniform(1), receives: () => false }) as unknown as CameraLightingSetup;
/** The fragment shader of a material in the fog as three.js makes it, with the light of the cells or without. */
function shader(material: T.NodeMaterial, own: T.Fog | T.FogExp2, volumetricFog: boolean) {
  const lit = new VolumetricFog({} as GPUDevice), lighting = new CameraLighting(setup(lit));
  const frame = { original: context({}), lights: [], candidates: [], variant: { volumetricFog }, grid: { reflection: 1 } } as unknown as CameraLightingFrame;
  const { overrideNodes } = flow(lighting.update(frame, false));
  const of = (name: string) => reference(name, "float", own) as unknown as T.Node<"float">;
  const factor = (own as T.Fog).isFog ? rangeFogFactor(of("near"), of("far")) : densityFogFactor(of("density"));
  const fogNode = fog(reference("color", "color", own) as unknown as T.Node<"color">, factor);
  const code = cameraShader(material, [], () => overrideNodes ?? new Map(), false, { fogNode }).split("fn main(")[1]!;
  lighting.dispose();
  lit.dispose();
  return code;
}

test("the light of the cells takes the place of the color of the fog, whose density stays", () => {
  for (const own of [new T.FogExp2(0x808080, 0.1), new T.Fog(0x808080, 1, 9)]) for (const Material of [T.MeshStandardNodeMaterial, T.MeshBasicNodeMaterial]) {
    const lookups = (code: string) => code.match(/texture_3d|textureSampleLevel\(|textureLoad\(/g)?.length ?? 0;
    const plain = shader(new Material(), own, false), lit = shader(new Material(), own, true);
    assert.equal(lookups(plain), 0);
    assert.equal(lookups(lit), 1, "one lookup");
    assert.ok(!lookups(shader(Object.assign(new Material(), { fog: false }), own, true)), "no fog on this material");
  }
});

test("a sky has the fog in front of it, whoever draws it", () => {
  const lit = new VolumetricFog({} as GPUDevice), color = vec4(1);
  const covers = (material: T.Material) => lit.overSky(color, material) !== color;
  const dome = { side: T.BackSide, fog: false };
  assert.ok(covers(Object.assign(new T.NodeMaterial(), { name: "Background.material" })));
  assert.ok(covers(new T.MeshBasicMaterial(dome)));
  assert.ok(!covers(new T.MeshBasicMaterial({ ...dome, fog: true })), "three.js puts fog on it");
  assert.ok(!covers(new T.MeshBasicMaterial({ ...dome, side: T.FrontSide })), "a sign");
  assert.ok(!covers(new T.MeshBasicMaterial({ ...dome, blending: T.AdditiveBlending })), "stars");
  lit.dispose();
});

test("a plain background is drawn, others stay", () => {
  const lit = new VolumetricFog({} as GPUDevice), scene = new T.Scene();
  const clear = (alpha: number, changes = {}) => ({ autoClear: true, autoClearColor: true, getClearAlpha: () => alpha,
    getClearColor: (color: T.Color) => color.set(0x102030), ...changes }) as unknown as T.WebGPURenderer;
  assert.equal(lit.plain(scene, clear(0)), undefined, "see-through");
  assert.ok(lit.plain(scene, clear(1)));
  assert.equal(lit.plain(scene, clear(1, { autoClear: false })), undefined, "drawn over another scene");
  scene.background = new T.Color(0x405060);
  assert.ok(lit.plain(scene, clear(0)));
  assert.ok(lit.plain(scene, clear(0, { autoClear: false })), "three.js always clears to the color of a scene");
  assert.equal(lit.plain(scene, clear(0, { autoClearColor: false })), undefined, "nothing clears the color");
  scene.background = new T.Texture();
  assert.equal(lit.plain(scene, clear(1)), undefined);
  scene.background = null;
  scene.backgroundNode = vec4(1);
  assert.equal(lit.plain(scene, clear(1)), undefined);
  lit.dispose();
});

test("the switch is checked", () => {
  assert.throws(() => checkHybridOptions({ volumetricFog: 1 as unknown as boolean }), /volumetricFog/);
  checkHybridOptions({ volumetricFog: true });
});
