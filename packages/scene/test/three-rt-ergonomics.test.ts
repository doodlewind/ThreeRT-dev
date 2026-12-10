// Three.js API ergonomics & ray-tracing material descriptor parity tests:
// CanvasTexture, DataTexture (Three.js + ThreeRT overloads), Texture.repeat / wrapS,
// mergeGeometries, geo.index.array, thinWalled glass, toneMapped: false, and live shader uniforms.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "../src/index.ts";
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  ClampToEdgeWrapping,
  DataTexture,
  MaterialFunction,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  PostFunction,
  RecordingEngine,
  RepeatWrapping,
  Scene,
  SceneBinding,
  SRGBColorSpace,
  compatNotes,
  mergeBufferGeometries,
  mergeGeometries,
  type MaterialDesc,
  type TextureDesc,
} from "../src/index.ts";

function makeMockCanvas(w: number, h: number, rgbaFill: [number, number, number, number]) {
  const buf = new Uint8ClampedArray(w * h * 4);
  const fill = (c: [number, number, number, number]) => {
    for (let i = 0; i < buf.length; i += 4) {
      buf[i] = c[0];
      buf[i + 1] = c[1];
      buf[i + 2] = c[2];
      buf[i + 3] = c[3];
    }
  };
  fill(rgbaFill);
  return {
    width: w,
    height: h,
    fill,
    getContext(type: string) {
      if (type !== "2d") return null;
      return {
        getImageData(sx: number, sy: number, sw: number, sh: number) {
          assert.equal(sx, 0);
          assert.equal(sy, 0);
          assert.equal(sw, w);
          assert.equal(sh, h);
          return { data: new Uint8ClampedArray(buf), width: w, height: h };
        },
      };
    },
  };
}

test("CanvasTexture syncs procedural pixels and updates in place on needsUpdate = true", () => {
  const canvas = makeMockCanvas(4, 2, [255, 64, 16, 255]);
  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  tex.wrapS = RepeatWrapping;
  tex.repeat.set(3, 2);
  tex.offset.set(0.25, 0.5);
  assert.equal(tex.isCanvasTexture, true);
  assert.equal(tex.repeat.x, 3);
  assert.equal(tex.repeat.y, 2);
  const [rx, ry] = tex.repeat;
  assert.deepEqual([rx, ry], [3, 2]);

  const scene = new Scene();
  scene.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ map: tex })));
  const cam = new PerspectiveCamera();
  scene.add(cam);

  const engine = new RecordingEngine();
  const binding = new SceneBinding(engine, scene, cam);
  binding.sync();
  const firstTexCalls = engine.take().filter((c) => c[0] === "texture");
  assert.equal(firstTexCalls.length, 1);
  const [, texId, desc0, pixels0] = firstTexCalls[0] as [string, number, TextureDesc, Uint8Array];
  assert.deepEqual(desc0.size, [4, 2]);
  assert.equal(desc0.srgb, true);
  assert.equal(desc0.wrap, true);
  assert.deepEqual(desc0.repeat, [3, 2]);
  assert.deepEqual(desc0.offset, [0.25, 0.5]);
  assert.equal(pixels0[0], 255);
  assert.equal(pixels0[1], 64);

  // Redraw canvas and flag needsUpdate = true: reuses the same texture id in place.
  canvas.fill([12, 200, 240, 255]);
  tex.wrapS = ClampToEdgeWrapping;
  tex.needsUpdate = true;
  binding.sync();
  const updateCalls = engine.take().filter((c) => c[0] === "texture");
  assert.equal(updateCalls.length, 1);
  const [, texId2, desc1, pixels1] = updateCalls[0] as [string, number, TextureDesc, Uint8Array];
  assert.equal(texId2, texId);
  assert.equal(desc1.wrap, false);
  assert.equal(pixels1[0], 12);
  assert.equal(pixels1[1], 200);
  assert.equal(pixels1[2], 240);
});

test("DataTexture accepts Three.js (data, width, height) and Float32Array / RGB3 / Uint8ClampedArray", () => {
  const clamped = new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 128]);
  const dtThree = new DataTexture(clamped, 2, 1);
  dtThree.colorSpace = SRGBColorSpace;
  assert.equal(dtThree.width, 2);
  assert.equal(dtThree.height, 1);
  assert.equal(dtThree.colorSpace, "srgb");
  assert.deepEqual([...dtThree.pixels!], [10, 20, 30, 255, 40, 50, 60, 128]);

  const floats = new Float32Array([1.0, 0.5, 0.0, 1.0]);
  const dtFloat = new DataTexture(floats, 1, 1);
  assert.equal(dtFloat.pixels![0], 255);
  assert.ok(Math.abs(dtFloat.pixels![1] - 128) <= 1);
  assert.equal(dtFloat.pixels![2], 0);
  assert.equal(dtFloat.pixels![3], 255);

  const rgb3 = new Uint8Array([100, 150, 200]);
  const dtRgb = new DataTexture(rgb3, 1, 1);
  assert.deepEqual([...dtRgb.pixels!], [100, 150, 200, 255]);

  // Existing ThreeRT (width, height, data, colorSpace) signature remains intact.
  const dtNative = new DataTexture(1, 1, new Uint8Array([1, 2, 3, 4]), "srgb");
  assert.equal(dtNative.colorSpace, "srgb");
  assert.deepEqual([...dtNative.pixels!], [1, 2, 3, 4]);
});

