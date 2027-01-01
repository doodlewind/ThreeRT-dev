// Common to visibility-only node cutouts and fully shaded secondary hits.
import { particleHit, particleUV, readParticle } from "../../passes/prepare/particles.ts";
import { hitAt, hitFlags, hitIn, HitVectors, materialAt, materialIn, MaterialVectors, moreAt, particleIn, particleStrideShift } from "./layout.ts";
import { physicalSurface, physicalTypes } from "./physical.ts";
import { surfaceTriangleWGSL } from "./clusters.ts";
import { footprintWGSL } from "./footprint.ts";

// Read the actual WebGPU storage bindings, including changes made by
// renderer.compute(). The program knows the memory layout of an element.
export function storageWGSL(count:number) {
  const indices=Array.from({length:count},(_,i)=>i);
  return /* wgsl */ `
${indices.map(i=>`@group(0) var<storage,read> rtWords${i}: array<u32>;`).join("\n")}
fn rtStorage(m: Material, k: u32, index: u32, stride: u32, offset: u32, size: u32) -> vec4u {
  var value = vec4u(0);
  ${count ? `switch u32(properties[u32(m.spill.w)].mp[${moreAt.buffers / 4}u+(k>>2u)][k&3u]) {
    ${indices.map(i=>`case ${i}u: {
      if (index < arrayLength(&rtWords${i}) / stride) {
        for (var j=0u; j<size; j++) { value[j]=rtWords${i}[index*stride+offset+j]; }
      }
    }`).join("\n")}
    default: {}
  }` : ""}
  return value;
}
`;
}
// Specialize the shared surface only on map roles the shader can read.
// A negative base slot is a shadow-only texture. IDs and transforms remain
// runtime data. A shared metallic/roughness map has identical UVs and LOD.
const colorMap = 1, emissionMap = 2, roughMap = 4, metalMap = 8, distinctMaps = 16;
const normalMap = 32, coatMap = 64, coatRoughMap = 128;
export function surfaceMapMask(row: Float32Array, props: Float32Array) {
  const rough = row[hitAt.roughnessMap], metal = row[hitAt.metalnessMap];
  return (row[hitAt.map] > 0 ? colorMap : 0) | (row[hitAt.emissiveMap] > 0 ? emissionMap : 0) |
    (rough > 0 ? roughMap : 0) | (metal > 0 ? metalMap : 0) | (rough !== metal ? distinctMaps : 0) |
    (props[materialAt.normalMap] > 0 ? normalMap : 0) |
    (props[materialAt.clearcoatMap] > 0 ? coatMap : 0) | (props[materialAt.clearcoatRoughnessMap] > 0 ? coatRoughMap : 0);
}

