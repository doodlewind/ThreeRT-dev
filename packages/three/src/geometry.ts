// Geometry extraction, vertex skinning, morph target blending, and ray-traced Points / Line conversion
// for vanilla Three.js objects (`THREE.Mesh`, `THREE.SkinnedMesh`, `THREE.InstancedMesh`, `THREE.Points`, `THREE.Line`).

import * as THREE from "three";

export interface ExtractedGeometry {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  groups: Uint32Array | null;
  colors: Float32Array | null;
  dynamic: boolean;
}

const tmpV0 = new THREE.Vector3();
const tmpV1 = new THREE.Vector3();
const tmpV2 = new THREE.Vector3();
const tmpE1 = new THREE.Vector3();
const tmpE2 = new THREE.Vector3();
const tmpCross = new THREE.Vector3();
const tmpSkinned = new THREE.Vector3();
const tmpNormal = new THREE.Vector3();
const tmpBonePos = new THREE.Vector3();
const tmpBoneNorm = new THREE.Vector3();
const tmpBoneMat = new THREE.Matrix4();
const tmpNormalMat = new THREE.Matrix3();

function srgbToLinear(c: number): number {
  const v = Math.max(0, c);
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

type AnyPosAttr = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

function readVec3Array(attr: AnyPosAttr, count: number): Float32Array {
  if (
    !(attr as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute &&
    attr.array instanceof Float32Array &&
    attr.itemSize === 3 &&
    !attr.normalized &&
    attr.array.length >= count * 3
  ) {
    return attr.array.length === count * 3 ? attr.array : attr.array.subarray(0, count * 3);
  }
  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    out[i * 3] = attr.getX(i);
    out[i * 3 + 1] = attr.getY(i);
    out[i * 3 + 2] = attr.getZ(i);
  }
  return out;
}

function readVec2Array(attr: AnyPosAttr | undefined, count: number): Float32Array {
  if (!attr) return new Float32Array(count * 2);
  if (
    !(attr as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute &&
    attr.array instanceof Float32Array &&
    attr.itemSize === 2 &&
    !attr.normalized &&
    attr.array.length >= count * 2
  ) {
    return attr.array.length === count * 2 ? attr.array : attr.array.subarray(0, count * 2);
  }
  const out = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    out[i * 2] = attr.getX(i);
    out[i * 2 + 1] = attr.getY(i);
  }
  return out;
}

function readVertexColors(attr: AnyPosAttr | undefined, count: number): Float32Array | null {
  if (!attr) return null;
  const out = new Float32Array(count * 3);
  // In Three.js r152+, Float32 vertex colors are linear; normalized integer attributes (Uint8/Uint16) are typically sRGB or linear.
  // THREE.ColorManagement converts getX/getY/getZ raw normalized values; normalized Uint8 glTF COLOR_0 is linear in glTF 2.0.
  for (let i = 0; i < count; i++) {
    let r = attr.getX(i);
    let g = attr.getY(i);
    let b = attr.getZ(i);
    if ((attr as unknown as { colorSpace?: string }).colorSpace === THREE.SRGBColorSpace) {
      r = srgbToLinear(r);
      g = srgbToLinear(g);
      b = srgbToLinear(b);
    }
    out[i * 3] = r;
    out[i * 3 + 1] = g;
    out[i * 3 + 2] = b;
  }
  return out;
}

function extractIndices(geometry: THREE.BufferGeometry, vertCount: number): Uint32Array {
  const index = geometry.getIndex();
  const drawStart = Math.max(0, geometry.drawRange.start);
  const maxCount = index ? index.count : vertCount;
  const drawCount =
    geometry.drawRange.count === Infinity
      ? Math.max(0, maxCount - drawStart)
      : Math.max(0, Math.min(geometry.drawRange.count, maxCount - drawStart));
  const triAligned = drawCount - (drawCount % 3);

  if (!index) {
    const out = new Uint32Array(triAligned);
    for (let i = 0; i < triAligned; i++) out[i] = drawStart + i;
    return out;
  }

  if (
    index.array instanceof Uint32Array &&
    drawStart === 0 &&
    triAligned === index.array.length
  ) {
    return index.array;
  }

  const out = new Uint32Array(triAligned);
  for (let i = 0; i < triAligned; i++) {
    out[i] = index.getX(drawStart + i);
  }
  return out;
}

export function computeSmoothNormals(positions: Float32Array, indices: Uint32Array, vertCount: number): Float32Array {
  const normals = new Float32Array(vertCount * 3);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]! * 3;
    const b = indices[i + 1]! * 3;
    const c = indices[i + 2]! * 3;
    tmpV0.set(positions[a]!, positions[a + 1]!, positions[a + 2]!);
    tmpV1.set(positions[b]!, positions[b + 1]!, positions[b + 2]!);
    tmpV2.set(positions[c]!, positions[c + 1]!, positions[c + 2]!);
    tmpE1.subVectors(tmpV1, tmpV0);
    tmpE2.subVectors(tmpV2, tmpV0);
    tmpCross.crossVectors(tmpE1, tmpE2);
    normals[a]! += tmpCross.x;
    normals[a + 1]! += tmpCross.y;
    normals[a + 2]! += tmpCross.z;
    normals[b]! += tmpCross.x;
    normals[b + 1]! += tmpCross.y;
    normals[b + 2]! += tmpCross.z;
    normals[c]! += tmpCross.x;
    normals[c + 1]! += tmpCross.y;
    normals[c + 2]! += tmpCross.z;
  }
  for (let v = 0; v < vertCount; v++) {
    const o = v * 3;
    const x = normals[o]!;
    const y = normals[o + 1]!;
    const z = normals[o + 2]!;
    const len = Math.hypot(x, y, z);
    if (len > 1e-12) {
      normals[o] = x / len;
      normals[o + 1] = y / len;
      normals[o + 2] = z / len;
    } else {
      normals[o] = 0;
      normals[o + 1] = 1;
      normals[o + 2] = 0;
    }
  }
  return normals;
}

