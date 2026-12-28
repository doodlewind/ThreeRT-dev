import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { BounceMaterials } from "../src/hybrid/tracing/bounce.ts";
import { compileNodeMaterial } from "../src/tsl.ts";

const { attribute, float, Fn, instanceIndex, ivec2, ivec3, modelScale, normalLocal, positionGeometry, positionLocal, spritesheetUV, texture, texture3D, uv,
  varying, vec2, vec3 } = TSL as any;
const geometry = new T.BoxGeometry();
const posed = geometry.clone();
posed.setAttribute("skinIndex", new T.Uint16BufferAttribute(new Uint16Array(24 * 4), 4));
posed.setAttribute("skinWeight", new T.Float32BufferAttribute(new Float32Array(24 * 4), 4));
const morphs = geometry.clone();
morphs.morphAttributes.position = [geometry.getAttribute("position").clone()];
const meshes = {
  plain: new T.Mesh(geometry),
  skinned: new T.SkinnedMesh(posed),
  morphed: new T.Mesh(morphs),
  instanced: new T.InstancedMesh(geometry, undefined, 2),
};
type Kind = keyof typeof meshes;

/** The programs of one material on each kind of mesh. */
function programs(slots: Record<string, unknown>) {
  const hits = new BounceMaterials({} as T.WebGPURenderer, { limits: { maxTextureArrayLayers: 256 } } as GPUDevice,
    () => assert.fail("unexpected upload"), "hardware", false, false);
  const material = Object.assign(new T.MeshPhysicalNodeMaterial(), slots);
  const of = (kind: Kind) => {
    const o = meshes[kind], entry = hits.compileMaterial(material, o.geometry, o instanceof T.InstancedMesh ? o.count : 1, o);
    assert.deepEqual([entry.failure, entry.fn?.dropped], [undefined, []]);
    assert.equal(hits.compileMaterial(material, o.geometry, 1, o), entry);
    return entry;
  };
  return { plain: of("plain"), skinned: of("skinned"), morphed: of("morphed"), instanced: of("instanced") };
}

test("meshes share the program of a material until it reads what differs between them", () => {
  const same = programs({ colorNode: vec3(uv(), 0.5) });
  assert.equal(new Set(Object.values(same)).size, 1);
  // A pose is not what the geometry has. The matrix of an instance is of no matter to it.
  for (const value of [positionGeometry, attribute("position", "vec3")]) {
    const rest = programs({ colorNode: value });
    assert.equal(rest.instanced, rest.plain);
    assert.equal(rest.morphed, rest.skinned);
    assert.match(rest.plain.fn!.code, /object_local_position\(hit\)/);
    assert.match(rest.skinned.fn!.code, /hitAttribute\(hit, 0u\)\.xyz/);
    assert.deepEqual(rest.skinned.fn!.attributes?.map(a => a.name), ["position"]);
  }
  assert.match(programs({ colorNode: normalLocal }).skinned.fn!.code, /hitAttribute\(hit, 0u\)\.xyz/);
  // And the other way around where the vertices were moved to.
  const place = programs({ colorNode: positionLocal });
  assert.equal(place.skinned, place.plain);
  assert.notEqual(place.instanced, place.plain);
  assert.match(programs({ colorNode: varying(normalLocal) }).skinned.fn!.code, /object_local_normal\(hit\)/);
});

test("a position that the material's own program moved is not that of the geometry", () => {
  const moved = programs({ colorNode: positionGeometry.add(normalLocal), positionNode: positionLocal.mul(2) });
  assert.deepEqual(moved.plain.fn!.attributes?.map(a => a.name), ["position"]);
  // The normals of instances which a program placed have the matrices in them.
  assert.deepEqual(moved.instanced.fn!.attributes?.map(a => a.name), ["position", "normal"]);
});

test("the matrix of the object is a value of each instanced mesh", () => {
  const { plain, instanced } = programs({ colorNode: modelScale });
  assert.ok(!plain.fn!.perObject && instanced.fn!.perObject);
  const values = [[2, 3, 4], [5, 6, 7]].map(([x, y, z]) => {
    const object = new T.InstancedMesh(geometry, undefined, 1);
    object.scale.set(x!, y!, z!);
    object.updateMatrixWorld();
    const p = instanced.fn!.params({ object, material: null, renderer: null, time: 0, camera: null, scene: null } as never);
    return [p[0], p[5], p[10]];
  });
  assert.deepEqual(values, [[2, 3, 4], [5, 6, 7]]);
});

const image = new T.DataTexture(new Uint8Array(16 * 16 * 4), 16, 16);
image.minFilter = image.magFilter = T.LinearFilter;
const compile = (slots: Record<string, unknown>, particles?: { center: boolean; rect: boolean }) => {
  const surface = compileNodeMaterial(Object.assign(new T.MeshBasicNodeMaterial(), slots), {
    particles,
    hybrid: {
      extraParameters: true, extraResources: true, surfaceFootprint: true,
      attribute: name => ({ name, size: name === "position" ? 3 : 2, instanced: name === "shift" }),
    },
  });
  assert.deepEqual(surface.dropped, []);
  return surface;
};

