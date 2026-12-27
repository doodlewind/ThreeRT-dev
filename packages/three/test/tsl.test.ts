// three.js node materials (TSL) compiled into material functions: what the compiler writes for a slot, what it
// leaves to the standard material, and how the renderer sends it. No GPU here: `node tools/check-path-three.ts`
// renders node materials on the path tracer.
import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three/webgpu";
import {
  Fn, If, Loop, attribute, cameraPosition, color, cubeTexture, dot, float, fwidth, instancedBufferAttribute, matcapUV, materialColor, mix, modelWorldMatrix, mx_noise_float, normalLocal, normalMap,
  normalWorld, oneMinus, output, positionLocal, instanceIndex, modelViewMatrix, modelPosition, modelScale, modelWorldMatrixInverse, modelNormalMatrix, positionViewDirection, positionWorld, pow, range, reflectVector, screenUV, sin, step, texture, time, uniform, userData, uv, vec2, vec3,
  vec4, vertexColor, wgslFn,
} from "three/tsl";
import { PathTracedRenderer, type MaterialDesc, type NodeMaterialContext, type NodeMaterialFrame, type ObjectDesc, type PathEngine } from "../src/index.ts";
import { PathTracedRenderer as NodeRenderer, compileNodeMaterial, hasNodeSlots } from "../src/tsl.ts";
import { RayTracedNode, rayTraced } from "../src/nodes.ts";
import { readFileSync } from "node:fs";

const frame: NodeMaterialFrame = { camera: new THREE.PerspectiveCamera(), scene: null, renderer: null, material: null, object: null, time: 0 };
const standard = (set: (m: THREE.MeshStandardNodeMaterial) => void) => { const m = new THREE.MeshStandardNodeMaterial(); set(m); return m; };
const flat = (code: string) => code.replace(/\s+/g, " ");

test("a slot is the body of a material function: inputs at the hit, uniforms as parameters, textures as slots", () => {
  const map = new THREE.Texture();
  map.colorSpace = THREE.SRGBColorSpace;
  const speed = uniform(0.1);
  const r = compileNodeMaterial(standard((m) => {
    m.colorNode = texture(map, uv().add(vec2(time.mul(speed), 0)));
    m.emissiveNode = color(0xff8800).mul(sin(time.mul(4)).mul(0.5).add(0.5));
    m.roughnessNode = float(0.3);
  }));
  assert.deepEqual(r.used, ["colorNode", "roughnessNode", "emissiveNode"]);
  assert.deepEqual(r.dropped, []);
  const code = flat(r.code);
  assert.match(code, /^ let hit = i;/);
  // three.js's uv has v up, the engine's v down: the uv a node reads is three.js's, a lookup is given the engine's.
  assert.match(code, new RegExp(`msample_color\\(m, hit, 0u, ${r.name}_engine_uv\\(\\( vec2<f32>\\(hit\\.uv\\.x, 1\\.0 - hit\\.uv\\.y\\) \\+ vec2<f32>\\( \\( hit\\.time \\* m\\.mp\\[0\\]\\.x \\), 0\\.0 \\) \\)\\), exp2\\(hit\\.uvd\\)\\)`));
  assert.match(r.helpers, new RegExp(`fn ${r.name}_engine_uv \\( uv : vec2<f32> \\) -> vec2<f32> \\{ return vec2<f32>\\( uv\\.x, 1\\.0 - uv\\.y \\); \\}`));
  assert.match(code, /o\.roughness = 0\.3;/);
  assert.match(code, /o\.emissive = \(.*sin\( \( hit\.time \* 4\.0 \) \).*\) \* base\.emissive;/);
  assert.match(code, /o\.animated = true;/, "a material that reads the clock says its shading moves");
  assert.equal(r.textures.length, 1);
  assert.equal(r.textures[0], map);
  assert.equal(r.params(frame)[0], 0.1);
  speed.value = 0.25;
  assert.equal(r.params(frame)[0], 0.25, "a uniform's value is read each time");
  assert.match(r.name, /^tsl_[0-9a-f]{8}$/);
});

test("uniforms pack into the function's vec4 parameters; a matrix takes a vec4 a column", () => {
  const rim = uniform(new THREE.Color(0.25, 0.5, 1));
  const power = uniform(3);
  const r = compileNodeMaterial(standard((m) => {
    m.emissiveNode = rim.mul(pow(oneMinus(dot(normalWorld, positionViewDirection).saturate()), power));
  }));
  assert.match(flat(r.code), /m\.mp\[0\]\.xyz \* vec3<f32>\( pow\( \( 1\.0 - clamp\( dot\( hit\.n, hit\.view \), 0\.0, 1\.0 \) \), m\.mp\[0\]\.w \) \)/);
  assert.deepEqual(r.params(frame).slice(0, 4), [0.25, 0.5, 1, 3]);

  const quads = new THREE.Texture();
  quads.repeat.set(3, 2);
  quads.offset.set(0.25, 0);
  const t = compileNodeMaterial(standard((m) => { m.colorNode = texture(quads); }));
  assert.deepEqual(t.used, ["colorNode"]);
  assert.match(flat(t.code), /mat3x3<f32>\(m\.mp\[0\]\.xyz, m\.mp\[1\]\.xyz, m\.mp\[2\]\.xyz\)/, "a texture's own repeat and offset are a matrix of the function");
  const p = t.params(frame);
  assert.deepEqual([p[0], p[5], p[8], p[9]], [3, 2, 0.25, 0]);
});

