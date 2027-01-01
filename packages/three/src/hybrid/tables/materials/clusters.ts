// What a ray finds on a cluster of a virtual mesh. Such a mesh has no records of its triangles: there are far too many of
// them, and other ones in every frame. A hit reads the corners from the pool that the camera draws from.
import { CLUSTER_TRIANGLES, UV_RANGE } from "../../../virtual/format.ts";
import { tangentWGSL } from "./tangent.ts";

/** In the number of a triangle: it is one of the pool. The graphics API keeps such numbers below 2^31. */
export const CLUSTERED = 0x80000000;

/** `clusters`: there are any. `uv`: surfaces can have texture coordinates. */
export const clustersWGSL = (clusters: boolean, uv: boolean) => clusters ? /* wgsl */ `
@group(0) var<storage, read> clusterVertices: array<vec4u>;
@group(0) var<storage, read> clusterTriangles: array<u32>;
fn packUnit(n: vec3f) -> u32 {
  let u = vec3u(round((clamp(n,vec3f(-1),vec3f(1))+1.0)*511.0));
  return u.x | (u.y << 10u) | (u.z << 20u);
}
fn clustered(tri: u32) -> bool { return tri >= ${CLUSTERED}u; }
// As geometry a ray query has the number of the cluster.
fn clusterTriangle(cluster: u32, primitive: u32) -> u32 { return ${CLUSTERED}u | (cluster*${CLUSTER_TRIANGLES}u + primitive); }
fn clusterCorners(tri: u32) -> vec3u {
  let at = 3u*(tri & ${CLUSTERED - 1}u);
  return 2u*vec3u(clusterTriangles[at],clusterTriangles[at+1u],clusterTriangles[at+2u]);
}
fn clusterPosition(at: u32) -> vec3f { return bitcast<vec3f>(clusterVertices[at].xyz); }
fn clusterNormal(at: u32) -> vec3f {
  let e = unpack2x16snorm(clusterVertices[at].w);
  let z = 1.0-abs(e.x)-abs(e.y);
  return normalize(vec3f(e - sign(e)*max(-z,0.0),z));
}
fn clusterAttribute(tri: u32, b: vec2f, field: u32) -> vec4f {
  let c = clusterCorners(tri);
  let weights = vec3f(1.0-b.x-b.y,b);
  var at: mat3x4f;
  for (var k=0u; k<3u; k++) {
    let first = clusterVertices[c[k]];
    let second = clusterVertices[c[k]+1u];
    switch field {
      case 1u: { at[k] = vec4f(bitcast<vec3f>(first.xyz),1); }
      case 2u: { at[k] = vec4f(clusterNormal(c[k]),1); }
      case 3u: { at[k] = vec4f(unpack2x16snorm(second.x)*${UV_RANGE}.0,0,1); }
      case 4u: { at[k] = unpack4x8unorm(second.y); }
      case 5u: { at[k] = unpack4x8unorm(second.z); }
      default: {}
    }
  }
  return at*weights;
}
${uv ? `${tangentWGSL}
fn cornerUV(record: u32, tri: u32, weights: vec3f) -> SurfaceUV {
  if (!clustered(tri)) { return surfaceUV(record,weights); }
  let c = clusterCorners(tri);
  let a = unpack2x16snorm(clusterVertices[c.x+1u].x)*${UV_RANGE}.0;
  let ab = unpack2x16snorm(clusterVertices[c.y+1u].x)*${UV_RANGE}.0-a;
  let ac = unpack2x16snorm(clusterVertices[c.z+1u].x)*${UV_RANGE}.0-a;
  let p = clusterPosition(c.x);
  return SurfaceUV(a+ab*weights.y+ac*weights.z, tangentWord(ab,ac,clusterPosition(c.y)-p,clusterPosition(c.z)-p));
}` : ""}` : /* wgsl */ `
fn clustered(tri: u32) -> bool { return false; }
${uv ? "fn cornerUV(record: u32, tri: u32, weights: vec3f) -> SurfaceUV { return surfaceUV(record,weights); }" : ""}`;

/** For shaders that shade what they hit, and have `triangles`. */
export const surfaceTriangleWGSL = (clusters: boolean) => clusters ? /* wgsl */ `
// The record that other triangles have in a table: the normals of the corners, and its own.
fn surfaceTriangle(first: u32, tri: u32) -> vec4u {
  if (!clustered(tri)) { return triangles[first+tri]; }
  let c = clusterCorners(tri);
  let a = clusterPosition(c.x);
  let face = cross(clusterPosition(c.y)-a,clusterPosition(c.z)-a);
  return vec4u(packUnit(clusterNormal(c.x)),packUnit(clusterNormal(c.y)),packUnit(clusterNormal(c.z)),
    packUnit(face*inverseSqrt(max(dot(face,face),1e-38))));
}` : /* wgsl */ `
fn surfaceTriangle(first: u32, tri: u32) -> vec4u { return triangles[first+tri]; }`;