function packGroups(geometry: THREE.BufferGeometry, indexLength: number, multiMaterial: boolean): Uint32Array | null {
  if (!multiMaterial || geometry.groups.length === 0) return null;
  const triples: number[] = [];
  for (const g of geometry.groups) {
    if (g.start >= indexLength) continue;
    const count = Math.max(0, Math.min(g.count, indexLength - g.start));
    if (count === 0) continue;
    triples.push(g.start, count, g.materialIndex ?? 0);
  }
  return triples.length > 0 ? new Uint32Array(triples) : null;
}

function expandFlatShaded(base: ExtractedGeometry): ExtractedGeometry {
  const triVerts = base.indices.length;
  const positions = new Float32Array(triVerts * 3);
  const normals = new Float32Array(triVerts * 3);
  const uvs = new Float32Array(triVerts * 2);
  const colors = base.colors ? new Float32Array(triVerts * 3) : null;
  const indices = new Uint32Array(triVerts);

  for (let i = 0; i + 2 < triVerts; i += 3) {
    const ia = base.indices[i]!;
    const ib = base.indices[i + 1]!;
    const ic = base.indices[i + 2]!;

    tmpV0.set(base.positions[ia * 3]!, base.positions[ia * 3 + 1]!, base.positions[ia * 3 + 2]!);
    tmpV1.set(base.positions[ib * 3]!, base.positions[ib * 3 + 1]!, base.positions[ib * 3 + 2]!);
    tmpV2.set(base.positions[ic * 3]!, base.positions[ic * 3 + 1]!, base.positions[ic * 3 + 2]!);
    tmpE1.subVectors(tmpV1, tmpV0);
    tmpE2.subVectors(tmpV2, tmpV0);
    tmpCross.crossVectors(tmpE1, tmpE2);
    const len = tmpCross.length();
    if (len > 1e-12) tmpCross.divideScalar(len);
    else tmpCross.set(0, 1, 0);

    const srcIdx = [ia, ib, ic];
    for (let k = 0; k < 3; k++) {
      const dst = i + k;
      const src = srcIdx[k]!;
      indices[dst] = dst;
      positions[dst * 3] = base.positions[src * 3]!;
      positions[dst * 3 + 1] = base.positions[src * 3 + 1]!;
      positions[dst * 3 + 2] = base.positions[src * 3 + 2]!;
      normals[dst * 3] = tmpCross.x;
      normals[dst * 3 + 1] = tmpCross.y;
      normals[dst * 3 + 2] = tmpCross.z;
      uvs[dst * 2] = base.uvs[src * 2]!;
      uvs[dst * 2 + 1] = base.uvs[src * 2 + 1]!;
      if (colors && base.colors) {
        colors[dst * 3] = base.colors[src * 3]!;
        colors[dst * 3 + 1] = base.colors[src * 3 + 1]!;
        colors[dst * 3 + 2] = base.colors[src * 3 + 2]!;
      }
    }
  }

  return {
    positions,
    normals,
    uvs,
    indices,
    groups: base.groups,
    colors,
    dynamic: base.dynamic,
  };
}