test("WGSL functions and the functions three.js generates are helpers, named as this material function's own", () => {
  const stripes = wgslFn(`fn stripes(p: vec3<f32>, k: f32) -> f32 { return step(0.5, fract(p.y * k)); }`);
  const band = stripes({ p: positionWorld, k: float(4) }) as unknown as ReturnType<typeof float>; // (typed as a plain node)
  const a = compileNodeMaterial(standard((m) => { m.roughnessNode = mix(float(0.8), float(0.15), band); }));
  assert.match(a.helpers, new RegExp(`fn ${a.name}_stripes \\(`));
  assert.match(flat(a.code), new RegExp(`${a.name}_stripes\\( hit\\.wp, 4\\.0 \\)`));

  const amount = uniform(0.5);
  const b = compileNodeMaterial(standard((m) => {
    m.colorNode = vec4(0.8, 0.3, 0.2, 1);
    m.opacityNode = step(amount, mx_noise_float(positionWorld.mul(3)).mul(0.5).add(0.5));
  }));
  assert.deepEqual(b.used, ["colorNode", "opacityNode"]);
  assert.ok(b.helpers.length > 1000, "MaterialX noise comes with its functions");
  assert.doesNotMatch(b.helpers, /\bfn fn\d+ \(/, "no helper keeps a name another material's could have");
  assert.match(flat(b.code), /o\.opacity = o\.opacity \* \(step\( m\.mp\[0\]\.x,/, "three.js: the colour's alpha times the opacity");
});

test("a loop's counter does not hide the hit; branches, the camera's position, a matcap and a normal map compile", () => {
  const rings = Fn(([p]: [typeof positionWorld]) => {
    const acc = float(0).toVar();
    Loop(4, ({ i }) => { acc.addAssign(sin(p.y.mul(float(i).add(1)))); });
    If(acc.greaterThan(0.6), () => { acc.assign(1); });
    return acc;
  });
  const loop = compileNodeMaterial(standard((m) => { m.roughnessNode = rings(positionWorld); }));
  assert.match(flat(loop.code), /for \( var i : i32 = 0; i < 4; i \+\+ \) \{ .*hit\.wp\.y/);
  assert.match(flat(loop.code), /if \( \( nodeVar0 > 0\.6 \) \)/);

  const cam = compileNodeMaterial(standard((m) => { m.roughnessNode = sin(cameraPosition.distance(positionWorld)); }));
  assert.deepEqual(cam.used, ["roughnessNode"]);
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(1, 2, 3);
  camera.updateMatrixWorld();
  assert.deepEqual(cam.params({ ...frame, camera }).slice(0, 3), [1, 2, 3], "a uniform three.js updates itself is updated with the frame's camera");

  const cap = new THREE.Texture();
  const matcap = compileNodeMaterial(standard((m) => { m.emissiveNode = texture(cap, matcapUV).rgb; }));
  assert.deepEqual(matcap.used, ["emissiveNode"]);
  assert.match(flat(matcap.code), /hit\.view/);

  const bumps = new THREE.Texture();
  const nm = compileNodeMaterial(standard((m) => { m.normalNode = normalMap(texture(bumps, uv().mul(2)), vec2(1.5, 1.5)); }));
  assert.deepEqual(nm.used, ["normalNode"]);
  assert.match(flat(nm.code), /mat3x3<f32>\( hit\.t, hit\.b, hit\.n \)/, "the tangent frame is the surface's own at the hit");
  assert.match(flat(nm.code), /o\.normal = normalize\(/);
});

test("uniforms the function has no place for: the slot is left to the standard material, however many they are", () => {
  // Ten vec4 are 40 floats, and a function has 32: the last two have no place, and neither has one of a type that
  // is not floats. (Two such in one slot were one declaration to three.js's builder, which then did not return.)
  const many = Array.from({ length: 10 }, (_, k) => uniform(new THREE.Vector4(k, 0, 0, 1)));
  let sum = many[0]!.add(many[1]!);
  for (const u of many.slice(2)) sum = sum.add(u);
  const r = compileNodeMaterial(standard((m) => {
    m.colorNode = sum;
    m.roughnessNode = uniform(0.25);
  }));
  assert.deepEqual(r.used, ["roughnessNode"]);
  assert.deepEqual(r.dropped, [{ slot: "colorNode", needs: ["more than 32 parameter floats"], alternative: true }]);
  assert.match(flat(r.code), /o\.roughness = m\.mp\[0\]\.x;/, "what the dropped slot took is given back: the next slot's uniform is the first parameter");
  assert.deepEqual(r.params(frame).slice(0, 2), [0.25, 0]);

  const flags = uniform as unknown as (value: THREE.Vector2, type: string) => THREE.Node<"vec2">;
  const pair = [flags(new THREE.Vector2(1, 2), "bvec2"), flags(new THREE.Vector2(3, 4), "bvec2")];
  const t = compileNodeMaterial(standard((m) => {
    m.colorNode = vec4(vec2(pair[0]!), vec2(pair[1]!));
    m.roughnessNode = float(0.5);
  }));
  assert.deepEqual(t.used, ["roughnessNode"]);
  assert.deepEqual(t.dropped, [{ slot: "colorNode", needs: ["a uniform of type bvec2"], alternative: true }]);
});

test("a slot that needs what a hit does not have is left to the standard material, and says what it needed", () => {
  const cube = new THREE.CubeTexture();
  const cases: [string, (m: THREE.MeshStandardNodeMaterial) => void, RegExp][] = [
    ["screen space", (m) => { m.colorNode = vec4(screenUV, 0, 1); }, /pixel's coordinate/],
    ["derivatives", (m) => { m.colorNode = vec4(vec3(fwidth(uv().x)), 1); }, /fwidth/],
    ["a custom attribute", (m) => { m.colorNode = vec4(attribute("aTint", "vec3"), 1); }, /vertex attribute "aTint"/],
    ["a second uv set", (m) => { m.colorNode = texture(new THREE.Texture(), uv(1)); }, /vertex attribute "uv1"/],
    ["a matrix made with the camera's", (m) => { m.colorNode = vec4(modelViewMatrix.mul(vec4(0, 1, 0, 0)).xyz, 1); }, /modelViewMatrix/],
    ["a cube texture", (m) => { m.colorNode = cubeTexture(cube, reflectVector); }, /cube/],
  ];
  for (const [label, set, needs] of cases) {
    const r = compileNodeMaterial(standard((m) => { set(m); m.roughnessNode = float(0.25); }));
    assert.deepEqual(r.used, ["roughnessNode"], `${label}: the other slot is still compiled`);
    assert.equal(r.dropped.length, 1, label);
    assert.equal(r.dropped[0]!.slot, "colorNode", label);
    assert.match(r.dropped[0]!.needs.join("; "), needs, label);
    assert.equal(r.dropped[0]!.alternative, true, `${label}: it is what the slot's nodes read, which the material can stand in for`);
    assert.doesNotMatch(r.code, /o\.base/, `${label}: nothing of the dropped slot is written`);
    assert.equal(r.textures.length, 0, `${label}: what the dropped slot took is given back`);
    assert.ok(r.params(frame).every((v) => v === 0), `${label}: no parameter is kept for it`);
  }
  const moved = compileNodeMaterial(standard((m) => { m.vertexNode = vec4(positionLocal, 1); m.envNode = vec3(1, 1, 1); m.roughnessNode = float(0.5); }));
  assert.deepEqual(moved.used, ["roughnessNode"]);
  assert.deepEqual(moved.dropped.map((d) => d.slot).sort(), ["envNode", "vertexNode"]);
  assert.ok(moved.dropped.every((d) => d.alternative === undefined), "a slot the path tracer has no place for: no node in it would be compiled");

  // A slot of a material type the compiler has nothing for is named too, not passed over.
  const coated = new THREE.MeshPhysicalNodeMaterial();
  coated.roughnessNode = float(0.5);
  coated.clearcoatNode = float(1);
  const sprite = new THREE.SpriteNodeMaterial();
  sprite.colorNode = vec4(1, 0, 0, 1);
  sprite.scaleNode = float(2);
  assert.deepEqual(compileNodeMaterial(coated).dropped, [{ slot: "clearcoatNode", needs: ["a slot the compiler does not know"] }]);
  assert.deepEqual(compileNodeMaterial(sprite).dropped, [{ slot: "scaleNode", needs: ["a slot the compiler does not know"] }]);
});

test("the object's own space is the engine's: the hit taken back by the object's matrix", () => {
  const local = compileNodeMaterial(standard((m) => { m.colorNode = vec4(positionLocal, 1); m.roughnessNode = normalLocal.y.abs(); }));
  assert.deepEqual(local.used, ["colorNode", "roughnessNode"]);
  assert.deepEqual(local.dropped, []);
  assert.match(flat(local.code), /o\.base = \(vec4<f32>\( object_local_position\(hit\), 1\.0 \)\)\.rgb;/);
  assert.match(flat(local.code), /normalLocal = object_local_normal\(hit\); o\.roughness = abs\( normalLocal\.y \);/);
  const placed = compileNodeMaterial(standard((m) => { m.colorNode = vec4(modelWorldMatrix.mul(vec4(0, 1, 0, 0)).xyz, 1); m.emissiveNode = modelPosition.mul(modelScale); }));
  assert.deepEqual(placed.used, ["colorNode", "emissiveNode"]);
  assert.match(flat(placed.code), /object_matrix\(hit\) \* vec4<f32>\( 0\.0, 1\.0, 0\.0, 0\.0 \)/);
  assert.match(flat(placed.code), /hit\.op \* vec3<f32>\(length\(object_matrix\(hit\)\[0\]\.xyz\)/);
  const back = compileNodeMaterial(standard((m) => { m.colorNode = vec4(modelWorldMatrixInverse.mul(vec4(positionWorld, 1)).xyz, 1); m.normalNode = modelNormalMatrix.mul(normalLocal); }));
  assert.deepEqual(back.used, ["colorNode", "normalNode"]);
  assert.match(flat(back.code), /object_matrix_inverse\(hit\) \* vec4<f32>\( hit\.wp, 1\.0 \)/);
  assert.match(flat(back.code), /object_normal_matrix\(hit\) \* /);
});

test("which copy a hit is on, and the geometry's vertex colours, are the engine's to give", () => {
  const copy = compileNodeMaterial(standard((m) => { m.colorNode = vec4(vec3(float(instanceIndex).mul(0.1)), 1); }));
  assert.deepEqual([copy.used, copy.dropped], [["colorNode"], []]);
  assert.match(flat(copy.code), /f32\( object_copy_index\(hit\) \) \* 0\.1/);
  assert.equal(copy.vertexColors, false);

  // vertexColor() in a node: the function reads them, and says so (the renderer has the mesh carry them).
  const read = compileNodeMaterial(standard((m) => { m.roughnessNode = vertexColor().r; }));
  assert.deepEqual([read.used, read.dropped], [["roughnessNode"], []]);
  assert.match(flat(read.code), /vertex_color\(hit\)/);
  assert.equal(read.vertexColors, true);

  // A material with vertexColors: three.js multiplies its colour node by them.
  const tinted = new THREE.MeshStandardNodeMaterial({ vertexColors: true });
  tinted.colorNode = vec4(1, 0.5, 0.25, 1);
  const t = compileNodeMaterial(tinted);
  assert.match(flat(t.code), /o\.base = \(vec4<f32>\( 1\.0, 0\.5, 0\.25, 1\.0 \)\)\.rgb \* vertex_color\(hit\);/);
  assert.equal(t.vertexColors, true);
  assert.doesNotMatch(compileNodeMaterial(standard((m) => { m.colorNode = vec4(1, 0.5, 0.25, 1); })).code, /vertex_color/);

  // An attribute that is a value of each instance: from the instance's four custom floats, each after the one before.
  const perInstance = (m: THREE.MeshStandardNodeMaterial) => { m.colorNode = vec4(attribute("paint", "vec3"), 1); m.roughnessNode = attribute("seed", "float"); };
  const inst = compileNodeMaterial(standard(perInstance), { instanced: { paint: 3, seed: 1 } });
  assert.deepEqual([inst.used, inst.dropped], [["colorNode", "roughnessNode"], []]);
  assert.deepEqual(inst.instanced, [{ name: "paint", at: 0, size: 3 }, { name: "seed", at: 3, size: 1 }]);
  assert.match(flat(inst.code), /o\.base = \(vec4<f32>\( hit\.custom\.xyz, 1\.0 \)\)\.rgb;/);
  assert.match(flat(inst.code), /o\.roughness = hit\.custom\.w;/);
  // (On a mesh that is not instanced they are vertex attributes the engine does not carry: dropped.)
  assert.deepEqual(compileNodeMaterial(standard(perInstance)).used, []);
  // Four floats an instance: one more is not there.
  const many = compileNodeMaterial(standard(perInstance), { instanced: { paint: 4, seed: 1 } });
  assert.deepEqual(many.used, ["colorNode"]);
  assert.match(many.dropped[0]!.needs.join("; "), /more than four floats of per-instance attributes \("seed"\)/);

  // A vertex function moves a mesh that is not instanced: there the instance's index is nothing it has.
  const moved = compileNodeMaterial(standard((m) => { m.positionNode = positionLocal.add(vec3(float(instanceIndex), 0, 0)); }));
  assert.equal(moved.vertex, null);
  assert.match(moved.dropped[0]!.needs.join("; "), /the instance's index/);
});

test("positionNode is a vertex function: the mesh's corners moved in the mesh's own space", () => {
  const height = uniform(0.25);
  const wave = compileNodeMaterial(standard((m) => { m.positionNode = positionLocal.add(normalLocal.mul(sin(positionLocal.x.mul(4).add(time)).mul(height))); m.roughnessNode = float(0.5); }));
  assert.deepEqual(wave.used, ["roughnessNode", "positionNode"]);
  assert.deepEqual(wave.dropped, []);
  assert.equal(wave.surface, true);
  const v = wave.vertex!;
  assert.match(v.name, /^tslv_[0-9a-f]{8}$/);
  const body = flat(v.code);
  assert.match(body, /^ var vert = i;/);
  assert.match(body, /normalLocal = vert\.n; p = \( vert\.p \+ \( normalLocal \* vec3<f32>\( \( sin\( \( \( vert\.p\.x \* 4\.0 \) \+ vert\.time \) \) \* mp\[0\]\.x \) \) \) \);/);
  assert.equal(v.params(frame)[0], 0.25);
  height.value = 0.5;
  assert.equal(v.params(frame)[0], 0.5, "its parameters are its own, read each time");
  assert.equal(wave.params(frame)[0], 0, "and not the material function's");
  assert.doesNotMatch(wave.code, /vert\./);

  // A material with nothing but a positionNode has no material function.
  const only = compileNodeMaterial(standard((m) => { m.positionNode = positionLocal.mul(vec3(1, uv().y.add(1), 1)); }));
  assert.deepEqual(only.used, ["positionNode"]);
  assert.equal(only.surface, false);
  assert.match(flat(only.vertex!.code), /vec2<f32>\(vert\.uv\.x, 1\.0 - vert\.uv\.y\)\.y/, "uv() is three.js's here too");

  // The mesh's place in the world is not a vertex function's, nor a texture: the slot is dropped, the others kept.
  for (const [label, set, needs] of [
    ["the world", (m: THREE.MeshStandardNodeMaterial) => { m.positionNode = positionLocal.add(vec3(0, sin(positionWorld.x), 0)); }, /positionWorld \(a vertex function is given the mesh's own space/],
    ["a texture", (m: THREE.MeshStandardNodeMaterial) => { m.positionNode = positionLocal.add(texture(new THREE.Texture(), uv()).xyz); }, /a texture \(a vertex function has none\)/],
  ] as const) {
    const r = compileNodeMaterial(standard((m) => { set(m); m.roughnessNode = float(0.5); }));
    assert.deepEqual(r.used, ["roughnessNode"], label);
    assert.equal(r.vertex, null, label);
    assert.equal(r.dropped.length, 1, label);
    assert.match(r.dropped[0]!.needs.join("; "), needs, label);
    assert.equal(r.dropped[0]!.alternative, true, `${label}: it is what the slot's nodes read, which the material can stand in for`);
  }
});

test("a material that says the colour it shows is the unlit material with that colour", () => {
  const shownAs = /o\.emissive = \((.*)\)\.rgb \* base\.emissive; o\.base = vec3<f32>\(0\.0\); o\.metallic = 0\.0; o\.specular = 0\.0;/;
  // An unlit type: its colour is what it shows, no light falls on it.
  const basic = new THREE.MeshBasicNodeMaterial();
  basic.colorNode = vec4(mix(vec3(1, 0, 0), vec3(0, 0, 1), step(0.5, uv().x)), 1);
  basic.opacityNode = step(0.25, uv().y);
  const b = compileNodeMaterial(basic);
  assert.equal(b.shown, true);
  assert.deepEqual(b.used, ["colorNode", "opacityNode"]);
  assert.match(flat(b.code), shownAs);
  assert.doesNotMatch(flat(b.code), /o\.base = \(/, "nothing is given for light to fall on");
  assert.match(flat(b.code), /o\.opacity = o\.opacity \* \(step\( 0\.25, vec2<f32>\(hit\.uv\.x, 1\.0 - hit\.uv\.y\)\.y \)\)/);

  // A final colour on a lit material: the colour shown is its; what would have been lit is not compiled (three.js
  // lights it and throws the result away), what cuts the surface out still is.
  const final = compileNodeMaterial(standard((m) => { m.outputNode = vec4(sin(positionWorld.x), 0, 1, 1); m.roughnessNode = float(0.2); m.opacityNode = step(0.5, uv().x); }));
  assert.equal(final.shown, true);
  assert.deepEqual(final.used, ["outputNode", "opacityNode"]);
  assert.deepEqual(final.dropped, []);
  assert.match(flat(final.code), shownAs);
  assert.doesNotMatch(final.code, /o\.roughness/);

  // fragmentNode is the whole material.
  const whole = new THREE.NodeMaterial();
  whole.fragmentNode = vec4(0, 1, 0, 0.5);
  whole.colorNode = vec4(1, 0, 0, 1);
  const w = compileNodeMaterial(whole);
  assert.equal(w.shown, true);
  assert.deepEqual(w.used, ["fragmentNode"]);
  assert.match(flat(w.code), /o\.opacity = \(vec4<f32>\( 0\.0, 1\.0, 0\.0, 0\.5 \)\)\.a;/);

  // A final colour made from the lit colour is the path tracer's to make: it is dropped, the lit slots are compiled.
  const tinted = compileNodeMaterial(standard((m) => { m.outputNode = output.mul(vec4(1, 0.5, 0.5, 1)); m.roughnessNode = float(0.2); }));
  assert.equal(tinted.shown, false);
  assert.deepEqual(tinted.used, ["roughnessNode"]);
  assert.deepEqual(tinted.dropped, [{ slot: "outputNode", needs: ["the lit colour (output)"], alternative: true }]);

  // The lit materials are as they were.
  assert.equal(compileNodeMaterial(standard((m) => { m.colorNode = vec4(1, 0, 0, 1); })).shown, false);
});

test("materials with the same nodes share one function; hasNodeSlots tells a node material with a surface slot", () => {
  const make = (k: number) => standard((m) => { m.roughnessNode = sin(positionWorld.x.mul(uniform(k))); });
  const a = compileNodeMaterial(make(2));
  const b = compileNodeMaterial(make(5));
  assert.equal(a.name, b.name);
  assert.equal(a.code, b.code);
  assert.equal(a.params(frame)[0], 2);
  assert.equal(b.params(frame)[0], 5);
  const c = compileNodeMaterial(standard((m) => { m.roughnessNode = sin(positionWorld.y.mul(uniform(2))); }));
  assert.notEqual(a.name, c.name);
  assert.equal(hasNodeSlots(make(1)), true);
  assert.equal(hasNodeSlots(new THREE.MeshStandardNodeMaterial()), false);
  assert.equal(hasNodeSlots(new THREE.MeshStandardMaterial()), false);
});

test("rayTraced(raster, traced): the path tracer builds its second node, a rasterizer its first, and neither the other", () => {
  // In the compiler: the second node. The first reads what a hit does not have, and is not asked for it.
  const r = compileNodeMaterial(standard((m) => {
    m.emissiveNode = rayTraced(vec3(screenUV, 1), vec3(0, 1, 1));
    m.roughnessNode = mix(float(0.1), float(0.9), rayTraced(fwidth(uv().x), float(0.5)));
    m.positionNode = rayTraced(positionWorld, positionLocal.mul(vec3(0.5, 1, 1)));
  }));
  assert.deepEqual(r.used, ["roughnessNode", "emissiveNode", "positionNode"]);
  assert.deepEqual(r.dropped, [], "what the rasterizer's node reads is not missed");
  assert.match(flat(r.code), /o\.roughness = mix\( 0\.1, 0\.9, 0\.5 \);/);
  assert.match(flat(r.code), /o\.emissive = \(vec3<f32>\( 0\.0, 1\.0, 1\.0 \)\) \* base\.emissive;/);
  assert.match(flat(r.vertex!.code), /p = \( vert\.p \* vec3<f32>\( 0\.5, 1\.0, 1\.0 \) \);/, "in a vertex function too");

  // Without it, the same slot is left to the standard material.
  assert.equal(compileNodeMaterial(standard((m) => { m.emissiveNode = vec3(screenUV, 1); })).dropped.length, 1);
  // What the path tracer's own node cannot have is still said.
  const both = compileNodeMaterial(standard((m) => { m.emissiveNode = rayTraced(vec3(1, 0, 0), vec3(screenUV, 1)); }));
  assert.deepEqual(both.used, []);
  assert.match(both.dropped[0]!.needs.join("; "), /pixel's coordinate/);

  // The type is the taken node's.
  const typed = compileNodeMaterial(standard((m) => { m.colorNode = rayTraced(float(1) as never, vec4(0.2, 0.4, 0.6, 1)); }));
  assert.match(flat(typed.code), /o\.base = \(vec4<f32>\( 0\.2, 0\.4, 0\.6, 1\.0 \)\)\.rgb;/);

  // In three.js's own builder (what its WebGPURenderer makes for a material): the first node, and the second is
  // not built.
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const stock = () => {
    const builder = new (THREE as unknown as { WGSLNodeBuilder: new (object: unknown, renderer: unknown) => any }).WGSLNodeBuilder(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardNodeMaterial()), {
      backend: { utils: { getTextureSampleData: () => ({ primarySamples: 1 }) }, capabilities: { getUniformBufferLimit: () => 65536 }, compatibilityMode: false },
      debug: { diagnostics: { keywords: false } }, hasFeature: () => false, hasCompatibility: () => false, getRenderTarget: () => null, getMRT: () => null, contextNode: null, library: null,
    });
    builder.camera = new THREE.PerspectiveCamera();
    builder.scene = new THREE.Scene();
    builder.setShaderStage("fragment");
    return builder;
  };
  assert.equal(stock().isRayTraced, undefined, "three.js's builder says nothing of the kind");
  let built = 0;
  const counted = Fn(() => { built++; return vec3(0, 1, 1); });
  assert.equal(flat(stock().flowStagesNode(rayTraced(vec3(1, 0, 0), counted()), "vec3").result), "vec3<f32>( 1.0, 0.0, 0.0 )");
  assert.equal(built, 0, "a rasterizer does not build the path tracer's node");

  // The fact is the builder's: a function of an application's own reads it as the node does.
  const own = Fn(([a, b]: any[], builder: any) => (builder.isRayTraced === true ? b : a));
  assert.match(flat(compileNodeMaterial(standard((m) => { m.roughnessNode = own(float(0.1), float(0.7)); })).code), /o\.roughness = 0\.7;/);
  assert.equal(stock().flowStagesNode(own(float(0.1), float(0.7)), "float").result, "0.1");

  // It is a node like any other, and it wants both.
  const node = rayTraced(1 as never, vec3(0, 1, 1)) as unknown as RayTracedNode;
  assert.ok(node instanceof RayTracedNode && node.isRayTracedNode && node.raster.isNode === true, "a plain value is made a node");
  assert.throws(() => rayTraced(vec3(1, 0, 0), undefined as never), /both nodes are needed/);
  assert.throws(() => rayTraced(null as never, vec3(1, 0, 0)), /both nodes are needed/);

  // The entry an application's materials import in a browser too: three.js's node system, nothing of the renderer.
  const from = [...readFileSync(new URL("../src/nodes.ts", import.meta.url), "utf8").matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gm)].map((m) => m[1]!);
  assert.deepEqual([...new Set(from)].sort(), ["three/tsl", "three/webgpu"]);
});

test("the renderer compiles a node material once, sends its function and emission unit, and only parameters after", () => {
  const calls: { op: string; args: unknown[] }[] = [];
  const engine = new Proxy({}, { get: (_t, op) => (op === "then" ? undefined : (...args: unknown[]) => { calls.push({ op: String(op), args }); }) }) as unknown as PathEngine;
  let compiles = 0;
  const renderer = new PathTracedRenderer({ engine, nodeMaterials: (m) => { compiles++; return compileNodeMaterial(m); } });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const power = uniform(3);
  const material = standard((m) => { m.emissiveNode = vec3(0.2, 0.4, 1).mul(pow(oneMinus(dot(normalWorld, positionViewDirection).saturate()), power)); });
  const dropped = standard((m) => { m.colorNode = vec4(screenUV, 0, 1); });
  dropped.name = "screen";
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(), material), new THREE.Mesh(new THREE.BoxGeometry(), dropped), new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => { warned.push(a.join(" ")); };
  try {
    renderer.render(scene, camera);
    const shaders = calls.filter((c) => c.op === "shader");
    assert.equal(shaders.length, 1, "one function: the material whose only slot was dropped has none");
    assert.match(String(shaders[0]!.args[0]), /^tsl_[0-9a-f]{8}$/);
    assert.match(String(shaders[0]!.args[1]), /^fn mf_tsl_[0-9a-f]{8}\(i: MatIn, m: Material, base: MatOut\) -> MatOut \{/);
    const sent = calls.filter((c) => c.op === "material").map((c) => c.args[1] as MaterialDesc);
    const withShader = sent.filter((d) => d.shader);
    assert.equal(withShader.length, 1);
    assert.equal(withShader[0]!.shader!.id, shaders[0]!.args[0]);
    assert.equal(withShader[0]!.shader!.params[0], 3);
    assert.deepEqual(withShader[0]!.emissive, [1, 1, 1], "the unit the function's emission is in");
    assert.equal(withShader[0]!.emissiveIntensity, 1);
    assert.equal(warned.length, 1);
    assert.match(warned[0]!, /colorNode of the node material "screen" is not compiled \(it needs the pixel's coordinate/);
    assert.match(warned[0]!, /rayTraced\(raster, traced\) of "@threert\/three\/nodes"/, "the warning names the way out");
    assert.deepEqual(renderer.getNodeMaterialReport(dropped), { used: [], dropped: [{ slot: "colorNode", needs: ["the pixel's coordinate (screen space)"], alternative: true }], approximations: [] });
    assert.deepEqual(renderer.getNodeMaterialReport(material)!.used, ["emissiveNode"]);
    assert.equal(renderer.getNodeMaterialReport(new THREE.MeshStandardMaterial()), null);

    calls.length = 0;
    renderer.render(scene, camera);
    assert.equal(calls.filter((c) => c.op === "material" || c.op === "shader").length, 0, "nothing is sent for a frame in which nothing changed");
    power.value = 0.8;
    renderer.render(scene, camera);
    assert.equal(calls.filter((c) => c.op === "shader").length, 0, "a uniform's change does not compile anything");
    const again = calls.filter((c) => c.op === "material").map((c) => c.args[1] as MaterialDesc);
    assert.equal(again.length, 1);
    assert.equal(again[0]!.shader!.params[0], 0.8);
    assert.equal(compiles, 2, "each node material was compiled once");

    material.roughnessNode = float(0.2);
    material.needsUpdate = true;
    calls.length = 0;
    renderer.render(scene, camera);
    assert.equal(compiles, 3, "a material whose nodes changed (needsUpdate) is compiled again");
    assert.equal(calls.filter((c) => c.op === "shader").length, 1);
  } finally {
    console.warn = warn;
  }

  // Without a compiler a node material is the standard material it extends.
  calls.length = 0;
  const plain = new PathTracedRenderer({ engine });
  plain.render(scene, camera);
  assert.equal(calls.filter((c) => c.op === "shader").length, 0);
  assert.equal(plain.getNodeMaterialReport(material), null);

  // A material whose function writes the colour it shows is sent as the engine's unlit one, its own colour as 1.
  calls.length = 0;
  const flatRed = new THREE.MeshBasicNodeMaterial({ color: 0x336699 });
  flatRed.colorNode = vec4(1, 0, 0, 1);
  const shownScene = new THREE.Scene();
  shownScene.add(new THREE.Mesh(new THREE.BoxGeometry(), flatRed));
  new PathTracedRenderer({ engine, nodeMaterials: compileNodeMaterial }).render(shownScene, camera);
  const flatSent = calls.filter((c) => c.op === "material").map((c) => c.args[1] as MaterialDesc).find((d) => d.shader)!;
  assert.equal(flatSent.unlit, true);
  assert.deepEqual(flatSent.color, [1, 1, 1]);

  // A function that reads the vertex colours of a material without `vertexColors`: on a geometry that has colours the
  // material is sent to carry them (not to be tinted by them); on one that has none it is sent as it is.
  calls.length = 0;
  const reading = standard((m) => { m.roughnessNode = vertexColor().r; });
  const painted = new THREE.BoxGeometry();
  painted.setAttribute("color", new THREE.BufferAttribute(new Float32Array(painted.getAttribute("position").count * 3).fill(0.5), 3));
  const colourScene = new THREE.Scene();
  colourScene.add(new THREE.Mesh(painted, reading), new THREE.Mesh(new THREE.BoxGeometry(), reading));
  new PathTracedRenderer({ engine, nodeMaterials: compileNodeMaterial }).render(colourScene, camera);
  const colourSent = calls.filter((c) => c.op === "material").map((c) => c.args[1] as MaterialDesc).filter((d) => d.shader);
  assert.deepEqual(colourSent.map((d) => [d.vertexColorData === true, d.vertexColors === true]), [[true, false], [false, false]]);

  // An instanced mesh's per-instance attributes are sent as its instances' custom data, where its material's function
  // reads them; again when an attribute changes.
  calls.length = 0;
  const painted4 = standard((m) => { m.colorNode = vec4(attribute("paint", "vec3"), 1); });
  const crowdGeometry = new THREE.BoxGeometry();
  const paint = new THREE.InstancedBufferAttribute(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), 3);
  crowdGeometry.setAttribute("paint", paint);
  const crowd = new THREE.InstancedMesh(crowdGeometry, painted4, 3);
  for (let k = 0; k < 3; k++) crowd.setMatrixAt(k, new THREE.Matrix4().makeTranslation(k * 2, 0, 0));
  const crowdScene = new THREE.Scene();
  crowdScene.add(crowd);
  const crowdRenderer = new PathTracedRenderer({ engine, nodeMaterials: compileNodeMaterial });
  crowdRenderer.render(crowdScene, camera);
  assert.match(String(calls.find((c) => c.op === "shader")!.args[1]), /hit\.custom\.xyz/);
  const sentInstances = calls.filter((c) => c.op === "instances");
  assert.deepEqual(Array.from(sentInstances.at(-1)!.args[4] as Float32Array), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  assert.deepEqual(crowdRenderer.getNodeMaterialReport(painted4)!.used, ["colorNode"]);
  calls.length = 0;
  crowdRenderer.render(crowdScene, camera);
  assert.equal(calls.filter((c) => c.op === "instances").length, 0, "nothing changed: nothing sent");
  paint.setXYZ(1, 1, 1, 0);
  paint.needsUpdate = true;
  crowdRenderer.render(crowdScene, camera);
  assert.deepEqual(Array.from(calls.filter((c) => c.op === "instances").at(-1)!.args[4] as Float32Array).slice(4, 8), [1, 1, 0, 0]);

  // A positionNode: its vertex function is registered once (told from a material function by its declaration) and
  // named by the material, with its parameters; a change of a uniform sends the parameters alone.
  calls.length = 0;
  const lift = uniform(0.5);
  const waving = standard((m) => { m.positionNode = positionLocal.add(vec3(0, lift, 0)); });
  const wavingScene = new THREE.Scene();
  wavingScene.add(new THREE.Mesh(new THREE.BoxGeometry(), waving));
  const wavingRenderer = new PathTracedRenderer({ engine, nodeMaterials: compileNodeMaterial });
  wavingRenderer.render(wavingScene, camera);
  const vertexShaders = calls.filter((c) => c.op === "shader");
  assert.equal(vertexShaders.length, 1);
  assert.match(String(vertexShaders[0]!.args[1]), /^fn vf_tslv_[0-9a-f]{8}\(i: VertIn, mp: array<vec4<f32>, 8>\) -> vec3<f32> \{\n    var p = i\.p;/);
  const wavingSent = calls.filter((c) => c.op === "material").map((c) => c.args[1] as MaterialDesc).find((d) => d.vertex)!;
  assert.equal(wavingSent.vertex!.id, vertexShaders[0]!.args[0]);
  assert.equal(wavingSent.vertex!.params[0], 0.5);
  assert.equal(wavingSent.shader, undefined, "no material function for a material with only a positionNode");
  calls.length = 0;
  lift.value = 0.75;
  wavingRenderer.render(wavingScene, camera);
  assert.equal(calls.filter((c) => c.op === "shader").length, 0);
  assert.equal((calls.filter((c) => c.op === "material")[0]!.args[1] as MaterialDesc).vertex!.params[0], 0.75);
  // On an instanced mesh the material goes without its vertex function, and the renderer says so once.
  calls.length = 0;
  const copies = new THREE.InstancedMesh(new THREE.BoxGeometry(), waving, 2);
  copies.setMatrixAt(0, new THREE.Matrix4());
  copies.setMatrixAt(1, new THREE.Matrix4().makeTranslation(2, 0, 0));
  wavingScene.add(copies);
  const said: string[] = [];
  console.warn = (...a: unknown[]) => { said.push(a.join(" ")); };
  try { wavingRenderer.render(wavingScene, camera); wavingRenderer.render(wavingScene, camera); } finally { console.warn = warn; }
  assert.equal(said.length, 1);
  assert.match(said[0]!, /positionNode of the node material .* moves the vertices of a plain mesh only/);
  assert.ok(calls.filter((c) => c.op === "material").map((c) => c.args[1] as MaterialDesc).every((d) => d.vertex === undefined), "the instanced mesh's material has no vertex function");

  // The renderer of the ./tsl entry has the compiler without being given it, and can be told to go without.
  calls.length = 0;
  const nodes = new NodeRenderer({ engine });
  assert.equal(nodes.nodeMaterials, compileNodeMaterial);
  assert.ok(nodes instanceof PathTracedRenderer);
  console.warn = () => {};
  try { nodes.render(scene, camera); } finally { console.warn = warn; }
  assert.equal(calls.filter((c) => c.op === "shader").length, 1);
  assert.deepEqual(nodes.getNodeMaterialReport(material)!.used, ["roughnessNode", "emissiveNode"]);
  assert.equal(new NodeRenderer({ engine, nodeMaterials: null }).nodeMaterials, null);
});

// (three.js's types do not say what type a `userData` node is of.)
const v3 = (n: unknown) => n as ReturnType<typeof vec3>;

test("each slot's code is a block of the function: what two slots declare does not meet", () => {
  // (three.js names a slot's variables by a count that starts again with each slot.)
  const r = compileNodeMaterial(standard((m) => {
    m.colorNode = Fn(() => { const v = vec3(0.2, 0.4, 0.6).toVar(); v.addAssign(0.1); return vec4(v, 1); })();
    m.roughnessNode = Fn(() => { const v = float(0.2).toVar(); v.addAssign(0.1); return v; })();
  }));
  assert.deepEqual(r.used, ["colorNode", "roughnessNode"]);
  const code = flat(r.code);
  assert.match(code, /\{ \/\/ colorNode var nodeVar0 : vec3<f32>; [^{}]* o\.opacity = [^{}]*; \} \{ \/\/ roughnessNode var nodeVar0 : f32; [^{}]* o\.roughness = nodeVar0; \}/);
});

test("an integer uniform is two floats, its halves of 16 bits; what three.js updates itself is updated as its renderer would", () => {
  const seed = uniform(0x12345678, "uint");
  const r = compileNodeMaterial(standard((m) => { m.roughnessNode = float(seed.bitAnd(255)).div(255); }));
  assert.match(flat(r.code), /o\.roughness = \( f32\( \( \(u32\(\(m\.mp\[0\]\.xy\)\.x\) \| \(u32\(\(m\.mp\[0\]\.xy\)\.y\) << 16u\)\) & 255u \) \) \/ 255\.0 \);/);
  assert.deepEqual(r.params(frame).slice(0, 2), [0x5678, 0x1234]);
  seed.value = 0xffffffff;
  assert.deepEqual(r.params(frame).slice(0, 2), [0xffff, 0xffff]);

  // A reference to the material (its colour): followed each time the parameters are asked for.
  const tinted = new THREE.MeshStandardNodeMaterial();
  tinted.color.setRGB(0.25, 0.5, 1);
  tinted.emissiveNode = materialColor.mul(0.5);
  const t = compileNodeMaterial(tinted);
  assert.deepEqual(t.used, ["emissiveNode"]);
  assert.deepEqual(t.params({ ...frame, material: tinted }).slice(0, 3), [0.25, 0.5, 1]);
  tinted.color.setRGB(1, 0.5, 0.25);
  assert.deepEqual(t.params({ ...frame, material: tinted }).slice(0, 3), [1, 0.5, 0.25]);
});

test("a value of each object is not a material's parameter: the slot that reads one is dropped, and says so", () => {
  const needs = ["a value of each object (userData, a uniform updated for each object): a material's parameters are the material's"];
  const r = compileNodeMaterial(standard((m) => {
    m.colorNode = vec4(v3(userData("tint", "color")), 1);
    m.roughnessNode = float(0.4);
  }));
  assert.deepEqual(r.used, ["roughnessNode"]);
  assert.deepEqual(r.dropped, [{ slot: "colorNode", needs, alternative: true }]);
  assert.doesNotThrow(() => r.params(frame));
  // range(): a value of each instance that three.js makes of the instance's index and a seed of the object.
  const spread = compileNodeMaterial(standard((m) => { m.colorNode = vec4(range(new THREE.Color(0x202020), new THREE.Color(0xffffff)).rgb, 1); }));
  assert.deepEqual(spread.dropped, [{ slot: "colorNode", needs, alternative: true }]);
  assert.doesNotThrow(() => spread.params(frame));
  // (three.js updates a texture's own matrix as it draws each object too: that one is the texture's, and a parameter.)
  const map = new THREE.Texture();
  map.repeat.set(3, 2);
  const mapped = compileNodeMaterial(standard((m) => { m.colorNode = texture(map); }));
  assert.deepEqual(mapped.dropped, []);
  assert.deepEqual([mapped.params(frame)[0], mapped.params(frame)[5]], [3, 2]);
});

const ON_SPRITE: NodeMaterialContext = { particles: { center: true, rect: false } };
const ON_MESH: NodeMaterialContext = { particles: { center: false, rect: true } };
const sprite = (set: (m: THREE.SpriteNodeMaterial) => void, parameters: THREE.SpriteNodeMaterialParameters = {}) => { const m = new THREE.SpriteNodeMaterial(parameters); set(m); return m; };
const f1 = (n: unknown) => n as ReturnType<typeof float>;

test("a sprite node material's placement is a particle function: positionNode, scaleNode, rotationNode as three.js's sprite has them", () => {
  const places = new THREE.InstancedBufferAttribute(new Float32Array([1, 2, 3, 4, 5, 6]), 3);
  const colours = new THREE.InstancedBufferAttribute(new Float32Array([1, 0, 0, 0, 1, 0]), 3);
  const turn = uniform(0.6);
  const material = sprite((m) => {
    m.positionNode = instancedBufferAttribute(places);
    m.rotationNode = turn.add(float(instanceIndex).mul(0.5));
    m.scaleNode = uniform(0.34);
    m.colorNode = vec4(v3(instancedBufferAttribute(colours)), 1);
  });
  const r = compileNodeMaterial(material, ON_SPRITE);
  assert.deepEqual(r.used, ["colorNode", "positionNode", "scaleNode", "rotationNode"]);
  assert.deepEqual(r.dropped, []);
  assert.equal(r.vertex, null, "where the quads are is not a vertex function's");
  const f = r.particle!;
  assert.match(f.name, /^tslp_[0-9a-f]{8}$/);
  assert.equal(f.own, true);
  const code = flat(f.code);
  // The object's space, the instance's index and its attributes, the uniforms as the function's parameters.
  assert.match(code, /^ let threert_i = i; let threert_p = p;/);
  assert.match(code, /\{ q_position = pdata\(threert_i, 0u\)\.xyz; \}/);
  assert.match(code, /\{ q_scale = vec2<f32>\( threert_p\[0\]\.x \); \}/);
  assert.match(code, /\{ q_turn = \( threert_p\[0\]\.y \+ \( f32\( threert_i\.index \) \* 0\.5 \) \); \}/);
  assert.match(code, /\{ q_center = threert_p\[0\]\.zw; \}/, "the point a sprite is held at is the object's: a parameter");
  // three.js's sprite: the position by the object's matrix, the scale times the object's, in the view's plane.
  assert.match(code, /let q_at = \(i\.matrix \* vec4<f32>\(q_position, 1\.0\)\)\.xyz; var q_size: vec2<f32> = vec2<f32>\(length\(i\.matrix\[0\]\.xyz\), length\(i\.matrix\[1\]\.xyz\)\) \* q_scale; if \(false\) \{ q_size \*= dot\(q_at - i\.cam, i\.fwd\); \}/);
  assert.match(code, /o\.center = q_at \+ q_x \* q_held\.x \+ q_y \* q_held\.y; o\.u = q_x \* q_half\.x; o\.v = q_y \* q_half\.y; o\.visible = true; o\.custom = q_custom; $/);
  // What the surface reads of an instance is carried to the hit in the particle's custom floats.
  assert.match(code, /\{ let q_value = pdata\(threert_i, 1u\)\.xyz; q_custom\.x = \(q_value\)\.x; q_custom\.y = \(q_value\)\.y; q_custom\.z = \(q_value\)\.z; \}/);
  assert.match(flat(r.code), /o\.emissive = \(vec4<f32>\( hit\.custom\.xyz, 1\.0 \)\)\.rgb \* base\.emissive;/);
  // Its parameters are an object's; its data the attributes, a row of vec4s each instance.
  const s = new THREE.Sprite(material);
  s.center.set(0.25, 0.75);
  assert.deepEqual(f.params({ ...frame, material, object: s }).slice(0, 4), [0.34, 0.6, 0.25, 0.75]);
  turn.value = 1.5;
  assert.equal(f.params({ ...frame, material, object: s })[1], 1.5);
  assert.equal(f.rows, 2);
  assert.deepEqual(Array.from(f.data(s, 2)), [1, 2, 3, 0, 1, 0, 0, 0, 4, 5, 6, 0, 0, 1, 0, 0]);
  assert.deepEqual(Array.from(f.data(s, 3)).slice(16), [0, 0, 0, 0, 0, 0, 0, 0], "an instance the attributes have nothing for");
  const before = f.dataVersion(s);
  places.needsUpdate = true;
  assert.notEqual(f.dataVersion(s), before);

  // Without a rotationNode the material's `rotation`; a size on screen grows with the distance along the view.
  const plain = sprite((m) => { m.colorNode = vec4(1, 0, 0, 1); }, { sizeAttenuation: false, rotation: 0.3 });
  const p = compileNodeMaterial(plain, ON_SPRITE);
  assert.equal(p.particle!.own, false, "no slot says where its quads are, and its surface reads nothing of them");
  assert.match(flat(p.particle!.code), /\{ q_turn = threert_p\[0\]\.x; \}.* if \(true\) \{ q_size \*= dot\(q_at - i\.cam, i\.fwd\); \}/);
  assert.equal(p.particle!.params({ ...frame, material: plain, object: s })[0], 0.3);
  plain.rotation = 0.9;
  assert.equal(p.particle!.params({ ...frame, material: plain, object: s })[0], 0.9);

  // What a particle function is not given: a value of each corner. The quad is placed without the slot.
  const cornered = compileNodeMaterial(sprite((m) => { m.positionNode = positionLocal.mul(2); m.scaleNode = vec2(2, 1); }), ON_SPRITE);
  assert.deepEqual(cornered.used, ["scaleNode"]);
  assert.match(cornered.dropped[0]!.needs[0]!, /positionLocal \(a value of each corner: a particle function places the quad whole\)/);
  assert.equal(cornered.dropped[0]!.slot, "positionNode");
  assert.doesNotMatch(flat(cornered.particle!.code), /\{ q_position =/);

  // At a hit on a particle the engine's pivot is the particle's own centre: the object's place is its matrix's.
  assert.match(flat(compileNodeMaterial(sprite((m) => { m.colorNode = vec4(modelPosition, 1); }), ON_SPRITE).code), /vec4<f32>\( object_matrix\(hit\)\[3\]\.xyz, 1\.0 \)/);
  assert.match(flat(compileNodeMaterial(standard((m) => { m.colorNode = vec4(modelPosition, 1); })).code), /vec4<f32>\( hit\.op, 1\.0 \)/);

  // Off quads: an attribute given as a buffer is not read (a mesh's copies have theirs by name), and there is no
  // particle function.
  const loose = compileNodeMaterial(standard((m) => { m.colorNode = vec4(v3(instancedBufferAttribute(colours)), 1); }));
  assert.match(loose.dropped[0]!.needs[0]!, /an attribute of each instance given as a buffer \(instancedBufferAttribute\)/);
  assert.equal(compileNodeMaterial(standard((m) => { m.roughnessNode = float(0.5); })).particle, null);
});

test("a value of each object is a parameter of the object's particle function, carried to the hit where the surface reads it", () => {
  const material = sprite((m) => {
    m.rotationNode = userData("turn", "float");
    m.colorNode = vec4(v3(userData("tint", "color")), 1);
  });
  const r = compileNodeMaterial(material, ON_SPRITE);
  assert.deepEqual(r.used, ["colorNode", "rotationNode"]);
  assert.deepEqual(r.dropped, []);
  const f = r.particle!;
  assert.equal(f.own, true);
  assert.match(flat(f.code), /\{ q_turn = threert_p\[0\]\.x; \}.*\{ let q_value = threert_p\[1\]\.xyz; q_custom\.x = \(q_value\)\.x; q_custom\.y = \(q_value\)\.y; q_custom\.z = \(q_value\)\.z; \}/);
  assert.match(flat(r.code), /hit\.custom\.xyz/);
  const a = new THREE.Sprite(material), b = new THREE.Sprite(material);
  a.userData = { turn: 0.7, tint: new THREE.Color(0.25, 0.5, 0.75) };
  b.userData = { turn: -0.2, tint: new THREE.Color(1, 0, 0) };
  const of = (s: THREE.Sprite) => { const p = f.params({ ...frame, material, object: s }); return [p[0], p[4], p[5], p[6]]; };
  assert.deepEqual(of(a), [0.7, 0.25, 0.5, 0.75]);
  assert.deepEqual(of(b), [-0.2, 1, 0, 0]);
  assert.deepEqual(of(a), [0.7, 0.25, 0.5, 0.75], "each object's own, whichever was asked last");

  // range(): a value of each instance that three.js makes from the instance's index and a seed of the object. The
  // seed is an integer of 32 bits: carried as two halves, the index the engine's to give at the hit.
  const spread = sprite((m) => {
    m.positionNode = range(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1));
    m.colorNode = vec4(range(new THREE.Color(0x202020), new THREE.Color(0xffffff)).rgb, 1);
  });
  const g = compileNodeMaterial(spread, ON_MESH);
  assert.deepEqual(g.used, ["colorNode", "positionNode"]);
  assert.deepEqual(g.dropped, []);
  assert.match(flat(g.code), /\( object_copy_index\(hit\) \* 4u \) \+ \( \(u32\(\(hit\.custom\.xy\)\.x\) \| \(u32\(\(hit\.custom\.xy\)\.y\) << 16u\)\) \^ \d+u \)/);
  const spreadCode = flat(g.particle!.code);
  assert.match(spreadCode, /\( threert_i\.index \* 4u \) \+ \( \(u32\(\(threert_p\[0\]\.xy\)\.x\) \| \(u32\(\(threert_p\[0\]\.xy\)\.y\) << 16u\)\) \^ \d+u \)/);
  assert.match(spreadCode, /q_custom\.x = f32\(\(q_value\) & 0xffffu\); q_custom\.y = f32\(\(q_value\) >> 16u\);/);
  assert.match(g.particle!.helpers, new RegExp(`fn ${g.particle!.name}_\\w+ \\( seed : u32 \\) -> f32`), "three.js's hash is a helper, named as the function's own");
  // A mesh's quad is its geometry's extent in x and y, about the geometry's own origin.
  assert.match(spreadCode, /\{ q_rect = threert_p\[1\]; \}/);
  const bar = new THREE.PlaneGeometry(0.75, 0.25);
  bar.translate(0.375, 0, 0);
  const mesh = new THREE.Mesh(bar, spread), other = new THREE.Mesh(bar, spread);
  const seedOf = (o: THREE.Object3D) => { const v = Math.imul(o.id, 0x9e3779b9) >>> 0; return [v & 0xffff, v >>> 16]; };
  const pm = g.particle!.params({ ...frame, material: spread, object: mesh });
  assert.deepEqual(pm.slice(0, 2), seedOf(mesh));
  assert.deepEqual(pm.slice(4, 8), [0, -0.125, 0.75, 0.125]);
  assert.deepEqual(g.particle!.params({ ...frame, material: spread, object: other }).slice(0, 2), seedOf(other));

  // An instanced attribute by its name in the geometry (a mesh's): a row of the particles' data, carried the same.
  const named = sprite((m) => { m.positionNode = attribute("offset", "vec3"); m.colorNode = vec4(attribute("tint", "vec3"), 1); });
  const n = compileNodeMaterial(named, { particles: { center: false, rect: true }, instanced: { offset: 3, tint: 3 } });
  assert.deepEqual(n.used, ["colorNode", "positionNode"]);
  assert.equal(n.particle!.rows, 2);
  const strip = new THREE.InstancedBufferGeometry().copy(new THREE.PlaneGeometry(1, 1) as unknown as THREE.InstancedBufferGeometry);
  strip.setAttribute("offset", new THREE.InstancedBufferAttribute(new Float32Array([1, 2, 3, 4, 5, 6]), 3));
  strip.setAttribute("tint", new THREE.InstancedBufferAttribute(new Float32Array([0.5, 0.25, 0, 1, 1, 0]), 3));
  assert.deepEqual(Array.from(n.particle!.data(new THREE.Mesh(strip, named), 2)), [1, 2, 3, 0, 0.5, 0.25, 0, 0, 4, 5, 6, 0, 1, 1, 0, 0]);

  // More than a particle's four custom floats: the slot that asked for the fifth is dropped.
  const many = compileNodeMaterial(sprite((m) => {
    m.colorNode = vec4(v3(userData("tint", "color")), 1);
    m.opacityNode = f1(userData("a", "float")).mul(f1(userData("b", "float")));
  }), ON_SPRITE);
  assert.deepEqual(many.used, ["colorNode"]);
  assert.match(many.dropped.find((d) => d.slot === "opacityNode")!.needs[0]!, /more than four floats of each instance's and the object's values at a hit/);
});

const ON_POINT_SPRITE: NodeMaterialContext = { particles: { center: false, rect: false, points: true } };
const points = (set: (m: THREE.PointsNodeMaterial) => void, parameters: THREE.PointsNodeMaterialParameters = {}) => { const m = new THREE.PointsNodeMaterial(parameters); set(m); return m; };
/** A renderer as a point's size asks of one: its size in three.js's logical units. */
const sized = (width: number, height: number) => ({ getSize: (v: THREE.Vector2) => v.set(width, height) });

test("a points node material's quads have a size in pixels: sizeNode or `size`, attenuated as three.js has it, turned before they are sized", () => {
  const places = new THREE.InstancedBufferAttribute(new Float32Array([1, 2, 3, 4, 5, 6]), 3);
  const material = points((m) => {
    m.positionNode = instancedBufferAttribute(places);
    m.sizeNode = float(instanceIndex).add(4);
    m.scaleNode = vec2(1.5, 0.5);
    m.rotationNode = uniform(0.4);
    m.colorNode = vec4(1, 0, 0, 1);
  });
  const r = compileNodeMaterial(material, ON_POINT_SPRITE);
  assert.deepEqual(r.used, ["colorNode", "positionNode", "scaleNode", "rotationNode", "sizeNode"]);
  assert.deepEqual(r.dropped, []);
  const f = r.particle!;
  const code = flat(f.code);
  assert.match(code, /\{ q_pixels = vec2<f32>\( \( f32\( threert_i\.index \) \+ 4\.0 \) \); \}/);
  assert.match(code, /\{ q_turn = threert_p\[0\]\.x; \} \{ q_pixels = [^}]*\} \{ q_screen = threert_p\[0\]\.yz; \} \{ q_lens = threert_p\[1\]\.xyz; \}/);
  assert.doesNotMatch(code, /\{ q_center =/, "three.js does not read a point's centre");
  // Pixels over half the screen: what the point spans of the view; over the projection: in the world, a unit of depth
  // away. Attenuated they are times half the screen's height over the depth, so the depth is not in it (a
  // perspective's: an orthographic camera attenuates nothing, and its sizes do not grow with the depth).
  assert.match(code, /var q_size: vec2<f32> = q_pixels \* q_scale \* select\(1\.0, mix\(1\.0, q_screen\.y, q_lens\.z\), true\) \/ \(q_screen \* q_lens\.xy\); if \(!\(true\) && q_lens\.z > 0\.5\) \{/);
  // Turned, then sized along the view's right and up; the quad a unit about the point.
  assert.match(code, /let q_x = q_right \* \(q_size\.x \* q_cos\) \+ i\.up \* \(q_size\.y \* q_sin\); let q_y = i\.up \* \(q_size\.y \* q_cos\) - q_right \* \(q_size\.x \* q_sin\); let q_held = 0\.5 \* \(q_rect\.xy \+ q_rect\.zw\) - \(q_center - vec2<f32>\(0\.5\)\); let q_half = 0\.5 \* \(q_rect\.zw - q_rect\.xy\);/);

  // The screen is the renderer's size in three.js's logical units, whatever is traced; the lens the camera's.
  const camera = new THREE.PerspectiveCamera(60, 2, 0.1, 100);
  const s = new THREE.Sprite(material);
  const p = f.params({ ...frame, camera, renderer: sized(640, 320), material, object: s });
  assert.deepEqual(p.slice(0, 3), [0.4, 320, 160]);
  assert.deepEqual(p.slice(4, 7), [camera.projectionMatrix.elements[0], camera.projectionMatrix.elements[5], 1]);
  // (So an attenuated size of 1 spans the tangent of half the view's angle, across and up, at any depth.)
  const spans = [1 * p[2]! / (p[1]! * p[4]!), 1 * p[2]! / (p[2]! * p[5]!)];
  assert.ok(Math.abs(spans[0]! - Math.tan(Math.PI / 6)) < 1e-6 && Math.abs(spans[1]! - Math.tan(Math.PI / 6)) < 1e-6);
  const ortho = new THREE.OrthographicCamera(-4, 4, 2, -2, 0.1, 100);
  assert.deepEqual(f.params({ ...frame, camera: ortho, renderer: sized(640, 320), material, object: s }).slice(4, 7), [0.25, 0.5, 0]);

  // Without a sizeNode the material's `size`; without a rotationNode no turn (a point's material has no `rotation`
  // three.js reads); not attenuated: the size is one on screen, so it grows with the depth under a perspective.
  const plain = points((m) => { m.colorNode = vec4(0, 1, 0, 1); m.rotation = 0.9; }, { size: 26, sizeAttenuation: false });
  const q = compileNodeMaterial(plain, ON_POINT_SPRITE);
  assert.deepEqual(q.used, ["colorNode"]);
  assert.equal(q.particle!.own, true, "a point is not a plain sprite's quad: its function is its own");
  const plainCode = flat(q.particle!.code);
  assert.match(plainCode, /\{ q_pixels = vec2<f32>\( threert_p\[0\]\.x \); \} \{ q_screen = threert_p\[0\]\.yz; \}/);
  assert.doesNotMatch(plainCode, /\{ q_turn =/);
  assert.match(plainCode, /var q_size: vec2<f32> = q_pixels \* q_scale \* select\(1\.0, mix\(1\.0, q_screen\.y, q_lens\.z\), false\) \/ \(q_screen \* q_lens\.xy\); if \(!\(false\) && q_lens\.z > 0\.5\) \{ q_size \*= dot\(q_at - i\.cam, i\.fwd\); \}/);
  assert.equal(q.particle!.params({ ...frame, camera, renderer: sized(640, 320), material: plain, object: s })[0], 26);
  plain.size = 12;
  assert.equal(q.particle!.params({ ...frame, camera, renderer: sized(640, 320), material: plain, object: s })[0], 12);

  // On a mesh the quad is the geometry's extent, in units of the point's size.
  const wide = compileNodeMaterial(plain, { particles: { center: false, rect: true, points: true } });
  assert.match(flat(wide.particle!.code), /\{ q_rect = threert_p\[2\]; \}/);
  const bar = new THREE.PlaneGeometry(3, 1);
  bar.translate(1.5, 0, 0);
  assert.deepEqual(wide.particle!.params({ ...frame, camera, renderer: sized(640, 320), material: plain, object: new THREE.Mesh(bar, plain) }).slice(8, 12), [0, -0.5, 3, 0.5]);
});

test("on a THREE.Points a quad is a vertex: where it is and every attribute a row of its data, those drawn the geometry's drawRange", () => {
  const ON_POINTS: NodeMaterialContext = { particles: { center: false, rect: false, points: true, vertices: true }, instanced: { position: 3, color: 3, scale: 1, drift: 3 } };
  const material = points((m) => {
    m.colorNode = positionLocal.mul(3);
    m.sizeNode = attribute("scale", "float").mul(4);
  }, { vertexColors: true });
  const r = compileNodeMaterial(material, ON_POINTS);
  assert.deepEqual(r.used, ["colorNode", "sizeNode"]);
  assert.deepEqual(r.dropped, []);
  const code = flat(r.particle!.code);
  // Without a positionNode a point is where its vertex is; an attribute of one float shares the row.
  assert.match(code, /\{ q_position = pdata\(threert_i, 0u\)\.xyz; \} \{ q_pixels = vec2<f32>\( \( pdata\(threert_i, 0u\)\.w \* 4\.0 \) \); \}/);
  assert.match(code, /\{ q_drawn = threert_p\[0\]\.zw; \}/);
  assert.match(code, /o\.visible = f32\(i\.index\) >= q_drawn\.x && f32\(i\.index\) < q_drawn\.y; o\.custom = q_custom; $/);
  // The surface: a point is one vertex, so its place is the same all over its quad (the particle's centre, taken
  // back to the object's space); with `vertexColors` what it shows is times the point's colour, which the particle
  // function carries (a mesh's vertex colours are the engine's to multiply by).
  assert.match(flat(r.code), new RegExp(`o\\.emissive = \\(vec4<f32>\\( \\( ${r.name}_point_place\\(hit\\) \\* vec3<f32>\\( 3\\.0 \\) \\), 1\\.0 \\)\\)\\.rgb \\* base\\.emissive;`));
  assert.match(r.helpers, new RegExp(`fn ${r.name}_point_place \\( i : MatIn \\) -> vec3<f32> \\{ return object_local_point\\( i, i\\.op \\); \\}`));
  assert.match(flat(r.code), /\{ \/\/ vertexColors o\.emissive = o\.emissive \* \(hit\.custom\.xyz\)\.rgb; o\.base = o\.base \* \(hit\.custom\.xyz\)\.rgb; \}/);
  assert.match(code, /\{ let q_value = pdata\(threert_i, 1u\)\.xyz; q_custom\.x = \(q_value\)\.x; q_custom\.y = \(q_value\)\.y; q_custom\.z = \(q_value\)\.z; \}/);

  // The rows of an object: its geometry's attributes by name, a particle the vertex its entry of the index is; the
  // points drawn are the object's parameters.
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 2, 3, 4, 5, 6]), 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), 3));
  geometry.setAttribute("scale", new THREE.BufferAttribute(new Float32Array([7, 8, 9]), 1));
  const cloud = new THREE.Points(geometry, material);
  assert.equal(r.particle!.rows, 2);
  assert.deepEqual(Array.from(r.particle!.data(cloud, 3)), [0, 0, 0, 7, 1, 0, 0, 0, 1, 2, 3, 8, 0, 1, 0, 0, 4, 5, 6, 9, 0, 0, 1, 0]);
  assert.deepEqual(Array.from(r.particle!.data(cloud, 2, (k) => [2, 0][k]!)), [4, 5, 6, 9, 0, 0, 1, 0, 0, 0, 0, 7, 1, 0, 0, 0]);
  const of = () => r.particle!.params({ ...frame, renderer: sized(640, 320), material, object: cloud }).slice(2, 4);
  assert.deepEqual(of(), [0, 3]);
  geometry.setDrawRange(1, 1);
  assert.deepEqual(of(), [1, 2]);

  // A positionNode reads the vertex's own place; a colour of four floats carries its alpha to the opacity.
  const moved = points((m) => { m.positionNode = positionLocal.add(attribute("drift", "vec3")); m.colorNode = vec4(1, 1, 1, 1); }, { vertexColors: true });
  const g = compileNodeMaterial(moved, { ...ON_POINTS, instanced: { ...ON_POINTS.instanced, color: 4 } });
  assert.deepEqual(g.dropped, []);
  assert.match(flat(g.particle!.code), /\{ q_position = \( pdata\(threert_i, 0u\)\.xyz \+ pdata\(threert_i, 1u\)\.xyz \); \}/);
  assert.match(flat(g.code), /o\.opacity = o\.opacity \* \(hit\.custom\)\.a; \}/);
  // (On a sprite a corner's place is still not a particle function's.)
  assert.match(compileNodeMaterial(moved, ON_POINT_SPRITE).dropped[0]!.needs[0]!, /positionLocal \(a value of each corner/);
});

test("the renderer draws an object of a sprite node material as quads: a particle system of its own, parameters and data in place", () => {
  const calls: { op: string; args: unknown[] }[] = [];
  const engine = new Proxy({}, { get: (_t, op) => (op === "then" ? undefined : (...args: unknown[]) => { calls.push({ op: String(op), args }); }) }) as unknown as PathEngine;
  const renderer = new PathTracedRenderer({ engine, nodeMaterials: compileNodeMaterial });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const objects = () => calls.filter((c) => c.op === "object" && (c.args[1] as ObjectDesc).kind === "particles").map((c) => ({ id: c.args[0] as number, desc: c.args[1] as Extract<ObjectDesc, { kind: "particles" }> }));

  const places = new THREE.InstancedBufferAttribute(new Float32Array(40 * 3).map((_, k) => k), 3);
  const turn = uniform(0.6);
  const ringMaterial = sprite((m) => { m.positionNode = instancedBufferAttribute(places); m.rotationNode = turn.add(float(instanceIndex)); m.colorNode = vec4(1, 0.5, 0, 1); });
  const ring = new THREE.Sprite(ringMaterial);
  ring.count = 40;
  scene.add(ring);
  renderer.render(scene, camera);
  const functions = calls.filter((c) => c.op === "particleFunction");
  assert.equal(functions.length, 1);
  assert.match(String(functions[0]!.args[0]), /^tslp_[0-9a-f]{8}$/);
  assert.ok(String(functions[0]!.args[1]).startsWith(`fn pf_${String(functions[0]!.args[0])}(i: PIn, p: array<vec4<f32>, 8>) -> POut {\n    var o = POut(i.pivot, vec3<f32>(0.0), vec3<f32>(0.0), false, vec4<f32>(0.0));\n    let threert_i = i;`));
  assert.ok(String(functions[0]!.args[1]).endsWith("    o.custom = q_custom;\n    return o;\n}\n"));
  const made = objects();
  assert.equal(made.length, 1);
  assert.ok(made[0]!.desc.count === 40 && made[0]!.desc.castShadow === false && made[0]!.desc.emitter.id === functions[0]!.args[0]);
  assert.equal(made[0]!.desc.emitter.params[0], 0.6);
  const data = calls.filter((c) => c.op === "particleData");
  assert.ok(data.length === 1 && data[0]!.args[0] === made[0]!.id && data[0]!.args[1] === 1);
  assert.deepEqual(Array.from(data[0]!.args[2] as Float32Array).slice(0, 8), [0, 1, 2, 0, 3, 4, 5, 0]);
  assert.equal((data[0]!.args[2] as Float32Array).length, 40 * 4);
  assert.deepEqual(renderer.getNodeMaterialReport(ringMaterial)!.used, ["colorNode", "positionNode", "rotationNode"]);
  assert.equal(renderer.info.render.triangles, 80);

  // Nothing changed: nothing sent. A uniform: the object again with its parameters alone (in place in the engine).
  calls.length = 0;
  renderer.render(scene, camera);
  assert.deepEqual(calls.filter((c) => ["object", "particleData", "particleFunction", "material", "shader"].includes(c.op)), []);
  turn.value = 0.9;
  renderer.render(scene, camera);
  const again = objects();
  assert.ok(again.length === 1 && again[0]!.id === made[0]!.id && again[0]!.desc.emitter.params[0] === 0.9 && again[0]!.desc.count === 40);
  assert.deepEqual(calls.filter((c) => ["particleData", "particleFunction", "remove"].includes(c.op)), []);
  // An attribute: the particles' data alone.
  calls.length = 0;
  places.setXYZ(0, 9, 8, 7);
  places.needsUpdate = true;
  renderer.render(scene, camera);
  assert.deepEqual(calls.filter((c) => ["object", "particleData", "particleFunction"].includes(c.op)).map((c) => c.op), ["particleData"]);
  assert.deepEqual(Array.from(calls.find((c) => c.op === "particleData")!.args[2] as Float32Array).slice(0, 4), [9, 8, 7, 0]);

  // Sprites of one material whose nodes read the object: a system each, of the one function, each with its own
  // parameters. A sprite whose material's nodes place nothing and read nothing of it is a row of its material's system.
  calls.length = 0;
  const own = sprite((m) => { m.rotationNode = userData("turn", "float"); m.colorNode = vec4(0, 1, 0, 1); });
  const turned = [0.1, 0.2, 0.3].map((t) => { const s = new THREE.Sprite(own); s.userData.turn = t; scene.add(s); return s; });
  const batched = sprite((m) => { m.colorNode = vec4(0, 0, 1, 1); });
  scene.add(new THREE.Sprite(batched), new THREE.Sprite(batched));
  renderer.render(scene, camera);
  assert.deepEqual(calls.filter((c) => c.op === "particleFunction").map((c) => /^tslp_/.test(String(c.args[0])) ? "tslp" : c.args[0]), ["tslp", "three_sprite"]);
  const systems = objects();
  const ownFunction = calls.find((c) => c.op === "particleFunction")!.args[0];
  assert.deepEqual(systems.filter((o) => o.desc.emitter.id === ownFunction).map((o) => [o.desc.count, o.desc.emitter.params[0]]), [[1, 0.1], [1, 0.2], [1, 0.3]]);
  assert.equal(systems.filter((o) => o.desc.emitter.id === "three_sprite").length, 1, "the two plain ones: one system");
  calls.length = 0;
  turned[1]!.userData.turn = 0.25;
  renderer.render(scene, camera);
  assert.deepEqual(objects().map((o) => o.desc.emitter.params[0]), [0.25]);

  // A mesh and an instanced mesh of such a material are quads too: as many as three.js draws, the quad the
  // geometry's extent, shadows as the mesh says, and no instance's matrix sent (three.js's sprite does not read it).
  calls.length = 0;
  const spread = sprite((m) => { m.positionNode = range(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1)); m.colorNode = vec4(1, 1, 1, 1); });
  const bar = new THREE.PlaneGeometry(0.5, 0.25);
  const fountain = new THREE.Mesh(bar, spread);
  fountain.count = 300;
  fountain.castShadow = true;
  const bars = new THREE.InstancedMesh(bar, spread, 60);
  const strip = new THREE.InstancedBufferGeometry().copy(bar as unknown as THREE.InstancedBufferGeometry);
  strip.instanceCount = 7;
  const none = new THREE.Mesh(bar, spread);
  none.count = 0;
  scene.add(fountain, bars, new THREE.Mesh(strip, spread), none);
  renderer.render(scene, camera);
  const quads = objects();
  assert.deepEqual(quads.map((o) => [o.desc.count, o.desc.castShadow]), [[300, true], [60, false], [7, false]], "a count of none is none drawn");
  assert.deepEqual(quads[0]!.desc.emitter.params.slice(4, 8), [-0.25, -0.125, 0.25, 0.125]);
  assert.notDeepEqual(quads[0]!.desc.emitter.params.slice(0, 2), quads[1]!.desc.emitter.params.slice(0, 2), "each object's own seed");
  assert.equal(calls.filter((c) => c.op === "instances").length, 0);
  assert.equal(calls.filter((c) => c.op === "geometry" || c.op === "mesh").length, 0, "no mesh is made of the quad's geometry");
  // Its count changed: the system is made again with it.
  calls.length = 0;
  fountain.count = 200;
  none.count = 3;
  renderer.render(scene, camera);
  assert.deepEqual(objects().map((o) => o.desc.count).sort((a, b) => a - b), [3, 200]);

  // A sprite of a points node material is a system of its own though it is one quad and no node places it: its
  // size is in pixels, of the renderer's size as three.js has it (a size given later: the parameters alone).
  calls.length = 0;
  const dot = new THREE.Sprite(points((m) => { m.colorNode = vec4(1, 1, 0, 1); }, { size: 8 }));
  scene.add(dot);
  renderer.setSize(640, 360, false);
  renderer.render(scene, camera);
  const dots = objects().filter((o) => o.desc.count === 1);
  assert.equal(dots.length, 1);
  assert.match(String(dots[0]!.desc.emitter.id), /^tslp_/);
  assert.deepEqual(dots[0]!.desc.emitter.params.slice(0, 3), [8, 320, 180]);
  calls.length = 0;
  renderer.setSize(1280, 720, false);
  renderer.render(scene, camera);
  const resized = objects().filter((o) => o.id === dots[0]!.id);
  assert.deepEqual(resized.map((o) => o.desc.emitter.params.slice(0, 3)), [[8, 640, 360]]);
  assert.deepEqual(calls.filter((c) => ["particleData", "particleFunction", "remove"].includes(c.op)), []);

  // A THREE.Points of a points node material: a system of the material's own function where one of its nodes is
  // compiled, a particle each vertex and the geometry's attributes its rows; with no node it is read as a
  // PointsMaterial is (the engine's points function, its size the material's).
  calls.length = 0;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 2, 3]), 3));
  geometry.setAttribute("scale", new THREE.BufferAttribute(new Float32Array([5, 6]), 1));
  const cloudMaterial = points((m) => { m.sizeNode = attribute("scale", "float"); m.colorNode = vec4(1, 0, 0, 1); });
  const cloud = new THREE.Points(geometry, cloudMaterial);
  scene.add(cloud, new THREE.Points(geometry, points(() => {}, { size: 3 })));
  renderer.render(scene, camera);
  const clouds = objects().filter((o) => o.desc.count === 2);
  assert.deepEqual(clouds.map((o) => (/^tslp_/.test(o.desc.emitter.id) ? "tslp" : o.desc.emitter.id)), ["tslp", "three_points"]);
  assert.deepEqual(renderer.getNodeMaterialReport(cloudMaterial)!.used, ["colorNode", "sizeNode"]);
  const sent = calls.filter((c) => c.op === "particleData").map((c) => [c.args[0], c.args[1], Array.from(c.args[2] as Float32Array)]);
  assert.deepEqual(sent, [[clouds[0]!.id, 1, [0, 0, 0, 5, 1, 2, 3, 6]], [clouds[1]!.id, 1, [0, 0, 0, 0, 1, 2, 3, 0]]]);
  assert.deepEqual([clouds[0]!.desc.emitter.params.slice(2, 4), clouds[1]!.desc.emitter.params.slice(0, 2), clouds[1]!.desc.emitter.params.slice(8, 10)], [[0, 2], [3, 1], [0, 2]]);
  // Fewer drawn: each object again with its parameters alone.
  calls.length = 0;
  geometry.setDrawRange(1, 1);
  renderer.render(scene, camera);
  assert.deepEqual(objects().map((o) => [o.id, o.desc.emitter.params.slice(...(o.id === clouds[0]!.id ? [2, 4] : [8, 10]))]), [[clouds[0]!.id, [1, 2]], [clouds[1]!.id, [1, 2]]]);
  assert.deepEqual(calls.filter((c) => ["particleData", "particleFunction", "remove"].includes(c.op)), []);
});

test("a fat line of a Line2NodeMaterial is drawn by its properties: each end's colour over its half, and its nodes said once not to be compiled", async () => {
  const { LineSegments2 } = await import("three/examples/jsm/lines/webgpu/LineSegments2.js");
  const { LineSegmentsGeometry } = await import("three/examples/jsm/lines/LineSegmentsGeometry.js");
  const calls: { op: string; args: unknown[] }[] = [];
  const engine = new Proxy({}, { get: (_t, op) => (op === "then" ? undefined : (...args: unknown[]) => { calls.push({ op: String(op), args }); }) }) as unknown as PathEngine;
  const renderer = new NodeRenderer({ engine });
  renderer.setSize(800, 400, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 2, 0.1, 100);
  camera.position.set(0, 0, 5);
  const geometry = new LineSegmentsGeometry();
  geometry.setPositions([0, 0, 0, 1, 0, 0]);
  geometry.setColors([1, 0, 0, 0, 0, 1]);
  const material = new THREE.Line2NodeMaterial({ color: 0xffffff, linewidth: 4, vertexColors: true, dashed: true, dashSize: 0.3, gapSize: 0.1 });
  // (A `Line2NodeMaterial` names the dashes' scale `scale`.)
  (material as unknown as { scale: number }).scale = 2;
  scene.add(new LineSegments2(geometry, material));
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => { said.push(a.join(" ")); };
  try {
    renderer.render(scene, camera);
    assert.deepEqual(said, [], "a line material without nodes of its own says nothing");
    type System = Extract<ObjectDesc, { kind: "particles" }>;
    const system = calls.filter((c) => c.op === "object").map((c) => c.args[1] as ObjectDesc).find((o) => o.kind === "particles") as System;
    assert.ok(system.count === 1 && system.emitter.id === "three_lines");
    assert.deepEqual(system.emitter.params.slice(0, 3), [4, 1, 1]);
    const sent = () => calls.filter((c) => c.op === "material" && c.args[0] === system.material).map((c) => c.args[1] as MaterialDesc).at(-1)!;
    // Dashed, the colours each over its half (2), the dashes' size, gap, scale and offset.
    assert.ok(sent().unlit === true && sent().alphaTest === 0.5 && sent().shader?.id === "three_line_shape", JSON.stringify(sent()));
    assert.deepEqual(sent().shader!.params.slice(0, 7), [1, 2, 0.3, 0.1, 2, 0, 0]);
    assert.equal(calls.filter((c) => c.op === "shader").length, 1, "its nodes are not compiled: the lines' function alone");
    assert.match(flat(String(calls.find((c) => c.op === "shader")!.args[1])), /if \(m\.mp\[0\]\.y > 1\.5\) \{ q_c = select\(q_c1, q_c0, q_g < 0\.5\); \}/);
    // A node of its own: not compiled, and said once.
    material.colorNode = vec4(1, 0, 0, 1);
    material.needsUpdate = true;
    renderer.render(scene, camera);
    renderer.render(scene, camera);
    assert.equal(said.length, 1);
    assert.match(said[0]!, /colorNode of the line material .* is not compiled: a line is drawn by its material's properties \(color, linewidth, the dashes, vertexColors, opacity\)/);
    assert.equal(calls.filter((c) => c.op === "shader").length, 1);
  } finally {
    console.warn = warn;
  }
  renderer.dispose();
});

test("a thin line of a node material is drawn by its properties: a LineDashedNodeMaterial's dashes, and its nodes said once not to be compiled", () => {
  const calls: { op: string; args: unknown[] }[] = [];
  const engine = new Proxy({}, { get: (_t, op) => (op === "then" ? undefined : (...args: unknown[]) => { calls.push({ op: String(op), args }); }) }) as unknown as PathEngine;
  const renderer = new NodeRenderer({ engine });
  renderer.setSize(800, 400, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 2, 0.1, 100);
  camera.position.set(0, 0, 5);
  const geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 3, 0, 0, 3, 4, 0], 3));
  const material = new THREE.LineDashedNodeMaterial({ color: 0x00ff00, dashSize: 0.5, gapSize: 0.25, scale: 2 });
  material.dashOffset = 0.125;
  const line = new THREE.Line(geometry, material);
  line.computeLineDistances();
  scene.add(line);
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => { said.push(a.join(" ")); };
  try {
    renderer.render(scene, camera);
    assert.deepEqual(said, [], "a line material without nodes of its own says nothing");
    type System = Extract<ObjectDesc, { kind: "particles" }>;
    const system = calls.filter((c) => c.op === "object").map((c) => c.args[1] as ObjectDesc).find((o) => o.kind === "particles") as System;
    assert.ok(system.count === 2 && system.emitter.id === "three_lines");
    // A pixel wide, dashed, both segments drawn.
    assert.deepEqual(system.emitter.params.slice(0, 3), [1, 1, 2]);
    const sent = () => calls.filter((c) => c.op === "material" && c.args[0] === system.material).map((c) => c.args[1] as MaterialDesc).at(-1)!;
    // Its colour, lit by nothing; dashed, no colours of the geometry's, the dashes' size, gap, scale and offset.
    assert.ok(sent().unlit === true && sent().alphaTest === 0.5 && sent().shader?.id === "three_line_shape", JSON.stringify(sent()));
    assert.deepEqual(sent().color, [0, 1, 0]);
    assert.deepEqual(sent().shader!.params.slice(0, 7), [1, 0, 0.5, 0.25, 2, 0.125, 0]);
    assert.equal(calls.filter((c) => c.op === "shader").length, 1, "the lines' function alone");
    // A node of its own: not compiled, and said once. So for a `LineBasicNodeMaterial`.
    material.colorNode = vec4(1, 0, 0, 1);
    material.needsUpdate = true;
    const plain = new THREE.LineBasicNodeMaterial({ color: 0x0000ff });
    plain.opacityNode = float(0.5);
    scene.add(new THREE.LineSegments(geometry, plain));
    renderer.render(scene, camera);
    renderer.render(scene, camera);
    assert.equal(said.length, 2);
    assert.match(said[0]!, /colorNode of the line material .* is not compiled: a line is drawn by its material's properties \(color, the dashes, vertexColors, opacity\)/);
    assert.match(said[1]!, /opacityNode of the line material .* is not compiled/);
    assert.equal(calls.filter((c) => c.op === "shader").length, 1);
    const other = calls.filter((c) => c.op === "object").map((c) => c.args[1] as ObjectDesc).filter((o) => o.kind === "particles").at(-1) as System;
    const its = calls.filter((c) => c.op === "material" && c.args[0] === other.material).map((c) => c.args[1] as MaterialDesc).at(-1)!;
    assert.ok(other.count === 1 && its.unlit === true && its.shader?.id === "three_line_shape" && its.shader.params[0] === 0, JSON.stringify(its));
  } finally {
    console.warn = warn;
  }
  renderer.dispose();
});
