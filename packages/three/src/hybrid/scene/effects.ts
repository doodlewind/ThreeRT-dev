// Optional world-space representations for secondary rays. The original
// Sprite or Points object stays in the camera's render list, untouched.
import * as T from "three/webgpu";
import { drawInstances } from "./attributes.ts";

export interface HybridEffect {
  /** World-space diameter of a point. Defaults to a native WebGPU pixel. */
  diameter?: number;
  /** Use one GPU batch for a classic CPU point cloud as well. */
  batch?: boolean;
}

type Effect = T.Sprite | T.Points;
type Material = T.SpriteMaterial | T.PointsMaterial;
const matrix = new T.Matrix4();
const center = new T.Vector3();
const scale = new T.Vector3();
const axisX = new T.Vector3();
const axisY = new T.Vector3();
const axisZ = new T.Vector3();

/** Without a `threeRTEffect` a larger effect stays out of rays. A cloud of a million splats needs two million triangles. */
export const unmarkedParticles = 1 << 15;

function particles(o: T.Object3D) {
  if (!(o instanceof T.Points || o instanceof T.Line)) return drawInstances(o as T.Mesh | T.Sprite);
  const g = o.geometry;
  return Math.min(g.drawRange.count, g.index?.count ?? g.getAttribute("position")?.count ?? 0);
}

/** `unmarked` is the largest number of particles with which an effect needs no `threeRTEffect`. */
export function effectSettings(o: T.Object3D, m: T.Material, unmarked = 0): HybridEffect | undefined {
  const opt = o.userData.threeRTEffect ?? m.userData.threeRTEffect;
  if (opt === true || (opt === undefined && unmarked && particles(o) <= unmarked)) return {};
  if (opt && typeof opt === "object" && !Array.isArray(opt)) return opt;
}

export class RayEffects {
  private quad?: T.PlaneGeometry;
  private batches = new WeakMap<Effect,T.InstancedMesh>();
  private camera?: T.Camera;
  private height = 1;
  private prepared = false;
  private right = new T.Vector3();
  private up = new T.Vector3();

  begin(camera: T.Camera, height: number) {
    this.camera = camera;
    this.height = height;
    this.prepared = false;
  }

  add(o: Effect, m: Material, settings: HybridEffect): T.InstancedMesh | string {
    const node = m as unknown as T.SpriteNodeMaterial & T.PointsNodeMaterial;
    if (node.positionNode || node.rotationNode || node.scaleNode || node.sizeNode ||
        node.vertexNode || node.maskNode || node.fragmentNode ||
        node.outputNode || node.colorNode || node.opacityNode) return "effect-input";
    const points = o instanceof T.Points ? o : undefined;
    const g = points?.geometry;
    const p = g?.getAttribute("position");
    const color = m.vertexColors && g ? g.getAttribute("color") : undefined;
    const idx = g?.index;
    const first = g?.drawRange.start ?? 0;
    const count = g ? Math.min(g.drawRange.count,(idx?.count ?? p?.count ?? 0)-first) : 1;
    if (!Number.isSafeInteger(count) || !Number.isSafeInteger(first) || first < 0 ||
        count <= 0 || count > 0x100000) return "effect-range";
    if (points && (!p || p.itemSize !== 3 || p instanceof T.StorageBufferAttribute ||
        p instanceof T.InstancedBufferAttribute || g?.morphAttributes.position?.length ||
        (color && (color.count < p.count || color.itemSize < 3 || color instanceof T.StorageBufferAttribute)) ||
        (settings.diameter !== undefined && (!(settings.diameter > 0) || !Number.isFinite(settings.diameter))))) {
      return "effect-input";
    }
    const camera = this.camera!;
    if (!this.prepared) {
      this.prepared = true;
      if (camera.parent === null && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
      this.right.setFromMatrixColumn(camera.matrixWorld,0).normalize();
      this.up.setFromMatrixColumn(camera.matrixWorld,1).normalize();
    }
    const orthographic = camera instanceof T.OrthographicCamera;
    const pixel = 2 / (this.height * Math.abs(camera.projectionMatrix.elements[5]));
    const view = camera.matrixWorldInverse.elements;
    let mesh = this.batches.get(o);
    if (!mesh || mesh.instanceMatrix.count < count) {
      mesh?.dispose();
      this.quad ??= new T.PlaneGeometry(1,1);
      mesh = new T.InstancedMesh(this.quad, m, count);
      this.batches.set(o,mesh);
    }
    mesh.count = count;
    mesh.material = m;
    const width = color?.itemSize === 4 ? 4 : 3;
    if (!color) mesh.instanceColor = null;
    else if (!mesh.instanceColor || mesh.instanceColor.itemSize !== width) {
      mesh.instanceColor = new T.InstancedBufferAttribute(new Float32Array(mesh.instanceMatrix.count*width),width);
    }
    for (let i = 0; i < count; i++) {
      if (o instanceof T.Sprite) {
        center.setFromMatrixPosition(o.matrixWorld);
        scale.setFromMatrixScale(o.matrixWorld);
        if (!m.sizeAttenuation && !orthographic) {
          scale.multiplyScalar(-view[2]*center.x-view[6]*center.y-view[10]*center.z-view[14]);
        }
        const theta = (m as T.SpriteMaterial).rotation;
        const c = Math.cos(theta), s = Math.sin(theta);
        axisX.copy(this.right).multiplyScalar(c).addScaledVector(this.up,s).multiplyScalar(scale.x);
        axisY.copy(this.up).multiplyScalar(c).addScaledVector(this.right,-s).multiplyScalar(scale.y);
        center.addScaledVector(axisX,0.5-o.center.x).addScaledVector(axisY,0.5-o.center.y);
      } else {
        const k = idx ? idx.getX(i+first) : i+first;
        if (k >= p!.count || k < 0) return "effect-range";
        center.fromBufferAttribute(p!,k).applyMatrix4(o.matrixWorld);
        const depth = orthographic ? 1 : Math.abs(view[2]*center.x+view[6]*center.y+view[10]*center.z+view[14]);
        const diameter = settings.diameter ?? pixel * depth;
        axisX.copy(this.right).multiplyScalar(diameter);
        axisY.copy(this.up).multiplyScalar(diameter);
        if (color) {
          mesh.instanceColor!.setXYZ(i,color.getX(k),color.getY(k),color.getZ(k));
          if (width === 4) mesh.instanceColor!.setW(i,color.getW(k));
        }
      }
      axisZ.crossVectors(axisX,axisY).normalize();
      mesh.setMatrixAt(i,matrix.makeBasis(axisX,axisY,axisZ).setPosition(center));
    }
    return mesh;
  }

  dispose() {
    this.quad?.dispose();
    this.batches = new WeakMap();
    this.camera = undefined;
  }
}
