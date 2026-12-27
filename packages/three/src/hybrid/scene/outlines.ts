// An outline is often a second copy of a mesh, a bit larger, of which only the back faces are drawn. The camera looks
// through its front at the mesh. The rays of the mesh start inside it, so that they would all end on the outline.
import * as THREE from "three/webgpu";
import { drawInstances } from "./attributes.ts";

interface Drawn {
  o: THREE.Mesh;
  mask: number;
  faces?: number;
  triangles: number;
  shadowOnly?: boolean;
  batch?: unknown;
  batched?: unknown;
  parts: { side: THREE.Side; vertex?: { name: string }; diagnostic?: unknown }[];
}

const back = ({ side }: { side: THREE.Side }) => side === THREE.BackSide;

/** How far an outline can be from the mesh, as a part of its own diagonal. */
const REACH = 0.15;

const boxes = new WeakMap<THREE.BufferGeometry, { position: unknown; version: number; box: THREE.Box3 }>();
/** (The geometry's own `boundingBox` is not set here: three.js would trust it after a change of the vertices.) */
function boxOf(geometry: THREE.BufferGeometry) {
  const position = geometry.getAttribute("position");
  const { version } = position instanceof THREE.InterleavedBufferAttribute ? position.data : position;
  let entry = boxes.get(geometry);
  if (entry?.position !== position || entry.version !== version)
    boxes.set(geometry, entry = { position, version, box: new THREE.Box3().setFromBufferAttribute(position as THREE.BufferAttribute) });
  return entry.box;
}

const world = new THREE.Matrix4(), copy = new THREE.Matrix4(), size = new THREE.Vector3();
type Place = [x: THREE.Vector3, y: THREE.Vector3, z: THREE.Vector3, center: THREE.Vector3];
const place = (): Place => [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
const outer = place(), inner = place();

/** The edges and the center of the mesh's box in the world. Of copies it is that of the first. False if the center is
 * further than `reach` from that of the other place. */
function placeOf(o: THREE.Mesh, [x, y, z, center]: Place, other?: Place, reach = 0) {
  const box = boxOf(o.geometry);
  world.copy(o.matrixWorld);
  if (o instanceof THREE.InstancedMesh) {
    o.getMatrixAt(0, copy);
    world.multiply(copy);
  }
  box.getCenter(center).applyMatrix4(world);
  if (other && center.distanceToSquared(other[3]) > reach * reach) return false;
  world.extractBasis(x, y, z);
  box.getSize(size);
  x.multiplyScalar(size.x);
  y.multiplyScalar(size.y);
  z.multiplyScalar(size.z);
  return true;
}

/** Whether two draws can have the same shape, and the second is no outline itself. */
const alike = (a: Drawn, b: Drawn) => a.triangles === b.triangles && !b.shadowOnly && !b.batched && !b.batch && !b.parts.every(back) &&
  drawInstances(a.o) === drawInstances(b.o);

/** Whether `a`, whose place is in `outer`, lies around `b`: in the same place but larger, or with vertices that move otherwise. */
function around(a: Drawn, b: Drawn) {
  const reach = REACH * Math.hypot(outer[0].length(), outer[1].length(), outer[2].length());
  if (!placeOf(b.o, inner, outer, reach)) return false;
  // Two sheets with a color for each side have the same place and the same program.
  let larger = a.parts[0].vertex?.name !== b.parts[0].vertex?.name;
  for (let i = 0; i < 3; i++) {
    if (outer[i].distanceTo(inner[i]) > reach) return false;
    const difference = outer[i].length() - inner[i].length(), least = 1e-3 * inner[i].length();
    if (difference < -least) return false;
    if (difference > least) larger = true;
  }
  return larger;
}

/** Where in the list the mesh of an outline was in the last frame. */
const places = new WeakMap<THREE.Mesh, number>();

/** Takes the outlines among the draws of a frame out of the way of all rays but those for the shadows they cast.
 * `backs` are the places in the list of those that may be one. `userData.threeRTTraced` is the application's own word. */
export function setOutlinesApart<D extends Drawn>(draws: D[], backs: readonly number[], found?: (outline: D) => void) {
  // Outlines mostly come in the order of the meshes.
  let next = 0;
  for (const at of backs) {
    const draw = draws[at];
    if (draw.batch || draw.batched || draw.shadowOnly || draw.o.userData.threeRTTraced !== undefined || !draw.parts.every(back)) continue;
    const first = places.get(draw.o) ?? next;
    let placed = false;
    for (let k = 0; k < draws.length; k++) {
      const i = (first + k) % draws.length;
      if (i === at || !alike(draw, draws[i])) continue;
      if (!placed) placeOf(draw.o, outer);
      placed = true;
      if (!around(draw, draws[i])) continue;
      // (The draw itself can be the cached one of its mesh.)
      draws[at] = { ...draw, mask: draw.mask & 1, faces: 0 };
      found?.(draw);
      places.set(draw.o, i);
      next = i + 1;
      break;
    }
  }
}
