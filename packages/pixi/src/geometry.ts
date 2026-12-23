// Pixi 3D geometry as the engine takes it: triangles with float positions, normals and UVs (v up), and what a
// skeleton or morph weights make of them.

import { getAttributeData, type Geometry3D, type Mesh3D } from "@pixi/3d";
import { note } from "./engine.ts";

export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  colors: Float32Array | null;
}

/** Area-weighted vertex normals, for a geometry without its own. */
export function vertexNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]! * 3, b = indices[i + 1]! * 3, c = indices[i + 2]! * 3;
    const ux = positions[b]! - positions[a]!, uy = positions[b + 1]! - positions[a + 1]!, uz = positions[b + 2]! - positions[a + 2]!;
    const vx = positions[c]! - positions[a]!, vy = positions[c + 1]! - positions[a + 1]!, vz = positions[c + 2]! - positions[a + 2]!;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const k of [a, b, c]) {
      normals[k]! += nx;
      normals[k + 1]! += ny;
      normals[k + 2]! += nz;
    }
  }
  return normalize(normals);
}

function normalize(normals: Float32Array): Float32Array {
  for (let i = 0; i < normals.length; i += 3) {
    const length = Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!);
    if (length > 0) {
      normals[i]! /= length;
      normals[i + 1]! /= length;
      normals[i + 2]! /= length;
    } else normals[i + 1] = 1;
  }
  return normals;
}

/** The triangles of an index list (`count` of them drawn) in Pixi's topology: a strip's as separate ones. */
export function triangles(source: ArrayLike<number> | null, count: number, topology: string): Uint32Array | null {
  const at = source ? (i: number) => source[i]! : (i: number) => i;
  if (topology === "triangle-list") {
    const out = new Uint32Array(count - (count % 3));
    for (let i = 0; i < out.length; i++) out[i] = at(i);
    return out;
  }
  if (topology === "triangle-strip") {
    const out: number[] = [];
    for (let i = 0; i + 2 < count; i++) {
      const [a, b, c] = i % 2 ? [at(i + 1), at(i), at(i + 2)] : [at(i), at(i + 1), at(i + 2)];
      if (a !== b && b !== c && a !== c) out.push(a, b, c);
    }
    return new Uint32Array(out);
  }
  return null;
}

/** Null for a geometry with nothing the path tracer draws (points, lines, no positions). */
export function meshData(geometry: Geometry3D, flat: boolean): MeshData | null {
  if (!geometry.getAttribute("aPosition")) return null;
  const has = (name: string) => geometry.getAttribute(name) !== undefined;
  let positions = getAttributeData(geometry, "aPosition", 3);
  const vertices = positions.length / 3;
  const index = geometry.indexBuffer ? (geometry.indices as ArrayLike<number>) : null;
  const drawn = (geometry as { indexCount?: number }).indexCount || (index ? index.length : vertices);
  let indices = triangles(index, Math.min(drawn, index ? index.length : vertices), geometry.topology);
  if (!indices) {
    note(`a geometry of ${geometry.topology} is not drawn: the path tracer has triangles`);
    return null;
  }
  if (indices.length === 0) return null;
  let uvs = has("aUV") ? getAttributeData(geometry, "aUV", 2) : new Float32Array(vertices * 2);
  // (Pixi's v runs down a texture, the engine's up.)
  for (let i = 1; i < uvs.length; i += 2) uvs[i] = 1 - uvs[i]!;
  let colors: Float32Array | null = null;
  if (has("aColor")) {
    const rgba = getAttributeData(geometry, "aColor", 4);
    colors = new Float32Array(vertices * 3);
    for (let i = 0; i < vertices; i++) for (let c = 0; c < 3; c++) colors[i * 3 + c] = rgba[i * 4 + c]!;
  }
  let normals = has("aNormal") && !flat ? normalize(getAttributeData(geometry, "aNormal", 3)) : null;
  if (flat) {
    const spread = (data: Float32Array, size: number) => {
      const out = new Float32Array(indices!.length * size);
      for (let i = 0; i < indices!.length; i++) for (let c = 0; c < size; c++) out[i * size + c] = data[indices![i]! * size + c]!;
      return out;
    };
    positions = spread(positions, 3);
    uvs = spread(uvs, 2);
    colors &&= spread(colors, 3);
    indices = Uint32Array.from(indices, (_, i) => i);
  }
  normals ??= vertexNormals(positions, indices);
  return { positions, normals, uvs, indices, colors };
}

/** Whether a mesh's vertices move by themselves: a skeleton's, or morph targets'. */
export function deforms(mesh: Mesh3D): boolean {
  return !!mesh.skeleton || (mesh.geometry.morphTargetCount > 0 && !!mesh.weights);
}

/** What `deform` depends on, as a string that changes with it. */
export function pose(mesh: Mesh3D): string {
  mesh.skeleton?.updateWorld();
  return `${mesh.skeleton?._worldId ?? 0}|${mesh.weights ? Array.from(mesh.weights, (w) => w.toFixed(4)).join() : ""}`;
}

/** `rest`'s positions and normals as the mesh's weights and skeleton have them now (morphs, then bones: as Pixi's shader). */
export function deform(mesh: Mesh3D, rest: MeshData): MeshData {
  const positions = rest.positions.slice();
  const normals = rest.normals.slice();
  const targets = mesh.geometry._morphTargets;
  if (targets && mesh.weights) {
    targets.forEach((target, t) => {
      const w = mesh.weights![t] ?? 0;
      if (w === 0) return;
      for (let i = 0; i < positions.length; i++) {
        positions[i]! += target.positions[i]! * w;
        if (target.normals) normals[i]! += target.normals[i]! * w;
      }
    });
  }
  const skeleton = mesh.skeleton;
  if (skeleton) {
    skeleton.updateWorld();
    // (Twelve floats a bone: the affine matrix's columns.)
    const bones = skeleton.worldMatrix;
    const joints = getAttributeData(mesh.geometry, "aJoints", 4);
    const weights = getAttributeData(mesh.geometry, "aWeights", 4);
    const m = new Float32Array(12);
    for (let v = 0; v < positions.length / 3; v++) {
      m.fill(0);
      for (let k = 0; k < 4; k++) {
        const w = weights[v * 4 + k]!;
        if (w === 0) continue;
        const at = joints[v * 4 + k]! * 12;
        for (let e = 0; e < 12; e++) m[e]! += bones[at + e]! * w;
      }
      const o = v * 3;
      const [x, y, z] = [positions[o]!, positions[o + 1]!, positions[o + 2]!];
      const [nx, ny, nz] = [normals[o]!, normals[o + 1]!, normals[o + 2]!];
      for (let r = 0; r < 3; r++) {
        positions[o + r] = m[r]! * x + m[r + 3]! * y + m[r + 6]! * z + m[r + 9]!;
        normals[o + r] = m[r]! * nx + m[r + 3]! * ny + m[r + 6]! * nz;
      }
    }
  }
  return { ...rest, positions, normals: normalize(normals) };
}