test("a read has its offset in texels of the level that it reads", () => {
  const { code, vertex } = compile({
    colorNode: texture(image, uv()).level(2).offset(ivec2(3, 1)).rgb,
    positionNode: positionLocal.mul(texture(image, uv()).level(0).offset(ivec2(2, 1)).x),
  });
  assert.match(code, /\+ vec2f\(vec2<i32>\( 3, 1 \)\) \/ vec2f\(mapSize\(m\.mt\[0\]\.x, u32\(f32\(2\.0\)\)\)\)/);
  assert.match(vertex!.code, /textureSampleLevel\( vertexMap0, vertexSampler0, [^;]*, vec2<i32>\( 2, 1 \) \)/);
  const field = compile({ colorNode: texture3D(new T.Data3DTexture(new Uint8Array(32), 2, 2, 2), vec3(uv(), 0)).offset(ivec3(1, 0, 0)).rgb });
  assert.match(field.code, /sampleField\([^;]*vec3f\(vec3<i32>\( 1, 0, 0 \)\) \/ vec3f\(fieldSize\(/);
});

test("a cutout gets the levels of its textures, and no derivatives", () => {
  const programOf = (slots: Record<string, unknown>, visibilityOnly = false) => {
    const hits = new BounceMaterials({} as T.WebGPURenderer, { limits: { maxTextureArrayLayers: 256 } } as GPUDevice,
      () => assert.fail("unexpected upload"), "hardware", false, visibilityOnly);
    return hits.compileMaterial(Object.assign(new T.MeshBasicNodeMaterial(), slots) as never, geometry, 1, meshes.plain).fn!;
  };
  const read = texture(image, uv()), level = /msample_grad\([^;]*uvPixel\[0\]/g;
  for (const slots of [{ alphaTest: 0.5 }, { transparent: true }, { blending: T.CustomBlending }]) {
    const { code, dropped } = programOf({ ...slots, colorNode: read });
    assert.match(code, level);
    assert.deepEqual(dropped, []);
    // Its own opacity as well.
    assert.equal(programOf({ ...slots, colorNode: read.rgb, opacityNode: texture(image, uv().mul(2)).a }).code.match(level)?.length, 2);
    // Rays that only ask what is in the way have no pixel.
    assert.doesNotMatch(programOf({ ...slots, colorNode: read }, true).code, level);
    assert.equal(programOf({ ...slots, colorNode: TSL.fwidth(uv().x) }), undefined);
  }
});

test("gradients say which level a read has, and a bias comes on top of the surface's own", () => {
  const read = texture(image, uv());
  const given = compile({ colorNode: read.grad(vec2(0.5, 0), vec2(0, 0.25)).rgb });
  assert.match(given.code, /msample_grad\([^;]*mat2x2f\(/);
  assert.deepEqual(given.approximations, []);
  // Without any of them the read has what the pixel covers, also through a varying.
  for (const p of [uv().mul(4), varying(uv())]) {
    const { code, approximations } = compile({ colorNode: texture(image, p).rgb });
    assert.match(code, /msample_grad\([^;]*uvPixel\[0\][^;]*uvPixel\[1\]/);
    assert.deepEqual(approximations, []);
  }
  const local = (change: boolean) => Fn(() => {
    const p = uv().mul(4).toVar();
    if (change) p.x.addAssign(0.5);
    return texture(image, p).bias(1).rgb;
  })();
  for (const colorNode of [read.bias(1).rgb, read.blur(float(0.5)).rgb, local(false)]) {
    const { code, approximations } = compile({ colorNode });
    assert.match(code, /msample_grad\([^]*rtAttributeDelta\(/);
    assert.deepEqual(approximations, ["surface derivatives use a projected surface footprint"]);
  }
  // Coordinates that change on the way have no such estimate, and the color stays.
  // The other coordinates have it as well, and what a function makes of them, or a value of each instance.
  const sheet = (p: unknown) => texture(image, spritesheetUV(vec2(2, 2), p, float(instanceIndex))).rgb;
  assert.match(compile({ colorNode: texture(image, uv(2)).rgb }).code, /msample_grad\([^;]*attributePixel\(hit,0u\)\[0\][^;]*attributePixel\(hit,0u\)\[1\]/);
  assert.match(compile({ colorNode: texture(image, uv().add(attribute("shift", "vec2"))).rgb }).code, /msample_grad\([^;]*uvPixel\[0\]/);
  assert.match(compile({ colorNode: sheet(uv(1)) }).code, /msample_grad\([^;]*attributePixel\(/);
  // So do particles, but not for a place on their quad.
  const quad = { center: true, rect: true };
  assert.match(compile({ colorNode: sheet(uv()) }, quad).code, /msample_grad\([^;]*uvPixel\[0\]/);
  assert.doesNotMatch(compile({ colorNode: texture(image, positionLocal.xy).rgb }, quad).code, /msample_grad/);
  const changed = compile({ colorNode: local(true) });
  assert.match(changed.code, /msample_level\([^;]*f32\(1\.0\)\)/);
  assert.deepEqual(changed.approximations, ["the bias of a texture read is taken as its level"]);
});
