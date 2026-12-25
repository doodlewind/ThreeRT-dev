import * as THREE from "three/webgpu";
import { geometryIssue, materialIssue, transmits, type Surface } from "./scene/sections.ts";

type Draw = NonNullable<ReturnType<THREE.WebGPURenderer["getRenderObjectFunction"]>>;
type Candidate = { mesh: THREE.Mesh; material: THREE.Material; index: number; receives: boolean };

// Warm in the *actual* view. A compile on a synthetic camera can miss the
// material variants selected by lights, attachments or a hybrid context.
// A geometry group with zero vertices still goes through the public
// renderObject pipeline but cannot touch color, depth or visibility.
export class MaterialWarmup {
  private views = new WeakMap<THREE.Scene, WeakMap<THREE.Camera, number>>();
  private receiver?: Candidate;
  prepared = 0;

  reset() { this.views = new WeakMap(); }
  receives(o: THREE.Object3D, m: THREE.Material) {
    return this.receiver?.mesh === o && this.receiver.material === m && this.receiver.receives;
  }

  wrap(scene: THREE.Scene, camera: THREE.Camera, draw: Draw, hybrid = false, prepare: Draw = draw): Draw {
    if (scene.overrideMaterial) return draw;
    let done = this.views.get(scene);
    const mask = camera.layers.mask;
    const previous = done?.get(camera) ?? 0;
    if ((mask & ~previous) === 0) return draw;
    if (!done) this.views.set(scene,done = new WeakMap());
    let pending = true;
    return (object, s, c, geometry, material, group, lights, clip, id) => {
      if (pending && scene === s && c === camera && !scene.overrideMaterial) {
        pending = false;
        try {
          for (const item of this.candidates(scene,mask & ~previous)) {
            if (item.mesh === object && item.material === material) continue;
            this.receiver = hybrid ? item : undefined;
            prepare(item.mesh,s,c,item.mesh.geometry,item.material,
              { start:item.mesh.geometry.drawRange.start, count:0, materialIndex:item.index },lights,clip,id);
            this.prepared++;
          }
          done.set(camera,previous | mask);
        } finally { this.receiver = undefined; }
      }
      draw(object,s,c,geometry,material,group,lights,clip,id);
    };
  }

  // Prewarming is explicitly opt-in. Do not change visibility, transforms,
  // draw ranges or call a hidden mesh's gameplay render hooks.
  private candidates(scene: THREE.Scene, mask: number) {
    const items: Candidate[] = [];
    const visit = (o: THREE.Object3D) => {
      if (o.userData.threeRTPrewarm === false || (o as THREE.ClippingGroup).isClippingGroup) return;
      if (o instanceof THREE.Mesh && (o.layers.mask & mask) !== 0 &&
          !(o instanceof THREE.InstancedMesh || o instanceof THREE.SkinnedMesh || o instanceof THREE.BatchedMesh) &&
          o.onBeforeRender === THREE.Object3D.prototype.onBeforeRender &&
          o.onAfterRender === THREE.Object3D.prototype.onAfterRender &&
          !o.geometry.indirect && !geometryIssue(o)) {
        const all = Array.isArray(o.material) ? o.material : [o.material];
        for (let index=0;index<all.length;index++) {
          const m = all[index] as Surface;
          if (!m?.isNodeMaterial || !m.visible || m.userData.threeRTPrewarm === false ||
              m.positionNode || m.vertexNode || m.displacementMap || m.backdropNode || transmits(m) ||
              m.onBeforeRender !== THREE.Material.prototype.onBeforeRender) continue;
          items.push({mesh:o,material:m,index,receives:!materialIssue(m,true) && !o.userData.threeRTComposite});
        }
      }
      for (const child of o.children) visit(child);
    };
    visit(scene);
    return items;
  }
}
