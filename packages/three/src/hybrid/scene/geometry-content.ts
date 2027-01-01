import * as THREE from "three/webgpu";
import { stored } from "./attributes.ts";

let last = 0;
/** For the looks of one frame: a geometry that many meshes share is looked at once. */
export const newRound = () => ++last;

/** What is in a geometry, as numbers. No other geometry has the same ones, nor has this one after a change. Whoever makes
 * something of a geometry keeps the number that it was made of, and has nothing else to compare. */
export class GeometryContent {
  readonly geometry: THREE.BufferGeometry;
  /** Of its vertices and its triangles. */
  revision = 0;
  /** Of which corners make its triangles. */
  topology = 0;
  /** Of which attributes have them, whatever is written there. */
  attributes = 0;
  /** Of the surface that the history of its light belongs to: its triangles, unless compute makes others of the same
   * surface all the time (`TessellatedGeometry`). */
  surface = 0;
  /** three.js sends it with every draw, and nobody says whether it is another one. Each look finds a new revision. */
  dynamic = false;
  private round = 0;
  private position?: THREE.BufferAttribute;
  private index: THREE.BufferAttribute | null = null;
  private vertices = -1;
  private version = -1;
  private corners?: number;
  private indexVersion?: number;
  private width?: number;

  constructor(geometry: THREE.BufferGeometry) {
    this.geometry = geometry;
  }

  /** Before anyone asks for the numbers. */
  look(round = newRound()) {
    if (this.round === round) return this;
    this.round = round;
    const { index } = this.geometry, position = this.geometry.getAttribute("position") as THREE.BufferAttribute;
    const { version, count } = position, width = index?.array.BYTES_PER_ELEMENT;
    this.dynamic = position.usage === THREE.DynamicDrawUsage || index?.usage === THREE.DynamicDrawUsage;
    if (!this.attributes || position !== this.position || index !== this.index) this.attributes = ++last;
    const joined = this.topology > 0 && index === this.index && index?.version === this.indexVersion &&
      index?.count === this.corners && width === this.width && (!!index || count === this.vertices);
    if (!joined) this.topology = ++last;
    if (!joined || this.dynamic || position !== this.position || version !== this.version || count !== this.vertices) this.revision = ++last;
    const { surface } = this.geometry as { surface?: object };
    this.surface = surface ? surfaceOf(surface) : this.revision;
    this.position = position;
    this.version = version;
    this.vertices = count;
    this.index = index;
    this.indexVersion = index?.version;
    this.corners = index?.count;
    this.width = width;
    return this;
  }
}

const surfaces = new WeakMap<object, number>();
function surfaceOf(surface: object) {
  let number = surfaces.get(surface);
  if (!number) surfaces.set(surface, number = ++last);
  return number;
}

const contents = new WeakMap<THREE.BufferGeometry, GeometryContent>();

export function contentOf(geometry: THREE.BufferGeometry) {
  let content = contents.get(geometry);
  if (!content) contents.set(geometry, content = new GeometryContent(geometry));
  return content;
}

const spheres = new WeakMap<object, { version: number; sphere: THREE.Sphere }>();
/** Around the vertices as they are now. The sphere that a geometry has can be an older one, or that of an application. */
export function sphereOf(geometry: THREE.BufferGeometry) {
  const position = geometry.getAttribute("position") as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
  if (!position || stored(position)) return;
  const data = position instanceof THREE.InterleavedBufferAttribute ? position.data : position;
  // Some have their values on the GPU alone.
  if (data.usage !== THREE.StaticDrawUsage || data.array.length < data.count * (position === data ? position.itemSize : (data as THREE.InterleavedBuffer).stride)) return;
  let known = spheres.get(position);
  if (known?.version !== data.version) {
    const shell = new THREE.BufferGeometry().setAttribute("position", position);
    shell.computeBoundingSphere();
    spheres.set(position, known = { version: data.version, sphere: shell.boundingSphere! });
  }
  return known!.sphere;
}
