// Three refreshes every uniform of every draw while a pass writes velocity, although only the previous world matrix of
// an object that moves can differ. A street with a few cars in it then pays for all its houses on each frame. Tell
// Three's monitor about the ones standing still, and let its other checks (materials, geometry, lights, targets)
// decide as they do in a pass without velocity.
import * as THREE from "three/webgpu";

interface Drawn {
  object: THREE.Mesh;
  material: THREE.Material;
  getMonitor(): Monitor;
}
interface Monitor {
  needsVelocity(renderer: unknown): boolean;
}
interface Nodes {
  needsRefresh(draw: Drawn): number;
}
/** After a move, one more draw copies the resting place into the previous matrix. */
const SETTLED = 2;

export function steadyVelocity(renderer: THREE.WebGPURenderer) {
  const nodes = (renderer as unknown as { _nodes?: Nodes })._nodes;
  const original = nodes?.needsRefresh;
  if (THREE.REVISION !== "188" || !nodes || typeof original !== "function" || Object.hasOwn(nodes, "needsRefresh")) return;
  const places = new WeakMap<Drawn, { world: THREE.Matrix4; draws: number }>();
  const known = new WeakSet<Monitor>();
  let moving = true;
  const settled = (draw: Drawn) => {
    const o = draw.object as THREE.Mesh & { isInstancedMesh?: boolean; isBatchedMesh?: boolean; isSkinnedMesh?: boolean };
    // Other kinds have a previous pose of their own.
    if (!o.isMesh || o.isInstancedMesh || o.isBatchedMesh || o.isSkinnedMesh || o.morphTargetInfluences) return false;
    const place = places.get(draw);
    if (!place) {
      places.set(draw, { world: o.matrixWorld.clone(), draws: 0 });
      return false;
    }
    if (!place.world.equals(o.matrixWorld)) {
      place.world.copy(o.matrixWorld);
      place.draws = 0;
      return false;
    }
    return ++place.draws > SETTLED;
  };
  const watch = (monitor: Monitor) => {
    known.add(monitor);
    const needs = monitor.needsVelocity;
    if (typeof needs === "function") monitor.needsVelocity = r => moving && needs.call(monitor, r);
  };
  nodes.needsRefresh = function (draw) {
    const monitor = draw.getMonitor();
    if (!known.has(monitor)) watch(monitor);
    moving = !settled(draw);
    try {
      return original.call(this, draw);
    } finally {
      moving = true;
    }
  };
}