/** Computes a compact deformation signature for `SkinnedMesh` bones and morph target influences. */
export function deformationSignature(object: THREE.Object3D): string {
  let sig = "";
  const mesh = object as THREE.Mesh;
  const influences = mesh.morphTargetInfluences;
  if (influences && influences.length > 0) {
    sig += "m:";
    for (let i = 0; i < influences.length; i++) {
      const v = influences[i]!;
      if (Math.abs(v) > 1e-6) sig += `${i}=${v.toFixed(5)},`;
    }
  }
  const skinned = object as THREE.SkinnedMesh;
  if (skinned.isSkinnedMesh && skinned.skeleton) {
    skinned.skeleton.update();
    const bm = skinned.skeleton.boneMatrices;
    if (bm) {
      // Rolling FNV-1a-style float bit hash + length across boneMatrices so every bone pose change is detected in O(bones).
      const u32 = new Uint32Array(bm.buffer, bm.byteOffset, bm.length);
      let h1 = 0x811c9dc5;
      let h2 = 0x9e3779b9;
      for (let i = 0; i < u32.length; i++) {
        const w = u32[i]!;
        h1 = Math.imul(h1 ^ w, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ ((w >>> 13) | (w << 19)), 0x85ebca6b) >>> 0;
      }
      sig += `s:${u32.length}:${h1.toString(16)}:${h2.toString(16)}`;
    }
  }
  return sig;
}

/**
 * Extracts triangle geometry from a `THREE.Mesh`, `THREE.SkinnedMesh`, or `THREE.InstancedMesh`,
 * applying morph targets and linear-blend skeletal skinning when present.
 */