test("mergeGeometries merges indexed and non-indexed geometries and exposes geo.index.array", () => {
  const box = new BoxGeometry(1, 1, 1);
  assert.equal(box.index.array, box.index);
  assert.equal(box.index.count, box.index.length);
  assert.equal(box.index.itemSize, 1);

  const tri = new BufferGeometry();
  tri.setAttribute("position", new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));

  const merged = mergeGeometries([box, tri], true);
  assert.ok(merged !== null);
  assert.equal(mergeBufferGeometries, mergeGeometries);
  assert.equal(merged.positions.length / 3, box.positions.length / 3 + 3);
  assert.equal(merged.index.length, box.index.length + 3);
  assert.equal(merged.index.array, merged.index);
  assert.equal(merged.groups.length, 2);
  assert.deepEqual(merged.groups[0], { start: 0, count: box.index.length, materialIndex: 0 });
  assert.deepEqual(merged.groups[1], { start: box.index.length, count: 3, materialIndex: 1 });
});

test("thinWalled glass, toneMapped: false, and live shader uniform mutations sync cleanly", () => {
  const scene = new Scene();
  const thinWindow = new MeshPhysicalMaterial({ transmission: 1, ior: 1.5, thickness: 0, roughness: 0.02 });
  const defaultGlass = new MeshPhysicalMaterial({ transmission: 1, ior: 1.5 });
  assert.equal(defaultGlass.thickness, undefined, "thickness is unset until the scene states one");
  assert.equal(defaultGlass.effectiveThinWalled, false, "a transmissive mesh with no thickness stated is a refracting volume");
  defaultGlass.thickness = 0;
  assert.equal(defaultGlass.effectiveThinWalled, true, "thickness = 0 is a thin pane");
  defaultGlass.thinWalled = false;
  assert.equal(defaultGlass.effectiveThinWalled, false, "thinWalled, when stated, decides");
  const solidBlock = new MeshPhysicalMaterial({
    transmission: 1,
    ior: 1.5,
    thickness: 0.5,
    attenuationColor: 0x88ccff,
    attenuationDistance: 2.5,
  });
  const neonSign = new MeshBasicMaterial({ color: 0xff00aa, toneMapped: false });

  const pulseFn = new MaterialFunction("pulse_test", {
    params: { Gain: 1.5, Tint: [1, 0.5, 0.25, 1] },
    code: "var o = base; o.emissive *= Gain; return o;",
  });
  const pulseBinding = pulseFn.with({ Gain: 2.0 });
  const pulsedMat = new MeshStandardMaterial({
    emissive: 0xffffff,
    emissiveIntensity: 4,
    toneMapped: false,
    shader: pulseBinding,
  });

  const postFn = new PostFunction("vignette_test", {
    params: { Amount: 0.25 },
    code: "return color * (1.0 - Amount * 0.1);",
  });
  const postBinding = postFn.with({ Amount: 0.3 });
  scene.post = { shader: [postBinding] };

  scene.add(
    new Mesh(new PlaneGeometry(2, 2), thinWindow),
    new Mesh(new BoxGeometry(1, 1, 1), solidBlock),
    new Mesh(new PlaneGeometry(1, 1), neonSign),
    new Mesh(new PlaneGeometry(1, 1), pulsedMat),
  );
  const cam = new PerspectiveCamera();
  scene.add(cam);

  const engine = new RecordingEngine();
  const binding = new SceneBinding(engine, scene, cam);
  binding.sync();
  const mats = engine.take().filter((c) => c[0] === "material").map((c) => c[2] as MaterialDesc);
  assert.equal(mats.length, 4);
  assert.equal(mats[0].thinWalled, true, "thickness: 0 enables thin-walled glass");
  assert.equal(mats[1].thinWalled, undefined, "thickness > 0 remains refractive solid glass");
  assert.equal(mats[2].unlit, true);
  assert.equal(mats[2].toneMapped, false);
  assert.equal(mats[3].toneMapped, false);
  assert.equal(mats[3].shader?.params[0], 2.0);

  // Three.js ShaderMaterial-style `.uniforms.Gain.value = ...` updates live without manual mat.needsUpdate!
  assert.ok(THREE.CanvasTexture === CanvasTexture);
  pulseBinding.uniforms!.Gain.value = 5.5;
  postBinding.uniforms!.Amount.value = 0.75;
  binding.sync();
  const delta = engine.take();
  const matDelta = delta.filter((c) => c[0] === "material");
  const settingsDelta = delta.filter((c) => c[0] === "settings");
  assert.equal(matDelta.length, 1);
  assert.equal((matDelta[0][2] as MaterialDesc).shader?.params[0], 5.5);
  assert.equal(settingsDelta.length, 1);

  // In-place vec4 element mutation (`uniforms.Tint.value[0] = ...`) is also caught without JSON.stringify:
  (pulseBinding.uniforms!.Tint.value as number[])[0] = 0.25;
  binding.sync();
  const vecDelta = engine.take().filter((c) => c[0] === "material");
  assert.equal(vecDelta.length, 1);
  assert.equal((vecDelta[0][2] as MaterialDesc).shader?.params[4], 0.25);

  // Unchanged frame produces zero material updates:
  binding.sync();
  assert.equal(engine.take().filter((c) => c[0] === "material").length, 0);

  // Out-of-range Float32Array DataTexture emits a compatibility note instead of silently hiding clamping:
  const beforeNotes = compatNotes().length;
  const clampedTex = new DataTexture(new Float32Array([-5.0, 0.5, 12.0, 1.0]), 1, 1);
  assert.deepEqual(Array.from(clampedTex.pixels), [0, 128, 255, 255]);
  assert.ok(compatNotes().slice(beforeNotes).some((n) => n.includes("DataTexture Float32Array")));
});
