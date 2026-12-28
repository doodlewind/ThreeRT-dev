// Compact pose input for the same compute dispatch as displacement and
// positionNode. Static vertex streams are uploaded only on a source edit.
import * as T from "three/webgpu";

type Attribute = T.BufferAttribute | T.InterleavedBufferAttribute;

function readable(a: Attribute, count: number, width: number) {
  return (a instanceof T.BufferAttribute || a instanceof T.InterleavedBufferAttribute) &&
    !(a instanceof T.InstancedBufferAttribute || a instanceof T.StorageBufferAttribute) &&
    !(a instanceof T.InterleavedBufferAttribute && a.data instanceof T.InstancedInterleavedBuffer) &&
    a.count === count && a.itemSize === width;
}

export function validMorphTargets(g: T.BufferGeometry, count: number) {
  const { position, normal, color } = g.morphAttributes;
  const n = g.getAttribute("position")?.count;
  const rgb = g.getAttribute("color");
  const rgba = (a: Attribute) => (a.itemSize === 3 || a.itemSize === 4) && readable(a,n,a.itemSize);
  return !!count && position?.length === count && position.every(a => readable(a,n,3)) &&
    (!normal || (g.hasAttribute("normal") && normal.length === count && normal.every(a => readable(a,n,3)))) &&
    (!color || (color.length === count && (!rgb || rgba(rgb)) &&
      color.every(a => a.itemSize === color[0].itemSize && rgba(a))));
}

// User overrides, non-standard streams and layouts too large for a storage
// binding retain the CPU path. Validation and a compile never sample a pose.
export function meshPose(o: T.Mesh, limits: GPUSupportedLimits) {
  if (o instanceof T.InstancedMesh) return false;
  const g = o.geometry;
  const skin = o instanceof T.SkinnedMesh;
  const targets = o.morphTargetInfluences?.length ?? 0;
  if (!skin && !targets) return false;
  const n = g.getAttribute("position")?.count;
  if (!n || targets && !validMorphTargets(g,targets)) return false;
  if (skin) {
    if (!o.skeleton?.bones.length || o.skeleton.bones.length !== o.skeleton.boneInverses.length ||
        o.getVertexPosition !== T.SkinnedMesh.prototype.getVertexPosition ||
        o.applyBoneTransform !== T.SkinnedMesh.prototype.applyBoneTransform ||
        !readable(g.getAttribute("skinIndex"),n,4) || !readable(g.getAttribute("skinWeight"),n,4)) return false;
  } else if (o.getVertexPosition !== T.Mesh.prototype.getVertexPosition) return false;
  const streams = 2 + (skin ? 2 : 0) + targets + (g.morphAttributes.normal?.length ?? 0) +
    (g.morphAttributes.color?.length ?? 0) + Number(!!g.morphAttributes.color && g.hasAttribute("color"));
  const limit = Math.min(limits.maxBufferSize,limits.maxStorageBufferBindingSize);
  return Math.max(n*streams*16,poseWords(o)*4,(g.index?.count ?? n)*4) <= limit &&
    Math.max(n,(g.index?.count ?? n)/3) <= limits.maxComputeWorkgroupsPerDimension*64;
}

export function poseWords(o: T.Mesh) {
  return Math.ceil((o.morphTargetInfluences?.length ?? 0)/4)*4 +
    (o instanceof T.SkinnedMesh ? (2+o.skeleton.bones.length)*16 : 0);
}

// In attached mode the inverse mesh world matrix cancels the common
// transform of a descendant rig. Compare its local transforms exactly,
// without rounding tiny changes away or modifying the uploaded palette.
function attachedRig(mesh: T.SkinnedMesh) {
  if (mesh.bindMode!==T.AttachedBindMode || !mesh.matrixWorldAutoUpdate ||
      mesh.updateMatrixWorld!==T.SkinnedMesh.prototype.updateMatrixWorld) return;
  const {bones,boneInverses}=mesh.skeleton;
  const chain=new Set<T.Object3D>();
  for (const bone of bones) {
    let node:T.Object3D|null=bone;
    while (node && node!==mesh && !chain.has(node)) {
      if (!node.matrixWorldAutoUpdate || node.updateMatrixWorld!==T.Object3D.prototype.updateMatrixWorld) return;
      chain.add(node);
      node=node.parent;
    }
    if (!node) return; // A detached or externally driven skeleton.
  }
  return {
    bones:bones.slice(),
    inverses:boneInverses.map(m=>m.clone()),
    links:Array.from(chain,node=>({node,parent:node.parent!,local:node.matrix.clone()})),
  };
}

