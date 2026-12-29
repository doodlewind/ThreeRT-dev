import * as THREE from "three/webgpu";
import { MOVERS_ANYWHERE, moverCapacity, type ViewParams } from "../shared/view.ts";

// Where a prepared scene has its light in a file, rays only look for those who move through it (`stillOcclusion`), and they
// are in few places. A ball around each of them tells a pixel whether there is anybody to look for.

type Drawn = { o: THREE.Mesh; geometry: THREE.BufferGeometry; mask: number; batched?: unknown; batch?: unknown };

const ball = new THREE.Sphere(), box = new THREE.Box3(), point = new THREE.Vector3();
/** Flesh and clothes around the bones, as a share of the size of the whole skeleton. */
const FLESH = 1.35;

/** A ball around a mesh in the world as three.js culls it, or nothing if there is none to rely on. */
function around(o: THREE.Mesh, geometry: THREE.BufferGeometry): THREE.Sphere | undefined {
  if (o instanceof THREE.SkinnedMesh) {
    // The geometry says where it was modelled, the bones where it is.
    box.makeEmpty();
    for (const { matrixWorld: { elements: m } } of o.skeleton.bones) box.expandByPoint(point.set(m[12]!, m[13]!, m[14]!));
    box.getBoundingSphere(ball);
    ball.radius *= FLESH;
    return ball.radius > 0 ? ball : undefined;
  }
  if (o instanceof THREE.InstancedMesh) return;
  const own = o.geometry.boundingSphere ?? geometry.boundingSphere;
  if (!own) o.geometry.computeBoundingSphere();
  ball.copy(own ?? o.geometry.boundingSphere!).applyMatrix4(o.matrixWorld);
  return ball.radius > 0 ? ball : undefined;
}

/** Writes the balls around everything that these rays can meet: bit 2 of the masks. One inside of another is left out. */
export function writeMovers(params: ViewParams, drawn: Iterable<Drawn>) {
  const { movers } = params;
  let count = 0;
  next: for (const { o, geometry, mask, batched, batch } of drawn) {
    if (!(mask & 2)) continue;
    const found = batched || batch ? undefined : around(o, geometry);
    if (!found) { params.moverCount = MOVERS_ANYWHERE; return; }
    const { center: { x, y, z }, radius: r } = found;
    for (let i = 0; i < count; i++) {
      const at = 4 * i, apart = Math.hypot(movers[at]! - x, movers[at + 1]! - y, movers[at + 2]! - z);
      if (apart + r <= movers[at + 3]!) continue next;
      if (apart + movers[at + 3]! <= r) { movers.set([x, y, z, r], at); continue next; }
    }
    if (count === moverCapacity) { params.moverCount = MOVERS_ANYWHERE; return; }
    movers.set([x, y, z, r], 4 * count++);
  }
  params.moverCount = count;
}