export function extractMeshGeometry(
  geometry: THREE.BufferGeometry,
  options: {
    multiMaterial: boolean;
    flatShading: boolean;
    morphInfluences?: number[];
    morphTargetsRelative?: boolean;
    skinnedMesh?: THREE.SkinnedMesh | null;
  },
): ExtractedGeometry | null {
  const posAttr = geometry.getAttribute("position") as AnyPosAttr | undefined;
  if (!posAttr || posAttr.count === 0) return null;

  const vertCount = posAttr.count;
  const indices = extractIndices(geometry, vertCount);
  if (indices.length < 3) return null;

  let positions = readVec3Array(posAttr, vertCount);
  const normAttr = geometry.getAttribute("normal") as AnyPosAttr | undefined;
  let hasNormals = Boolean(normAttr && normAttr.count >= vertCount);
  let normals = hasNormals ? readVec3Array(normAttr!, vertCount) : new Float32Array(0);

  let dynamic =
    (posAttr as THREE.BufferAttribute).usage === THREE.DynamicDrawUsage ||
    (posAttr as THREE.BufferAttribute).usage === THREE.StreamDrawUsage;

  // 1. Morph target blending
  const morphPos = geometry.morphAttributes.position;
  const morphNorm = geometry.morphAttributes.normal;
  const influences = options.morphInfluences;
  if (morphPos && morphPos.length > 0 && influences && influences.length > 0) {
    dynamic = true;
    const morphedPos = new Float32Array(positions);
    const morphedNorm = hasNormals ? new Float32Array(normals) : null;
    const relative = geometry.morphTargetsRelative;

    for (let m = 0; m < morphPos.length; m++) {
      const inf = influences[m] ?? 0;
      if (Math.abs(inf) <= 1e-6) continue;
      const mp = morphPos[m]!;
      for (let v = 0; v < vertCount; v++) {
        const o = v * 3;
        if (relative) {
          morphedPos[o]! += mp.getX(v) * inf;
          morphedPos[o + 1]! += mp.getY(v) * inf;
          morphedPos[o + 2]! += mp.getZ(v) * inf;
        } else {
          morphedPos[o]! += (mp.getX(v) - positions[o]!) * inf;
          morphedPos[o + 1]! += (mp.getY(v) - positions[o + 1]!) * inf;
          morphedPos[o + 2]! += (mp.getZ(v) - positions[o + 2]!) * inf;
        }
      }
      if (morphedNorm && morphNorm && morphNorm[m]) {
        const mn = morphNorm[m]!;
        for (let v = 0; v < vertCount; v++) {
          const o = v * 3;
          if (relative) {
            morphedNorm[o]! += mn.getX(v) * inf;
            morphedNorm[o + 1]! += mn.getY(v) * inf;
            morphedNorm[o + 2]! += mn.getZ(v) * inf;
          } else {
            morphedNorm[o]! += (mn.getX(v) - normals[o]!) * inf;
            morphedNorm[o + 1]! += (mn.getY(v) - normals[o + 1]!) * inf;
            morphedNorm[o + 2]! += (mn.getZ(v) - normals[o + 2]!) * inf;
          }
        }
      }
    }
    positions = morphedPos;
    if (morphedNorm) {
      normals = morphedNorm;
    }
  }

  // 2. Linear Blend Skinning (`THREE.SkinnedMesh`)
  const skinned = options.skinnedMesh;
  const skinIndex = geometry.getAttribute("skinIndex") as AnyPosAttr | undefined;
  const skinWeight = geometry.getAttribute("skinWeight") as AnyPosAttr | undefined;
  if (skinned && skinned.skeleton && skinIndex && skinWeight) {
    dynamic = true;
    skinned.skeleton.update();
    const boneMatrices = skinned.skeleton.boneMatrices;
    if (boneMatrices && boneMatrices.length >= 16) {
      if (!hasNormals) {
        normals = computeSmoothNormals(positions, indices, vertCount);
        hasNormals = true;
      }
      const outPos = new Float32Array(vertCount * 3);
      const outNorm = new Float32Array(vertCount * 3);
      const bindMat = skinned.bindMatrix;
      const bindInv = skinned.bindMatrixInverse;
      const meshInvWorld = skinned.bindMode === THREE.DetachedBindMode
        ? skinned.matrixWorld.clone().invert()
        : bindInv;
      const maxBones = boneMatrices.length >>> 4;

      // Precompute combined mesh-local bone affine matrices (`meshInvWorld * boneMatrix[j] * bindMat`)
      // and 3x3 normal matrices ONCE per bone (O(bones) instead of O(vertices * 4))!
      const bPos = new Float32Array(maxBones * 12);
      const bNrm = new Float32Array(maxBones * 9);
      for (let j = 0; j < maxBones; j++) {
        tmpBoneMat.fromArray(boneMatrices, j * 16);
        tmpBoneMat.multiply(bindMat);
        tmpBoneMat.premultiply(meshInvWorld);
        const me = tmpBoneMat.elements;
        const po = j * 12;
        bPos[po] = me[0]!;     bPos[po + 1] = me[4]!;  bPos[po + 2] = me[8]!;   bPos[po + 3] = me[12]!;
        bPos[po + 4] = me[1]!; bPos[po + 5] = me[5]!;  bPos[po + 6] = me[9]!;   bPos[po + 7] = me[13]!;
        bPos[po + 8] = me[2]!; bPos[po + 9] = me[6]!;  bPos[po + 10] = me[10]!; bPos[po + 11] = me[14]!;

        tmpNormalMat.getNormalMatrix(tmpBoneMat);
        const ne = tmpNormalMat.elements;
        const no = j * 9;
        bNrm[no] = ne[0]!;     bNrm[no + 1] = ne[3]!;  bNrm[no + 2] = ne[6]!;
        bNrm[no + 3] = ne[1]!; bNrm[no + 4] = ne[4]!;  bNrm[no + 5] = ne[7]!;
        bNrm[no + 6] = ne[2]!; bNrm[no + 7] = ne[5]!;  bNrm[no + 8] = ne[8]!;
      }

      const siArr = (skinIndex as THREE.BufferAttribute).array as ArrayLike<number> | undefined;
      const swArr = (skinWeight as THREE.BufferAttribute).array as ArrayLike<number> | undefined;
      const fastTyped =
        Boolean(siArr && swArr) &&
        !(skinIndex as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute &&
        !(skinWeight as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute &&
        skinIndex.itemSize === 4 &&
        skinWeight.itemSize === 4;

      for (let v = 0; v < vertCount; v++) {
        const o = v * 3;
        const px = positions[o]!;
        const py = positions[o + 1]!;
        const pz = positions[o + 2]!;
        const nx = normals[o]!;
        const ny = normals[o + 1]!;
        const nz = normals[o + 2]!;

        let j0: number, j1: number, j2: number, j3: number;
        let w0: number, w1: number, w2: number, w3: number;
        if (fastTyped) {
          const k4 = v * 4;
          j0 = siArr![k4]! | 0;     j1 = siArr![k4 + 1]! | 0; j2 = siArr![k4 + 2]! | 0; j3 = siArr![k4 + 3]! | 0;
          w0 = swArr![k4]!;         w1 = swArr![k4 + 1]!;     w2 = swArr![k4 + 2]!;     w3 = swArr![k4 + 3]!;
        } else {
          j0 = skinIndex.getX(v) | 0; j1 = skinIndex.getY(v) | 0; j2 = skinIndex.getZ(v) | 0; j3 = skinIndex.getW(v) | 0;
          w0 = skinWeight.getX(v);    w1 = skinWeight.getY(v);    w2 = skinWeight.getZ(v);    w3 = skinWeight.getW(v);
        }

        let sx = 0, sy = 0, sz = 0;
        let snx = 0, sny = 0, snz = 0;
        let totalW = 0;

        if (w0 > 0 && j0 >= 0 && j0 < maxBones) {
          totalW += w0;
          const po = j0 * 12, no = j0 * 9;
          sx += (bPos[po]! * px + bPos[po + 1]! * py + bPos[po + 2]! * pz + bPos[po + 3]!) * w0;
          sy += (bPos[po + 4]! * px + bPos[po + 5]! * py + bPos[po + 6]! * pz + bPos[po + 7]!) * w0;
          sz += (bPos[po + 8]! * px + bPos[po + 9]! * py + bPos[po + 10]! * pz + bPos[po + 11]!) * w0;
          snx += (bNrm[no]! * nx + bNrm[no + 1]! * ny + bNrm[no + 2]! * nz) * w0;
          sny += (bNrm[no + 3]! * nx + bNrm[no + 4]! * ny + bNrm[no + 5]! * nz) * w0;
          snz += (bNrm[no + 6]! * nx + bNrm[no + 7]! * ny + bNrm[no + 8]! * nz) * w0;
        }
        if (w1 > 0 && j1 >= 0 && j1 < maxBones) {
          totalW += w1;
          const po = j1 * 12, no = j1 * 9;
          sx += (bPos[po]! * px + bPos[po + 1]! * py + bPos[po + 2]! * pz + bPos[po + 3]!) * w1;
          sy += (bPos[po + 4]! * px + bPos[po + 5]! * py + bPos[po + 6]! * pz + bPos[po + 7]!) * w1;
          sz += (bPos[po + 8]! * px + bPos[po + 9]! * py + bPos[po + 10]! * pz + bPos[po + 11]!) * w1;
          snx += (bNrm[no]! * nx + bNrm[no + 1]! * ny + bNrm[no + 2]! * nz) * w1;
          sny += (bNrm[no + 3]! * nx + bNrm[no + 4]! * ny + bNrm[no + 5]! * nz) * w1;
          snz += (bNrm[no + 6]! * nx + bNrm[no + 7]! * ny + bNrm[no + 8]! * nz) * w1;
        }
        if (w2 > 0 && j2 >= 0 && j2 < maxBones) {
          totalW += w2;
          const po = j2 * 12, no = j2 * 9;
          sx += (bPos[po]! * px + bPos[po + 1]! * py + bPos[po + 2]! * pz + bPos[po + 3]!) * w2;
          sy += (bPos[po + 4]! * px + bPos[po + 5]! * py + bPos[po + 6]! * pz + bPos[po + 7]!) * w2;
          sz += (bPos[po + 8]! * px + bPos[po + 9]! * py + bPos[po + 10]! * pz + bPos[po + 11]!) * w2;
          snx += (bNrm[no]! * nx + bNrm[no + 1]! * ny + bNrm[no + 2]! * nz) * w2;
          sny += (bNrm[no + 3]! * nx + bNrm[no + 4]! * ny + bNrm[no + 5]! * nz) * w2;
          snz += (bNrm[no + 6]! * nx + bNrm[no + 7]! * ny + bNrm[no + 8]! * nz) * w2;
        }
        if (w3 > 0 && j3 >= 0 && j3 < maxBones) {
          totalW += w3;
          const po = j3 * 12, no = j3 * 9;
          sx += (bPos[po]! * px + bPos[po + 1]! * py + bPos[po + 2]! * pz + bPos[po + 3]!) * w3;
          sy += (bPos[po + 4]! * px + bPos[po + 5]! * py + bPos[po + 6]! * pz + bPos[po + 7]!) * w3;
          sz += (bPos[po + 8]! * px + bPos[po + 9]! * py + bPos[po + 10]! * pz + bPos[po + 11]!) * w3;
          snx += (bNrm[no]! * nx + bNrm[no + 1]! * ny + bNrm[no + 2]! * nz) * w3;
          sny += (bNrm[no + 3]! * nx + bNrm[no + 4]! * ny + bNrm[no + 5]! * nz) * w3;
          snz += (bNrm[no + 6]! * nx + bNrm[no + 7]! * ny + bNrm[no + 8]! * nz) * w3;
        }

        if (totalW > 0) {
          const invLen = 1.0 / (Math.hypot(snx, sny, snz) || 1.0);
          outPos[o] = sx;
          outPos[o + 1] = sy;
          outPos[o + 2] = sz;
          outNorm[o] = snx * invLen;
          outNorm[o + 1] = sny * invLen;
          outNorm[o + 2] = snz * invLen;
        } else {
          outPos[o] = px;
          outPos[o + 1] = py;
          outPos[o + 2] = pz;
          outNorm[o] = nx;
          outNorm[o + 1] = ny;
          outNorm[o + 2] = nz;
        }
      }
      positions = outPos;
      normals = outNorm;
    }
  }

  if (!hasNormals) {
    normals = computeSmoothNormals(positions, indices, vertCount);
  }

  const uvAttr = geometry.getAttribute("uv") as AnyPosAttr | undefined;
  const uvs = readVec2Array(uvAttr, vertCount);
  const colorAttr = geometry.getAttribute("color") as AnyPosAttr | undefined;
  const colors = readVertexColors(colorAttr, vertCount);
  const groups = packGroups(geometry, indices.length, options.multiMaterial);

  const extracted: ExtractedGeometry = {
    positions,
    normals,
    uvs,
    indices,
    groups,
    colors,
    dynamic,
  };

  return options.flatShading ? expandFlatShaded(extracted) : extracted;
}

/**
 * Converts a `THREE.Points` cloud into intersecting 3D cross-quads so point clouds and starfields
 * are hit from every view angle in a hardware ray tracer.
 */
export function extractPointsGeometry(geometry: THREE.BufferGeometry, halfSize: number): ExtractedGeometry | null {
  const posAttr = geometry.getAttribute("position") as AnyPosAttr | undefined;
  if (!posAttr || posAttr.count === 0) return null;
  const count = Math.min(posAttr.count, 100_000);
  const r = Math.max(halfSize, 1e-4);

  // Two perpendicular double-sided quads per point (8 verts, 4 triangles = 12 indices per point)
  const vertTotal = count * 8;
  const positions = new Float32Array(vertTotal * 3);
  const normals = new Float32Array(vertTotal * 3);
  const uvs = new Float32Array(vertTotal * 2);
  const indices = new Uint32Array(count * 12);
  const colorAttr = geometry.getAttribute("color") as AnyPosAttr | undefined;
  const srcColors = readVertexColors(colorAttr, count);
  const colors = srcColors ? new Float32Array(vertTotal * 3) : null;

  const offsets = [
    // Quad 1 (XY plane)
    [-r, -r, 0, 0, 0, 1, 0, 0],
    [r, -r, 0, 0, 0, 1, 1, 0],
    [r, r, 0, 0, 0, 1, 1, 1],
    [-r, r, 0, 0, 0, 1, 0, 1],
    // Quad 2 (ZY plane)
    [0, -r, -r, 1, 0, 0, 0, 0],
    [0, -r, r, 1, 0, 0, 1, 0],
    [0, r, r, 1, 0, 0, 1, 1],
    [0, r, -r, 1, 0, 0, 0, 1],
  ];

  for (let i = 0; i < count; i++) {
    const px = posAttr.getX(i);
    const py = posAttr.getY(i);
    const pz = posAttr.getZ(i);
    const vb = i * 8;
    for (let k = 0; k < 8; k++) {
      const off = offsets[k]!;
      const v = vb + k;
      positions[v * 3] = px + off[0]!;
      positions[v * 3 + 1] = py + off[1]!;
      positions[v * 3 + 2] = pz + off[2]!;
      normals[v * 3] = off[3]!;
      normals[v * 3 + 1] = off[4]!;
      normals[v * 3 + 2] = off[5]!;
      uvs[v * 2] = off[6]!;
      uvs[v * 2 + 1] = off[7]!;
      if (colors && srcColors) {
        colors[v * 3] = srcColors[i * 3]!;
        colors[v * 3 + 1] = srcColors[i * 3 + 1]!;
        colors[v * 3 + 2] = srcColors[i * 3 + 2]!;
      }
    }
    const ib = i * 12;
    indices[ib] = vb;
    indices[ib + 1] = vb + 1;
    indices[ib + 2] = vb + 2;
    indices[ib + 3] = vb;
    indices[ib + 4] = vb + 2;
    indices[ib + 5] = vb + 3;
    indices[ib + 6] = vb + 4;
    indices[ib + 7] = vb + 5;
    indices[ib + 8] = vb + 6;
    indices[ib + 9] = vb + 4;
    indices[ib + 10] = vb + 6;
    indices[ib + 11] = vb + 7;
  }

  return {
    positions,
    normals,
    uvs,
    indices,
    groups: null,
    colors,
    dynamic: (posAttr as THREE.BufferAttribute).usage === THREE.DynamicDrawUsage,
  };
}

/**
 * Converts `THREE.Line` / `THREE.LineSegments` / `THREE.LineLoop` into 3D crossed-ribbon segments
 * so helpers (`GridHelper`, `AxesHelper`, `BoxHelper`) and wireframes are visible to ray queries.
 */
export function extractLineGeometry(
  object: THREE.Line,
  halfWidth: number,
): ExtractedGeometry | null {
  const geometry = object.geometry;
  const posAttr = geometry.getAttribute("position") as AnyPosAttr | undefined;
  if (!posAttr || posAttr.count < 2) return null;

  const isSegments = (object as THREE.LineSegments).isLineSegments === true;
  const isLoop = (object as THREE.LineLoop).isLineLoop === true;
  const index = geometry.getIndex();
  const count = index ? index.count : posAttr.count;
  const idxAt = (k: number) => (index ? index.getX(k) : k);

  const pairs: [number, number][] = [];
  if (isSegments) {
    for (let i = 0; i + 1 < count; i += 2) pairs.push([idxAt(i), idxAt(i + 1)]);
  } else {
    for (let i = 0; i + 1 < count; i++) pairs.push([idxAt(i), idxAt(i + 1)]);
    if (isLoop && count >= 3) pairs.push([idxAt(count - 1), idxAt(0)]);
  }
  if (pairs.length === 0) return null;

  const segCount = Math.min(pairs.length, 65_536);
  const w = Math.max(halfWidth, 1e-4);
  const vertTotal = segCount * 8;
  const positions = new Float32Array(vertTotal * 3);
  const normals = new Float32Array(vertTotal * 3);
  const uvs = new Float32Array(vertTotal * 2);
  const indices = new Uint32Array(segCount * 12);

  const colorAttr = geometry.getAttribute("color") as AnyPosAttr | undefined;
  const srcColors = readVertexColors(colorAttr, posAttr.count);
  const colors = srcColors ? new Float32Array(vertTotal * 3) : null;

  const dir = new THREE.Vector3();
  const sideA = new THREE.Vector3();
  const sideB = new THREE.Vector3();
  const upRef = new THREE.Vector3();

  let outSeg = 0;
  for (let s = 0; s < segCount; s++) {
    const [ia, ib] = pairs[s]!;
    tmpV0.set(posAttr.getX(ia), posAttr.getY(ia), posAttr.getZ(ia));
    tmpV1.set(posAttr.getX(ib), posAttr.getY(ib), posAttr.getZ(ib));
    dir.subVectors(tmpV1, tmpV0);
    const len = dir.length();
    if (len <= 1e-8) continue;
    dir.divideScalar(len);

    upRef.set(Math.abs(dir.y) < 0.9 ? 0 : 1, Math.abs(dir.y) < 0.9 ? 1 : 0, 0);
    sideA.crossVectors(dir, upRef).normalize();
    sideB.crossVectors(dir, sideA).normalize();

    const vb = outSeg * 8;
    const writeRibbon = (baseV: number, axis: THREE.Vector3, nAxis: THREE.Vector3) => {
      const p0x = tmpV0.x - axis.x * w, p0y = tmpV0.y - axis.y * w, p0z = tmpV0.z - axis.z * w;
      const p1x = tmpV0.x + axis.x * w, p1y = tmpV0.y + axis.y * w, p1z = tmpV0.z + axis.z * w;
      const p2x = tmpV1.x + axis.x * w, p2y = tmpV1.y + axis.y * w, p2z = tmpV1.z + axis.z * w;
      const p3x = tmpV1.x - axis.x * w, p3y = tmpV1.y - axis.y * w, p3z = tmpV1.z - axis.z * w;
      const pts = [
        [p0x, p0y, p0z, ia],
        [p1x, p1y, p1z, ia],
        [p2x, p2y, p2z, ib],
        [p3x, p3y, p3z, ib],
      ] as const;
      for (let k = 0; k < 4; k++) {
        const v = baseV + k;
        const pt = pts[k]!;
        positions[v * 3] = pt[0];
        positions[v * 3 + 1] = pt[1];
        positions[v * 3 + 2] = pt[2];
        normals[v * 3] = nAxis.x;
        normals[v * 3 + 1] = nAxis.y;
        normals[v * 3 + 2] = nAxis.z;
        if (colors && srcColors) {
          const ci = pt[3] * 3;
          colors[v * 3] = srcColors[ci]!;
          colors[v * 3 + 1] = srcColors[ci + 1]!;
          colors[v * 3 + 2] = srcColors[ci + 2]!;
        }
      }
    };

    writeRibbon(vb, sideA, sideB);
    writeRibbon(vb + 4, sideB, sideA);

    const ibBase = outSeg * 12;
    indices[ibBase] = vb;
    indices[ibBase + 1] = vb + 1;
    indices[ibBase + 2] = vb + 2;
    indices[ibBase + 3] = vb;
    indices[ibBase + 4] = vb + 2;
    indices[ibBase + 5] = vb + 3;
    indices[ibBase + 6] = vb + 4;
    indices[ibBase + 7] = vb + 5;
    indices[ibBase + 8] = vb + 6;
    indices[ibBase + 9] = vb + 4;
    indices[ibBase + 10] = vb + 6;
    indices[ibBase + 11] = vb + 7;
    outSeg++;
  }

  if (outSeg === 0) return null;
  return {
    positions: outSeg === segCount ? positions : positions.subarray(0, outSeg * 8 * 3),
    normals: outSeg === segCount ? normals : normals.subarray(0, outSeg * 8 * 3),
    uvs: outSeg === segCount ? uvs : uvs.subarray(0, outSeg * 8 * 2),
    indices: outSeg === segCount ? indices : indices.subarray(0, outSeg * 12),
    groups: null,
    colors: colors ? (outSeg === segCount ? colors : colors.subarray(0, outSeg * 8 * 3)) : null,
    dynamic: (posAttr as THREE.BufferAttribute).usage === THREE.DynamicDrawUsage,
  };
}