export class MeshPose {
  readonly buffer: GPUBuffer;
  readonly words: number;
  private readonly data: Float32Array<ArrayBuffer>;
  private readonly previous: Float32Array;
  private readonly matrix = new T.Matrix4();
  private skeleton?: T.Skeleton;
  private rig?: ReturnType<typeof attachedRig>;

  private unchangedRig(mesh: T.SkinnedMesh) {
    const {bones,boneInverses}=mesh.skeleton;
    let rig=this.rig;
    let same=true;
    if (mesh.skeleton!==this.skeleton || rig && (
        mesh.bindMode!==T.AttachedBindMode || !mesh.matrixWorldAutoUpdate ||
        mesh.updateMatrixWorld!==T.SkinnedMesh.prototype.updateMatrixWorld ||
        rig.bones.length!==bones.length || rig.bones.some((bone,i)=>bone!==bones[i]) ||
        rig.links.some(({node,parent})=>node.parent!==parent || !node.matrixWorldAutoUpdate ||
          node.updateMatrixWorld!==T.Object3D.prototype.updateMatrixWorld))) {
      this.skeleton=mesh.skeleton;
      rig=this.rig=attachedRig(mesh);
      same=false;
    }
    if (!rig) return false;
    for (const link of rig.links) if (!link.local.equals(link.node.matrix)) {
      link.local.copy(link.node.matrix);
      same=false;
    }
    for (let i=0;i<bones.length;i++) if (!rig.inverses[i].equals(boneInverses[i])) {
      rig.inverses[i].copy(boneInverses[i]);
      same=false;
    }
    // If the host supplied world matrices directly, keep the ordinary world
    // palette path. This also excludes singular mesh transforms.
    if (!mesh.matrixWorld.determinant() ||
        !this.matrix.copy(mesh.matrixWorld).invert().equals(mesh.bindMatrixInverse) ||
        rig.links.some(({node,parent})=>!this.matrix.multiplyMatrices(parent.matrixWorld,node.matrix).equals(node.matrixWorld))) {
      this.rig=undefined;
      return false;
    }
    return same;
  }

  constructor(device: GPUDevice, words: number) {
    this.words = words;
    this.data = new Float32Array(words);
    this.previous = new Float32Array(words).fill(NaN);
    this.buffer = device.createBuffer({size:words*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
  }

  update(device: GPUDevice, mesh: T.Mesh) {
    const {data,previous} = this;
    const weights = mesh.morphTargetInfluences;
    if (weights) data.set(weights);
    if (mesh instanceof T.SkinnedMesh) {
      // Skeleton.update() runs inside Three's draw and can be a frame late
      // for an off-camera caster. Read the current world matrices directly.
      const start = Math.ceil((weights?.length ?? 0)/4)*4;
      const {bones,boneInverses} = mesh.skeleton;
      data.set(mesh.bindMatrix.elements,start);
      if (this.unchangedRig(mesh)) {
        let same=true;
        for (let i=0;i<start+16;i++) if (data[i]!==previous[i]) { same=false; break; }
        if (same) return 0;
      }
      data.set(mesh.bindMatrixInverse.elements,start+16);
      for (let i=0;i<bones.length;i++) {
        this.matrix.multiplyMatrices(bones[i].matrixWorld,boneInverses[i]);
        data.set(this.matrix.elements,start+32+i*16);
      }
    }
    for (let i=0;i<data.length;i++) {
      if (previous[i] === data[i]) continue;
      try {
        device.queue.writeBuffer(this.buffer,0,data);
      } catch (error) {
        this.skeleton=undefined;
        throw error;
      }
      previous.set(data);
      return data.byteLength;
    }
    return 0;
  }
}

export function skinningWGSL(skin: number, targets: number) {
  const start = Math.ceil(targets/4);
  return /* wgsl */ `
  let bones = vec4u(a.extra[${skin}]);
  let weights = a.extra[${skin+1}];
  let bind = poseMatrix(${start}u);
  let inverseBind = poseMatrix(${start+4}u);
  let blend = poseMatrix(${start+8}u + 4u*bones.x)*weights.x +
              poseMatrix(${start+8}u + 4u*bones.y)*weights.y +
              poseMatrix(${start+8}u + 4u*bones.z)*weights.z +
              poseMatrix(${start+8}u + 4u*bones.w)*weights.w;
  local = (inverseBind * (blend * (bind * vec4f(local,1)))).xyz;
  authored = (inverseBind * (blend * (bind * vec4f(authored,0)))).xyz;`;
}
