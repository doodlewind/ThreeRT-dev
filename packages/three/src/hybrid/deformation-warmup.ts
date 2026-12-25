import * as THREE from "three/webgpu";
import { transmits, type Surface } from "./scene/sections.ts";
import type { HybridStats } from "./settings/options.ts";

type Draw = NonNullable<ReturnType<THREE.WebGPURenderer["getRenderObjectFunction"]>>;
type Work = {
  mesh: THREE.Mesh;
  material: Surface;
  version: number;
  geometry: THREE.BufferGeometry;
  buffer: THREE.StorageBufferAttribute;
  position: Surface["positionNode"];
  displacement: Surface["displacementMap"];
  normal?: THREE.Material;
  done: boolean;
  gap: number;
  frame: number;
};

function matches(item: Work, mesh: THREE.Mesh, m: Surface) {
  return mesh.material === m && item.material === m && item.version === m.version &&
    item.geometry === mesh.geometry && item.position === m.positionNode && item.displacement === m.displacementMap;
}

function allowed(mesh: THREE.Mesh, m: Surface, scene: THREE.Scene) {
  if (!mesh.frustumCulled || mesh.geometry.indirect || !m.visible || m.transparent || m.vertexNode ||
      m.backdropNode || transmits(m) || !(m.positionNode || m.displacementMap) ||
      m.userData.threeRTPrewarm === false || m.onBeforeRender !== THREE.Material.prototype.onBeforeRender ||
      mesh.onBeforeRender !== THREE.Object3D.prototype.onBeforeRender ||
      mesh.onAfterRender !== THREE.Object3D.prototype.onAfterRender) return false;
  for (let o: THREE.Object3D | null = mesh; o; o = o.parent) {
    if (!o.visible || o.userData.threeRTPrewarm === false ||
        (o as THREE.ClippingGroup).isClippingGroup || (o as THREE.BundleGroup).isBundleGroup) return false;
    if (o === scene) return true;
  }
  return false;
}

// Choose a single stage from this frame's live deformation buffers. Never
// retain a queue of objects that could be removed or rebound before use.
export class DeformationWarmup {
  private readonly budget: number;
  private debt = 0;
  private readonly records = new Map<THREE.Object3D, Work>();
  private frame = 0;
  private mask = 0;
  private key = "";
  private readonly frustum = new THREE.Frustum();
  private readonly projection = new THREE.Matrix4();
  private readonly sphere = new THREE.Sphere();
  private readonly eye = new THREE.Vector3();
  private extent = 0;
  private best = Infinity;
  private next?: Work;
  readonly retained = new Set<THREE.Material>();

  constructor(budget: number) {
    this.budget = budget;
  }

  begin(scene: THREE.Scene, camera: THREE.Camera, view: string) {
    const key = [scene.id, camera.id, camera.layers.mask, view].join("/");
    if (key !== this.key) {
      this.key = key;
      this.records.clear();
    }
    this.frame++;
    this.mask = camera.layers.mask;
    this.next = undefined;
    this.best = Infinity;
    this.retained.clear();
    this.debt = Math.max(0, this.debt - this.budget);
    this.projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projection, camera.coordinateSystem, camera.reversedDepth);
    this.eye.setFromMatrixPosition(camera.matrixWorld);
    this.extent = (camera as THREE.OrthographicCamera).isOrthographicCamera
      ? 1 / Math.abs(camera.projectionMatrix.elements[5]) : 0;
  }

  consider(scene: THREE.Scene, mesh: THREE.Mesh, buffer: THREE.StorageBufferAttribute) {
    const m = mesh.material as Surface;
    if (!(mesh.layers.mask & this.mask) || !allowed(mesh, m, scene)) return;
    let item = this.records.get(mesh);
    if (!item || item.buffer !== buffer || !matches(item, mesh, m)) {
      item = {
        mesh, material: m, version: m.version, geometry: mesh.geometry, buffer, position: m.positionNode,
        displacement: m.displacementMap, done: false, gap: 0, frame: this.frame,
      };
      this.records.set(mesh, item);
    }
    item.frame = this.frame;
    if (item.normal) this.retained.add(item.normal);
    if (item.done || this.debt > 0) return;
    // Never compute bounds here. Three populates these for culling, including
    // the aggregate sphere on InstancedMesh. Missing bounds can wait a frame.
    const local = "boundingSphere" in mesh ? (mesh as THREE.InstancedMesh).boundingSphere : mesh.geometry.boundingSphere;
    if (!local || local.isEmpty()) return;
    const sphere = this.sphere.copy(local).applyMatrix4(mesh.matrixWorld);
    let outside = 0;
    for (const plane of this.frustum.planes)
      outside = Math.max(outside, -plane.distanceToPoint(sphere.center) - sphere.radius);
    const gap = outside / (this.extent || this.eye.distanceTo(sphere.center));
    const closing = Math.max(0, item.gap - gap);
    item.gap = gap;
    // Favor objects approaching an edge and finish a partly prepared pair.
    const score = Math.max(gap * 0.5, gap - closing * 8) * (item.normal ? 0.75 : 1);
    if (!(gap > 0 && score < 0.08 && score < this.best)) return;
    this.best = score;
    this.next = item;
  }

  drawn(mesh: THREE.Object3D, normal: THREE.Material) {
    const item = this.records.get(mesh);
    if (item?.frame === this.frame) {
      item.normal = normal;
      item.done = true;
    }
  }

  // Retaining a mesh in application code must not pin an old deformation
  // buffer or a prepass variant that disappeared from the ray scene.
  end() {
    this.next = undefined;
    this.retained.clear();
    for (const [mesh, item] of this.records) {
      if (item.frame !== this.frame) this.records.delete(mesh);
    }
  }

  clear() {
    this.records.clear();
    this.end();
  }

  wrap(scene: THREE.Scene, camera: THREE.Camera, draw: Draw, lit: boolean, stats: HybridStats,
       prepare: (mesh: THREE.Mesh, material: THREE.Material, lights: Parameters<Draw>[6]) => THREE.Material | undefined): Draw {
    const item = this.next;
    if (!item || !!item.normal !== lit) return draw;
    return (o, s, c, g, m, group, lights, clip, id) => {
      if (item === this.next && s === scene && c === camera && id == null && !scene.overrideMaterial) {
        this.next = undefined;
        const { mesh, material } = item;
        if (!item.done && o !== mesh && matches(item, mesh, material) &&
            mesh.layers.test(camera.layers) && allowed(mesh, material, scene)) {
          const start = performance.now();
          const result = prepare(mesh, material, lights);
          // A node graph builds atomically. Charge any overrun against future
          // frames rather than attempting to yield inside Three's live view.
          stats.materialWarmupMs = performance.now() - start;
          this.debt += stats.materialWarmupMs;
          // An unavailable builder should not starve other candidates.
          item.done = lit || !result;
          if (result) {
            stats.prewarmedStages++;
            if (!lit) item.normal = result;
          }
        }
      }
      draw(o, s, c, g, m, group, lights, clip, id);
    };
  }
}