const row = hitIn("row"), particle = particleIn("row"), m = materialIn("m");
export const inputsWGSL = (
  helpers: string, uv: boolean, physicalFlags: number, extra: boolean, particles: boolean, maps: number, fades = false,
  channels = false, sides = channels, tints = false, clusters = false
) => /* wgsl */ `
@group(0) var<storage, read> triangles: array<vec4u>;
${surfaceTriangleWGSL(clusters)}

fn rtArrayElement(m: Material, k: u32) -> vec4f {
  if (k < 8u) { return m.mp[k]; }
  return properties[u32(m.spill.x)+(k >> 3u)-1u].mp[k & 7u];
}

// TSL's UV convention flips the V axis at the engine boundary. The bound
// Three.js views already perform sRGB decoding on color textures.
fn rtMapId(m: Material, slot: u32) -> f32 {
  if (slot < 8u) { return m.mt[slot / 4u][slot % 4u]; }
  return properties[u32(m.spill.w)].mp[(slot-8u)/4u][slot%4u];
}
fn msample(m: Material, hit: MatIn, slot: u32, coords: vec2f, density: f32) -> vec4f {
  return mapLevel(rtMapId(m,slot), vec2f(coords.x, 1.0-coords.y), false, 0.0);
}
fn msample_color(m: Material, hit: MatIn, slot: u32, coords: vec2f, density: f32) -> vec4f {
  return msample(m, hit, slot, coords, density);
}
fn msample_level(m: Material, hit: MatIn, slot: u32, coords: vec2f, level: f32) -> vec4f {
  return mapLevel(rtMapId(m,slot), vec2f(coords.x,1.0-coords.y), false, level);
}
fn msample_grad(m: Material, slot: u32, coords: vec2f, pixel: mat2x2f) -> vec4f {
  return mapGrad(rtMapId(m,slot), vec2f(coords.x,1.0-coords.y), false, pixel, vec2f(0));
}
fn msample_cube(m: Material, slot: u32, direction: vec3f, level: f32) -> vec4f {
  return cubeAt(rtMapId(m,slot), direction, level);
}
${extra ? "fn hitAttribute(i: MatIn, k: u32) -> vec4f { return readAttribute(i.object,i.tri,i.bary,i.inst,k); }" : "fn hitAttribute(i: MatIn, k: u32) -> vec4f { return vec4f(0); }"}
${sides ? "fn attributePixel(i: MatIn, k: u32) -> mat2x2f { return columnPixel(i.object,i.tri,k); }\n" : ""}// Vertex color is independent of explicitly declared attribute columns.
fn vertex_color(i: MatIn) -> vec3f { return i.custom.xyz; }
// Per-invocation, updated at each committed hit. Reuse both transforms
// already supplied by the hardware instead of uploading another object table.
var<private> rayModel: mat4x3f;
var<private> rayFront: bool;
var<private> rayInverse: mat4x3f;
// The mesh's own normal between the vertices, before it is turned to the ray (unpack() has it 511 long).
var<private> rayNormal: vec3f;${tints ? `
// The color of the instance or the object of a batch, with its opacity.
var<private> rayTint: vec4f;` : ""}
// Decals and coverage read other surfaces in between.
struct HitState { model: mat4x3f, inverse: mat4x3f, normal: vec3f, front: bool, pixel: mat2x3f, uv: mat2x2f${sides ? ", sides: mat2x3f, face: vec3f" : ""}${tints ? ", tint: vec4f" : ""} }
fn hitState() -> HitState { return HitState(rayModel,rayInverse,rayNormal,rayFront,rayPixel,uvPixel${sides ? ",uvSides,uvNormal" : ""}${tints ? ",rayTint" : ""}); }
fn restoreHit(s: HitState) {
  rayModel = s.model;
  rayInverse = s.inverse;
  rayNormal = s.normal;
  rayFront = s.front;
  rayPixel = s.pixel;
  uvPixel = s.uv;${sides ? `
  uvSides = s.sides;
  uvNormal = s.face;` : ""}${tints ? `
  rayTint = s.tint;` : ""}
}
fn object_local_position(i: MatIn) -> vec3f { return rayInverse * vec4f(i.wp,1); }
fn object_local_normal(i: MatIn) -> vec3f { return rayNormal / 511.0; }
fn affine(x: mat4x3f) -> mat4x4f {
  return mat4x4f(vec4f(x[0],0), vec4f(x[1],0), vec4f(x[2],0), vec4f(x[3],1));
}
fn object_matrix(i: MatIn) -> mat4x4f { return affine(rayModel); }
fn object_matrix_inverse(i: MatIn) -> mat4x4f { return affine(rayInverse); }
fn object_normal_matrix(i: MatIn) -> mat3x3f {
  return transpose(mat3x3f(rayInverse[0],rayInverse[1],rayInverse[2]));
}
// The resident switch may keep a dormant particle case for a later frame.
${particleHit}
${particles ? particleUV : ""}
${footprintWGSL}
${helpers}

fn unpack(packed: u32) -> vec3f {
  return vec3f((vec3u(packed) >> vec3u(0,10,20)) & vec3u(1023)) - vec3f(511);
}

// A normal for the side of a triangle that a ray sees. "face" is the triangle's own: near an outline a shading normal can
// point away from the ray, as it does in front of the camera.
fn turned(normal: vec3f, face: vec3f, d: vec3f) -> vec3f {
  let l = dot(normal,normal);
  return select(-d, faceForward(normal * inverseSqrt(max(l,1e-18)), d, face), l > 1e-18 && l < 1e30);
}
fn oriented(face: vec3f, d: vec3f) -> vec3f { return turned(face, face, d); }
fn flatShaded(row: MaterialRow) -> bool { return ${row.flatShading} > 0.5 && ${row.transmission} >= 0.0; }
fn fromBehind(i: MatIn) -> bool { return dot(object_normal_matrix(i)*rayNormal, i.n) < 0.0; }
// The normal of a map in tangent space. From behind, Three.js turns the frame of a smooth surface and the scale of a flat one.
fn mappedNormal(i: MatIn, row: MaterialRow, tn: vec3f) -> vec3f {
  let xy = tn.xy * select(1.0,-1.0,flatShaded(row) && fromBehind(i));
  return unitOr(i.t*xy.x + i.b*xy.y + i.n*tn.z, i.n);
}

${physicalTypes}
struct HitMaterial { value: MatOut, coat: vec2f, localEnv: vec4f, fx: PhysicalHit }
fn standardSurface(i: MatIn, row: MaterialRow, m: Material) -> HitMaterial {
  let coords = vec2f(i.uv.x, 1.0-i.uv.y);
  let color = ${maps & colorMap ? `mapAt(${row.map}, coords, true)` : "vec4f(1)"};
  let emissive = ${maps & emissionMap ? `mapAt(${row.emissiveMap}, coords, true)` : "vec4f(1)"};
  ${maps & roughMap ? `let rg = mapAt(${row.roughnessMap}, coords, true);` : ""}
  let rough = ${row.roughness}${maps & roughMap ? " * rg.g" : ""};
  let metal = ${row.metalness}${maps & metalMap ? (maps & distinctMaps ? ` * mapAt(${row.metalnessMap}, coords, true).b` : " * rg.b") : ""};
  var normal = i.n;
  ${maps & normalMap ? `if (${m.normalMap} > 0.0 && !isMarked(${row.corners})) {
    let tn = 2.0 * mapAt(${m.normalMap}, coords, true).rgb - 1.0;
    normal = select(mappedNormal(i, row, tn * vec3f(${m.normalScale},1.0)),
      unitOr(object_normal_matrix(i)*tn * select(1.0,-1.0,fromBehind(i)), i.n), ${m.objectSpaceNormalMap} > 0.0);
  }` : ""}
  var base = MatOut(${row.color} * color.rgb, rough, metal, ${m.specularIntensity}, false,
    ${row.emissive} * select(emissive.rgb, color.rgb, ${row.unlit} > 0.5), normal, color.a);
  ${physicalSurface(physicalFlags, fades)}
  var coat = ${MaterialVectors.part("clearcoat", "clearcoatRoughness").of("m")};
  ${maps & coatMap ? `if (${m.clearcoatMap} > 0.0) { coat.x *= mapAt(${m.clearcoatMap},coords,true).r; }` : ""}
  ${maps & coatRoughMap ? `if (${m.clearcoatRoughnessMap} > 0.0) { coat.y *= mapAt(${m.clearcoatRoughnessMap},coords,true).g; }` : ""}
  return HitMaterial(base, saturate(coat), vec4f(0), fx);
}
struct ShadedHit { input: MatIn, row: MaterialRow, uv: vec2f }

fn readSurface(hit: ResolvedHit, b: vec2f, p: vec3f, d: vec3f, depth: u32) -> ShadedHit {
  uvPixel = mat2x2f();
  var row = hit.row;
  var primitive = hit.triangle;${particles ? readParticle + /* wgsl */ `
  if (isMarked(${particle.stride})) { primitive = hit.triangle % u32(${particle.triangles}); }` : ""}
  let colored = ${row.material} < 0.0${clusters ? " && !clustered(primitive)" : ""}; // (The pool has no colors.)
  let record = hit.copyOffset + primitive;
  let tri = ${clusters ? `surfaceTriangle(placeOf(${row.normals}), record)` : `triangles[placeOf(${row.normals}) + record]`};
  let interpolated = unpack(tri.x) * (1.0-b.x-b.y) + unpack(tri.y)*b.x + unpack(tri.z)*b.y;
  rayNormal = interpolated;
  let frame = transpose(rayInverse);
  let face = (frame * unpack(tri.w)).xyz;
  let ng = oriented(face, d);
  let n = select(turned((frame * interpolated).xyz, face, d), ng, flatShaded(row));
  var i: MatIn;
  i.wp = p;
  i.op = rayModel[3];
  i.n = n;
  i.ng = ng;
  i.view = -d;
  i.time = params.time;
  i.depth = depth;
  i.power = 1.0;
  i.bary = b;
  i.inst = hit.instance;
  i.object = select(placeOf(${row.attributes}), 0u, isMarked(${row.attributes}));
  i.tri = ${clusters ? `select(u32(${row.firstTriangle}) + primitive, primitive, clustered(primitive))` : `u32(${row.firstTriangle}) + primitive`};
  ${particles ? /* wgsl */ `
  if (isMarked(${particle.stride})) {
    let copy = hit.triangle / u32(${particle.triangles});
    let address = placeOf(${particle.stride}) + copy*(u32(${particle.kind}) >> ${particleStrideShift}u);
    let center = triangles[address];
    i.op = bitcast<vec3f>(center.xyz);
    i.object = address+1u;
    i.inst = center.w;
    i.tri = primitive;
    i.power = 1e20;
  }` : ""}
  setChannels(row,primitive,b);${sides ? `
  let way = d / min(dot(d,ng),-0.02);
  uvSides = mat2x3f(rayInverse*vec4f(rayPixel[0] - way*dot(ng,rayPixel[0]),0), rayInverse*vec4f(rayPixel[1] - way*dot(ng,rayPixel[1]),0));
  uvNormal = normalize(unpack(tri.w));
  uvSize = -1.0;` : ""}
  i.custom = vec4f(1);${tints ? `
  // The colors of the vertices come on top of it below.
  rayTint = vec4f(select(${row.color}, ${row.emissive}, ${row.unlit} > 0.5), ${fades ? "instanceOpacity(row)" : "1.0"});` : ""}
  ${uv ? `
  let textured = !isMarked(${row.corners});
  var corner = placeOf(${row.corners}) +
    record * (2u*u32(textured) + u32(colored) + ((u32(${row.flags})>>${Math.log2(hitFlags.wireframe)}u)&1u));
  if (colored) {
    let packed = corners[corner];
    let tint = (unpack4x8unorm(packed.x).xyz * (1.0-b.x-b.y) +
      unpack4x8unorm(packed.y).xyz * b.x + unpack4x8unorm(packed.z).xyz * b.y) * bitcast<f32>(packed.w);
    let alpha = 1.0 - dot(vec3f(1.0-b.x-b.y,b), vec3f(packed.xyz >> vec3u(24)) / 255.0);
    i.custom = vec4f(tint, alpha);
    if (${row.unlit} == 1.0) { ${HitVectors.part("emissive", "program").of("row")} = vec4f(${row.emissive} * tint, ${row.program}); }
    if (${row.unlit} == 0.0) { ${HitVectors.part("color", "metalness").of("row")} = vec4f(${row.color} * tint, ${row.metalness}); }
    corner += 1u;
  }
  if (textured) {
    let st = ${clusters ? "cornerUV(corner, record, vec3f(1.0-b.x-b.y,b))" : "surfaceUV(corner, vec3f(1.0-b.x-b.y,b))"};
    i.uv = vec2f(st.at.x,1.0-st.at.y);
    // The record has the direction of u in object space as an octahedron, and which way v goes from there.
    let oct = vec2f((vec2u(st.word) >> vec2u(0,8)) & vec2u(255)) / 127.0 - 1.0;
    let fold = max(abs(oct.x)+abs(oct.y)-1.0, 0.0);
    let along = normalize(vec3f(oct - select(vec2f(-fold),vec2f(fold),oct >= vec2f(0)), 1.0-abs(oct.x)-abs(oct.y)));
    let across = cross(normalize(unpack(tri.w)),along) * select(1.0,-1.0,(st.word & 0x40000000u) != 0u);
    let density = uvDensity(st.word);
    // How fast u and v change in the world.
    let slopes = mat2x3f((frame*along).xyz*density.x, (frame*across).xyz*density.y);
    // The pixel lies on the surface where the ray takes it, longer at a flat angle. (An edge-on one has an end.)
    let slide = d / min(dot(d,ng),-0.02);
    uvPixel = mat2x2f((rayPixel[0] - slide*dot(ng,rayPixel[0]))*slopes, (rayPixel[1] - slide*dot(ng,rayPixel[1]))*slopes);
    // The frame of Three.js: where a texture is stretched along one axis, its normals lean less that way. Without "uv" both
    // are zero, and normal maps do nothing. The tangents of a mesh have the same length.
    let even = (st.word >> 31u) != 0u;
    let u = select(slopes[0], normalize(rayModel*vec4f(along,0)), even);
    let v = select(slopes[1], normalize(rayModel*vec4f(across,0)), even);
    let x = u*dot(n,ng) - ng*dot(n,u);
    let y = v*dot(n,ng) - ng*dot(n,v);
    let unit = select(1.0,-1.0,dot(face,d) > 0.0 && !flatShaded(row)) * inverseSqrt(max(1e-30,max(dot(x,x),dot(y,y))));
    i.t = x * unit;
    i.b = y * unit;
  }` : ""}
  let coords = select(vec2f(i.uv.x,1.0-i.uv.y), vec2f(0), isMarked(${row.corners}));
  return ShadedHit(i,row,coords);
}

`;
