/// <reference types="@webgpu/types" />
import * as THREE from "three/webgpu";
import { nativeBackend } from "../three-compat.ts";
import { integrateNormals, type HeightField } from "./heights.ts";
import { columnAt, TessellatedGeometry } from "./geometry.ts";
import { ASIDE, edgeLevel, Kernels, MAX_LEVEL, P, PARAM_BYTES, PATCH_GROUP, STATE_WORDS, STEPS, type Step } from "./kernels.ts";
import { patches, prepareSurface, type Cell, type Surface } from "./topology.ts";
import { reliefOf, type Relief } from "./relief.ts";
import { Wires } from "./wires.ts";

export interface TessellationOptions {
  /** The length that an edge should have in the picture, in pixels. Default 6. */
  pixelsPerEdge?: number;
  /** All that the camera and the rays may get, in triangles. Where a view wants more, every edge gets longer. Default 1,000,000. */
  maxTriangles?: number;
  /** Raise every surface whose normal map tiles, by the relief that the map stands for. Without it only those with a
   *  `displacementMap` or with settings of their own (`userData.threeRTTessellation`). Default false. */
  normalMaps?: boolean;
  /** How much deeper than their normal maps say. Default 1. */
  depth?: number;
  /** Relief of normal maps ends so many units from the camera. Default 40. */
  distance?: number;
  /** Relief of normal maps begins this far from where the surface ends or folds. Default 0.02 units. */
  seam?: number;
  /** Large meshes are made in cells of this size, of which only the near ones change as the camera moves. Default 8 units. */
  cell?: number;
}

export interface TessellationStats {
  /** Meshes with relief, and those of them that are near enough to have triangles made. */
  meshes: number;
  active: number;
  /** Cells that have triangles of their own, and those that were made in this frame. */
  cells: number;
  updated: number;
  /** Triangles of the source in these cells, and what the GPU made of them (a few frames ago). */
  patches: number;
  triangles: number;
  /** Levels that the budget takes off every edge: zero, or less than that. */
  bias: number;
  bytes: number;
  /** Meshes that ask for it and cannot have it, by reason. */
  skipped: Record<string, number>;
}

/** `blocks` has the mesh as it is, in pieces of many cells. */
type Prepared = { key: string; surface: Surface; source: GPUBuffer; blocks: THREE.BufferGeometry[] };

/** What the GPU has of a cell. */
interface Tile {
  patches: GPUBuffer; levels: GPUBuffer; offsets: GPUBuffer; state: GPUBuffer; params: GPUBuffer;
  geometry: TessellatedGeometry;
  groups: Partial<Record<Step, GPUBindGroup>>;
}

class Part {
  readonly cell: Cell;
  readonly mesh: THREE.Mesh;
  readonly count: number;
  tile?: Tile;
  /** Triangles and vertices for each step down, at `floor`. */
  totals = new Uint32Array(STEPS * 2);
  floor = 0;
  idle = 0;
  roomy = 0;
  dirty = true;
  /** It is to have triangles, and `totals` is an estimate. */
  known = false;
  constructor(cell: Cell, mesh: THREE.Mesh) {
    this.cell = cell;
    this.mesh = mesh;
    this.count = cell.index.length / 3;
  }
}

/** `GPUBufferUsage`, which is not there before a page has WebGPU: STORAGE | COPY_DST | COPY_SRC, and so on. */
const usage = { storage: 0x80 | 0x08 | 0x04, uniform: 0x40 | 0x08, read: 0x01 | 0x08 };
const PIXEL_DEEP = 0.75;
/** The most triangles or vertices of one cell: a dispatch has no more groups of 64. */
const MOST = 65535 * 64;
/** So many frames after a cell was last near it lets go of its buffers. */
const IDLE = 120;
/** Radians beyond the corners of the picture up to which everything is as fine as in it, those after which it is not, and how far
 *  the camera turns before that is looked at again. */
const MARGIN = 0.16, BEYOND = 0.55, TURN = 0.06;
/** Nothing is made again until the camera has gone this share of its distance to the nearest surface: vertices would slide by
 *  0.04 of a level, a fraction of a pixel. */
const STILL = 0.03;

/** Cells that lie together. One draw has all of them that are as in the mesh: `still`, or `rest` without those that have
 *  triangles of their own. */
interface Block { mesh: THREE.Mesh; still: THREE.BufferGeometry; parts: Part[]; rest?: THREE.BufferGeometry; left: string }

/** A mesh with relief. */
class Raised {
  readonly mesh: THREE.Mesh;
  relief: Relief;
  prepared?: Prepared;
  parts: Part[] = [];
  blocks: Block[] = [];
  /** The material without its displacement, for the triangles that have it already. */
  flat?: { of: THREE.Material; material: THREE.Material };
  field?: HeightField;
  values: number[] = [];
  readonly world = new THREE.Matrix4();
  scale = 1;
  reach = 0;
  amplitude = 0;
  active = false;
  seen = 0;
  constructor(mesh: THREE.Mesh, relief: Relief) { this.mesh = mesh; this.relief = relief; }
}

const sphere = new THREE.Sphere(), size = new THREE.Vector2(), eye = new THREE.Vector3(), local = new THREE.Vector3(), inverse = new THREE.Matrix4(), way = new THREE.Vector3(), eye2 = new THREE.Vector3(), white = new WeakMap<GPUDevice, GPUTexture>();

export class AdaptiveTessellation {
  readonly renderer: THREE.WebGPURenderer;
  readonly options: Required<TessellationOptions>;
  readonly stats: TessellationStats = { meshes: 0, active: 0, cells: 0, updated: 0, patches: 0, triangles: 0, bias: 0, bytes: 0, skipped: {} };
  private on = true;
  private readonly raised = new Map<THREE.Mesh, Raised>();
  private readonly shapes = new WeakMap<THREE.BufferGeometry, Prepared>();
  private readonly fields = new WeakMap<THREE.Texture, { version: number; field?: HeightField }>();
  private readonly parts = new THREE.Group();
  private readonly wires: Wires;
  private kernels?: Kernels;
  private frame = 0;
  private bias = 0;
  /** Where the camera is, and where it was when the far cells were made. */
  private readonly near = new THREE.Vector3(Infinity);
  private readonly far = new THREE.Vector3(Infinity);
  private density = 0;
  /** Where it looked when that last counted, and the cosines of the angles between which surfaces leave the picture. */
  private readonly look = new THREE.Vector3();
  private inner = -2;
  private outer = -3;
  private reading = 0;
  private view?: { scene: THREE.Object3D; camera: THREE.Camera; frame: number };
  private swapped = 0;
  private readonly restore: (() => void)[] = [];

  constructor(renderer: THREE.WebGPURenderer, options: TessellationOptions = {}) {
    this.renderer = renderer;
    const { pixelsPerEdge = 6, maxTriangles = 1e6, normalMaps = false, depth = 1, distance = 40, seam = 0.02, cell = 8 } = options;
    for (const [name, value] of Object.entries({ pixelsPerEdge, maxTriangles, distance, cell })) {
      if (!(value > 0)) throw new RangeError(`Expected ${name} above zero`);
    }
    if (!(seam >= 0)) throw new RangeError("Expected a seam from zero on");
    this.options = { pixelsPerEdge, maxTriangles, normalMaps, depth, distance, seam, cell };
    this.parts.matrixAutoUpdate = this.parts.matrixWorldAutoUpdate = false;
    this.parts.name = "ThreeRT tessellation";
    this.wires = new Wires(renderer);
  }

  /** Off, every mesh is drawn as it is. It can change at any time. */
  get enabled() { return this.on; }
  set enabled(value: boolean) { this.on = value; }
  /** Draws the edges of the triangles that the GPU has made. */
  get wireframe() { return this.wires.visible; }
  set wireframe(value: boolean) { if (value !== this.wires.visible) { this.wires.visible = value; for (const r of this.raised.values()) for (const p of r.parts) p.dirty = true; } }

  /** Makes everything that the first frames would wait for. */
  async prepare(scene: THREE.Object3D, camera: THREE.Camera) {
    scene.updateMatrixWorld();
    camera.updateMatrixWorld();
    this.collect(scene, camera);
    await Promise.all([...this.raised.values()].map(r => this.heights(r)));
    for (const r of this.raised.values()) { this.place(r); if (this.nearest(r, eye.setFromMatrixPosition(camera.matrixWorld)) < r.reach) this.shape(r); }
  }

  /** Draws with the raised meshes in the places of the others. */
  during<Result>(scene: THREE.Object3D, camera: THREE.Camera, draw: () => Result): Result {
    if (!this.on || this.swapped || !(scene as THREE.Scene).isScene || !nativeBackend(this.renderer).device) return draw();
    this.update(scene, camera);
    this.swap(scene);
    let later = false;
    try {
      const result = draw();
      if (result instanceof Promise) { later = true; return result.finally(() => this.back()) as Result; }
      return result;
    } finally {
      if (!later) this.back();
    }
  }

  private swap(scene: THREE.Object3D) {
    this.swapped++;
    const { restore, parts } = this;
    parts.children.length = 0;
    for (const r of this.raised.values()) {
      if (!r.active) continue;
      const { mesh } = r, { geometry, material } = mesh;
      restore.push(() => { mesh.geometry = geometry; mesh.material = material; });
      const drawn = this.materialOf(r);
      const draw = (o: THREE.Mesh, shape: THREE.BufferGeometry) => {
        o.geometry = shape;
        o.material = drawn;
        if (o === mesh) return;
        o.matrixWorld = mesh.matrixWorld;
        o.layers.mask = mesh.layers.mask;
        o.castShadow = mesh.castShadow; o.receiveShadow = mesh.receiveShadow;
        o.renderOrder = mesh.renderOrder; o.frustumCulled = mesh.frustumCulled; o.userData = mesh.userData;
        o.onBeforeRender = mesh.onBeforeRender; o.onAfterRender = mesh.onAfterRender;
        parts.children.push(o);
        o.parent = parts;
      };
      for (const block of r.blocks) {
        const tiles = block.parts.filter(p => p.tile), all = tiles.length === block.parts.length;
        // The mesh itself is drawn in any case.
        if (block.parts.length > 1 ? !all || block.mesh === mesh : !all) draw(block.mesh, tiles.length ? rest(block) : block.still);
        for (const { mesh: o, tile } of tiles) {
          draw(o, tile!.geometry);
          if (this.wires.visible) {
            const lines = this.wires.of(tile!.geometry, mesh);
            parts.children.push(lines);
            lines.parent = parts;
          }
        }
      }
    }
    if (!parts.children.length) return;
    // Nobody hears of it: the scene is as it was when the frame is over.
    scene.children.push(parts);
    parts.parent = scene;
    restore.push(() => {
      const at = scene.children.lastIndexOf(parts);
      if (at >= 0) scene.children.splice(at, 1);
      parts.parent = null;
    });
  }
  private back() {
    this.swapped--;
    for (let undo = this.restore.pop(); undo; undo = this.restore.pop()) undo();
  }

  private materialOf(r: Raised) {
    const material = r.mesh.material as THREE.MeshPhysicalNodeMaterial;
    if (!material.displacementMap) return material;
    if (r.flat?.of !== material) {
      // (An object that has not heard a listener has no list of them to share.)
      material.addEventListener("dispose", nothing);
      r.flat = { of: material, material: Object.create(material, { displacementMap: { value: null, enumerable: true, writable: true } }) as THREE.Material };
    }
    return r.flat!.material;
  }

  /** Finds the meshes with relief, and lets go of what has left. */
  private collect(scene: THREE.Object3D, camera: THREE.Camera) {
    const { stats, raised } = this, skipped: Record<string, number> = {};
    this.frame++;
    stats.meshes = 0;
    const visit = (o: THREE.Object3D) => {
      if (!o.visible) return;
      if ((o as THREE.Mesh).isMesh && o.layers.test(camera.layers)) {
        const mesh = o as THREE.Mesh, relief = reliefOf(mesh, this.options);
        if (typeof relief === "string") skipped[relief] = (skipped[relief] ?? 0) + 1;
        else if (relief) {
          let r = raised.get(mesh);
          if (!r) raised.set(mesh, r = new Raised(mesh, relief));
          r.relief = relief;
          r.seen = this.frame;
          stats.meshes++;
        }
      }
      for (const child of o.children) visit(child);
    };
    visit(scene);
    stats.skipped = skipped;
    for (const [mesh, r] of raised) {
      if (r.seen === this.frame) continue;
      r.active = false;
      if (this.frame - r.seen > IDLE) { for (const p of r.parts) this.release(p); raised.delete(mesh); }
    }
  }

  /** The heights of a mesh, once they are there. */
  private heights(r: Raised): Promise<void> | undefined {
    const { texture, kind } = r.relief;
    if (kind !== "normals" || !texture) { r.field = undefined; return; }
    const known = this.fields.get(texture);
    if (known?.version === texture.version) { r.field = known.field; return; }
    const image = texture.image as { width?: number } | null;
    if (!image?.width) return;
    const entry: { version: number; field?: HeightField } = { version: texture.version, field: known?.field };
    this.fields.set(texture, entry);
    this.renderer.initTexture(texture);
    const backend = nativeBackend(this.renderer);
    return integrateNormals(backend.device!, backend.get(texture).texture).then(field => {
      known?.field?.texture.destroy();
      entry.field = r.field = field;
    }, cause => { console.warn("ThreeRT: no heights from a normal map:", cause); });
  }

  /** Where the relief of a mesh ends, and how deep it is. */
  private place(r: Raised) {
    const { mesh, relief, field } = r, { matrixWorld } = mesh;
    r.scale = matrixWorld.getMaxScaleOnAxis();
    if (!r.world.equals(matrixWorld)) { r.world.copy(matrixWorld); for (const p of r.parts) p.dirty = true; }
    let deep = 0;
    if (relief.kind === "map") deep = Math.max(Math.abs(relief.bias), Math.abs(relief.scale + relief.bias)) * r.scale;
    else if (relief.kind === "normals") {
      if (!field) { r.reach = 0; return; }
      // Before the surface is measured a unit of uv counts as two metres.
      deep = Math.max(-field.low, field.high) * this.unitsPerMap(r, 2) * r.scale * relief.scale;
    }
    r.amplitude = deep;
    const visible = relief.smooth ? Infinity : deep * this.density * this.options.pixelsPerEdge / PIXEL_DEEP;
    r.reach = Math.min(visible, relief.kind === "map" && !Number.isFinite(relief.distance) ? 1e5 : relief.distance === Infinity ? this.options.distance : relief.distance);
  }
  /** Units of length in one unit of the map. */
  private unitsPerMap({ prepared, relief: { texture } }: Raised, otherwise = 0) {
    if (texture?.matrixAutoUpdate) texture.updateMatrix();
    const m = texture?.matrix.elements;
    return (prepared?.surface.unitsPerUV ?? otherwise) / (m ? Math.sqrt(Math.abs(m[0] * m[4] - m[1] * m[3])) || 1 : 1);
  }

  private nearest(r: Raised, from: THREE.Vector3) {
    const g = r.mesh.geometry;
    if (!g.boundingSphere) g.computeBoundingSphere();
    sphere.copy(g.boundingSphere!).applyMatrix4(r.mesh.matrixWorld);
    return Math.max(0, sphere.distanceToPoint(from));
  }

  /** How far the nearest cell is, by its box: a camera over a street is inside of the street's sphere. */
  private clearance(r: Raised, from: THREE.Vector3) {
    local.copy(from).applyMatrix4(inverse.copy(r.world).invert());
    let least = Infinity;
    for (const { cell } of r.parts) least = Math.min(least, cell.box.distanceToPoint(local));
    return Math.max(0, least * r.scale - r.amplitude);
  }

  /** The mesh as patches in cells. Takes a moment the first time. */
  private shape(r: Raised) {
    const { mesh, relief } = r, { geometry: g } = mesh, s = r.scale || 1;
    const position = g.getAttribute("position") as THREE.BufferAttribute, uv = relief.texture?.channel ? "uv" + relief.texture.channel : "uv";
    const seam = relief.seam / s, version = (position as unknown as { data?: { version: number } }).data?.version ?? position.version;
    const cell = this.options.cell / s;
    const key = [version, g.index?.version, g.drawRange.start, g.drawRange.count, seam, uv, cell].join();
    if (r.prepared?.key === key && this.shapes.get(g) === r.prepared) return true;
    let prepared = this.shapes.get(g);
    if (prepared?.key !== key) {
      const surface = prepareSurface(g, { maxEdge: Math.min(cell, 1.5 / s * Math.max(1, this.options.pixelsPerEdge / 6)), cell, seam, uv });
      if (relief.texture && !surface.unitsPerUV) return false;
      const { device } = nativeBackend(this.renderer);
      const source = device!.createBuffer({ label: "ThreeRT tessellation source", size: Math.max(16, surface.vertices.byteLength), usage: usage.storage });
      device!.queue.writeBuffer(source, 0, surface.vertices as Float32Array<ArrayBuffer>);
      prepared = { key, surface, source, blocks: stills(g, surface) };
      this.shapes.set(g, prepared);
    }
    for (const p of r.parts) this.release(p);
    r.prepared = prepared;
    const another = () => {
      const o = new THREE.Mesh(g, mesh.material);
      o.name = mesh.name;
      o.matrixAutoUpdate = o.matrixWorldAutoUpdate = false;
      o.matrixWorld = mesh.matrixWorld;
      return o;
    };
    // The mesh itself stands for the first block. A cell that is alone in a block shares its object.
    r.blocks = prepared.blocks.map((still, k) => ({ still, mesh: k ? another() : mesh, parts: [], left: "" }));
    const sizes = new Map<number, number>();
    for (const { block } of prepared.surface.cells) sizes.set(block, (sizes.get(block) ?? 0) + 1);
    r.parts = prepared.surface.cells.map(c => {
      const block = r.blocks[c.block], part = new Part(c, sizes.get(c.block) === 1 ? block.mesh : another());
      block.parts.push(part);
      return part;
    });
    return true;
  }

  private release(p: Part) {
    const { tile } = p;
    if (!tile) return;
    p.tile = undefined;
    this.wires.release(tile.geometry);
    tile.geometry.dispose();
    for (const b of [tile.patches, tile.levels, tile.offsets, tile.state, tile.params]) b.destroy();
  }

  /** Brings all triangles up to date for a camera. The renderer does it before it draws. */
  update(scene: THREE.Object3D, camera: THREE.Camera) {
    const { view, renderer, stats } = this, now = renderer.info.frame;
    // Other cameras of the same frame, such as those of mirrors, see what was made for the main one.
    if (view && view.scene === scene && view.camera !== camera && now - view.frame <= 1) return;
    this.view = { scene, camera, frame: now };
    if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
    if (!camera.parent && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
    const target = renderer.getRenderTarget(), height = target?.height ?? renderer.getDrawingBufferSize(size).y;
    // (An orthographic camera has the same pixels at every distance.)
    const flat = (camera as THREE.OrthographicCamera).isOrthographicCamera;
    const density = camera.projectionMatrix.elements[5] * height / 2 / this.options.pixelsPerEdge * (flat ? 1e6 : 1);
    this.collect(scene, camera);
    eye.setFromMatrixPosition(camera.matrixWorld);
    if (flat) eye.addScaledVector(new THREE.Vector3(0, 0, 1).transformDirection(camera.matrixWorld), 1e6);

    let all = false;
    if (Math.abs(density / this.density - 1) > 0.01 || !this.density) { this.density = density; all = true; }
    const { cell } = this.options, around = cell * 0.75;
    // Of the shapes that are not cut yet, one in a frame.
    let cut = false, closest = Infinity;
    for (const r of this.raised.values()) {
      r.active = false;
      if (r.seen !== this.frame) continue;
      this.heights(r);
      this.place(r);
      const d = this.nearest(r, eye);
      if (!(d < r.reach + r.amplitude)) { this.fade(r); continue; }
      const fresh = !r.prepared || this.shapes.get(r.mesh.geometry) !== r.prepared;
      if (fresh && cut && !this.shapes.has(r.mesh.geometry)) continue;
      if (fresh) cut = true;
      if (!this.shape(r)) { stats.skipped["no-uv"] = (stats.skipped["no-uv"] ?? 0) + 1; continue; }
      this.place(r);
      r.active = true;
      if (this.values(r)) for (const p of r.parts) p.dirty = true;
      closest = Math.min(closest, this.clearance(r, eye));
    }
    const far = !(this.far.distanceTo(eye) <= around * 0.05), moved = far || !(this.near.distanceTo(eye) <= Math.max(0.002, closest * STILL));
    if (far) { this.far.copy(eye); all = true; }
    if (moved) this.near.copy(eye);
    const turned = this.turn(camera);
    // Cells that come in count before there is anything on the GPU, so that they fit.
    for (const r of this.raised.values()) if (r.active) for (const p of r.parts) {
      if (p.tile) continue;
      p.known = this.reached(r, p);
      if (p.known) this.estimate(r, p);
    }
    const { totals, jump } = this.budget();
    if (jump) all = true;

    const due: [Raised, Part][] = [];
    stats.active = stats.cells = stats.patches = stats.bytes = 0;
    for (const r of this.raised.values()) {
      if (!r.active) continue;
      stats.active++;
      let any = false;
      for (const p of r.parts) {
        if (!this.reached(r, p)) {
          if (p.tile && ++p.idle > IDLE) this.release(p);
          // What is out of reach has to be flat at once, or its neighbour would not meet it.
          else if (p.tile && (all || p.dirty)) due.push([r, p]);
        } else {
          p.idle = 0;
          if (!p.tile || all || p.dirty || (turned && this.leaves(turned)) || (moved && sphere.distanceToPoint(this.far) < around)) due.push([r, p]);
        }
        any ||= !!p.tile || p.idle === 0;
      }
      r.active = any;
    }
    this.make(due);
    for (const r of this.raised.values()) for (const p of r.parts) if (p.tile) {
      stats.cells++;
      stats.patches += p.count;
      stats.bytes += p.tile.geometry.bytes + p.tile.patches.size + p.tile.levels.size + p.tile.offsets.size;
    }
    stats.updated = due.length;
    stats.triangles = totals;
    stats.bias = this.bias;
  }

  /** Follows the way that the camera looks. Gives back the last one if that is another now. */
  private turn(camera: THREE.Camera) {
    const { elements: e } = camera.projectionMatrix, perspective = (camera as THREE.PerspectiveCamera).isPerspectiveCamera;
    const corner = Math.atan(Math.hypot(1 / e[0], 1 / e[5])), wide = !perspective || corner + BEYOND > 3;
    const inner = wide ? -2 : Math.cos(corner + MARGIN), outer = wide ? -3 : Math.cos(corner + BEYOND);
    way.set(0, 0, -1).transformDirection(camera.matrixWorld);
    if (Math.abs(inner - this.inner) < 0.01 && Math.abs(outer - this.outer) < 0.01 && (wide || way.angleTo(this.look) < TURN)) return;
    const before = { look: this.look.clone(), inner: this.inner, outer: this.outer };
    this.look.copy(way);
    this.inner = inner;
    this.outer = outer;
    return before;
  }
  /** Whether the sphere of a cell counts otherwise than before the camera turned. */
  private leaves(before: { look: THREE.Vector3; inner: number; outer: number }) {
    const d = way.subVectors(sphere.center, this.far).length(), spread = d > sphere.radius * 1.1 ? Math.asin(sphere.radius / d) : Math.PI;
    const state = ({ look, inner, outer }: typeof before) => {
      if (inner < -1) return 1;
      const angle = way.angleTo(look);
      return angle + spread < Math.acos(inner) ? 1 : angle - spread > Math.acos(outer) ? 2 : 0;
    };
    const now = state({ look: this.look, inner: this.inner, outer: this.outer });
    return !now || now !== state(before);
  }
  /** As `aside` of the measuring pass has it. */
  private aside(x: number, y: number, z: number, share: number) {
    const { near, far, look } = this;
    way.set(x, y, z).sub(eye2.lerpVectors(near, far, share));
    return 2 ** (ASIDE * (1 - THREE.MathUtils.smoothstep(way.dot(look) / Math.max(way.length(), 1e-6), this.outer, this.inner)));
  }

  /** Whether there is relief in a cell. Leaves its sphere in the world. */
  private reached(r: Raised, p: Part) {
    sphere.copy(p.cell.sphere).applyMatrix4(r.world);
    // The place of the camera counts up to a distance from the other one.
    return Math.min(sphere.distanceToPoint(this.far), sphere.distanceToPoint(this.near)) < r.reach;
  }

  private fade(r: Raised) { for (const p of r.parts) if (p.tile && ++p.idle > IDLE) this.release(p); }

  /** Whether anything else than the camera has changed for a mesh. */
  private values(r: Raised) {
    const { relief, mesh } = r, m = mesh.material as THREE.MeshStandardMaterial, now = [
      relief.scale, relief.bias, relief.smooth, relief.seam, r.reach, relief.texture?.version ?? 0, relief.texture?.id ?? 0,
      sign(m), Number(relief.shaded), ...relief.texture?.matrix.elements ?? [],
    ];
    const same = now.length === r.values.length && now.every((v, i) => v === r.values[i] || Math.abs(v - r.values[i]) < 0.01 * Math.abs(v));
    if (!same) r.values = now;
    return !same;
  }

  /** One bias for all cells, or those next to each other would not meet. */
  private budget() {
    let totals = 0;
    for (const r of this.raised.values()) if (r.active) for (const p of r.parts) if (p.tile || p.known) totals += p.totals[0] * 4 ** (this.bias - p.floor);
    const { maxTriangles } = this.options;
    if (!totals) return { totals: 0, jump: false };
    const want = Math.min(0, this.bias + 0.5 * Math.log2(0.9 * maxTriangles / totals));
    const jump = totals > maxTriangles || (want > this.bias + 0.06 && want - this.bias > 0);
    if (jump) this.bias = want > this.bias ? Math.min(want, this.bias + 0.1) : Math.max(-MAX_LEVEL, want);
    return { totals: Math.round(totals), jump };
  }

  /** Triangles and vertices of a cell at the bias of now: what is known of it are those of whole steps down. */
  private need(p: Part) {
    const step = 2 * (p.floor - this.bias), k = Math.min(STEPS - 1, Math.max(0, Math.floor(step))), more = step < 0 ? 2 ** -step : 1;
    return [p.totals[2 * k] * more, p.totals[2 * k + 1] * more];
  }

  /** What a cell will need, before the GPU has said so. */
  private estimate(r: Raised, p: Part) {
    const { surface } = r.prepared!, { vertices, stride } = surface, { index } = p.cell, { near, far } = this;
    const texel = this.texel(r), e = r.world.elements, out = p.totals.fill(0), around = this.options.cell * 0.75, at = new Float64Array(9);
    const edge = (i: number, j: number) => {
      const x = (at[i] + at[j]) / 2, y = (at[i + 1] + at[j + 1]) / 2, z = (at[i + 2] + at[j + 2]) / 2;
      const f = Math.hypot(x - far.x, y - far.y, z - far.z), n = Math.hypot(x - near.x, y - near.y, z - near.z);
      const t = THREE.MathUtils.smoothstep(f, around * 0.7, around);
      return edgeLevel(Math.hypot(at[i] - at[j], at[i + 1] - at[j + 1], at[i + 2] - at[j + 2]), Math.max(n + (f - n) * t, 0.05), this.density / this.aside(x, y, z, t), texel, this.bias, r.reach);
    };
    for (let i = 0; i < index.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const v = index[i + k] * stride, x = vertices[v], y = vertices[v + 1], z = vertices[v + 2];
        for (let c = 0; c < 3; c++) at[3 * k + c] = e[c] * x + e[4 + c] * y + e[8 + c] * z + e[12 + c];
      }
      const top = Math.max(edge(0, 3), edge(3, 6), edge(0, 6));
      for (let k = 0; k < STEPS; k++) {
        const n = 1 << Math.ceil(Math.min(Math.max(top - 0.5 * k, 0), MAX_LEVEL));
        out[2 * k] += n * n;
        out[2 * k + 1] += (n + 1) * (n + 2) / 2;
        if (n === 1) { const rest = STEPS - 1 - k; for (let j = 1; j <= rest; j++) { out[2 * (k + j)]++; out[2 * (k + j) + 1] += 3; } break; }
      }
    }
    p.floor = this.bias;
  }

  /** The size of a texel of the map on the surface. */
  private texel(r: Raised) {
    const { texture } = r.relief, units = this.unitsPerMap(r) * r.scale;
    const image = texture?.image as { width?: number } | undefined, n = r.field?.size[0] ?? image?.width ?? 0;
    return n && units ? units / n : 1e-4;
  }

  private make(due: [Raised, Part][]) {
    if (!due.length) return;
    const { device } = nativeBackend(this.renderer) as { device: GPUDevice }, kernels = this.kernels ??= new Kernels(device);
    const encoder = device.createCommandEncoder({ label: "ThreeRT tessellation" });
    for (const [r, p] of due) {
      const room = p.tile?.geometry;
      const [need, corners] = this.need(p);
      p.roomy = room && need * 3 < room.capacity && room.capacity > 4 * p.count ? p.roomy + 1 : 0;
      if (!room || need > room.capacity * 0.85 || corners > room.vertices * 0.85 || p.roomy > 30) this.build(r, p, need, corners);
      this.write(device, r, p);
      p.dirty = false;
      encoder.clearBuffer(p.tile!.state, 0, STEPS * 8);
    }
    const pass = encoder.beginComputePass({ label: "ThreeRT tessellation" });
    const steps: Step[] = ["measure", "choose", "group", "blocks", "vertices", "triangles"];
    if (this.wires.visible) steps.push("lines");
    // The steps of different cells do not wait for each other.
    for (const step of steps) {
      const { pipeline, layout, bindings } = kernels.of(step);
      pass.setPipeline(pipeline);
      for (const [r, p] of due) {
        const { tile } = p, { geometry } = tile!;
        pass.setBindGroup(0, tile!.groups[step] ??= device.createBindGroup({ layout, entries: bindings.map(b => ({ binding: b, resource: this.resource(device, r, p, step, b) })) }));
        const count = { measure: p.count / 64, choose: 1, group: p.count / PATCH_GROUP, blocks: 1, vertices: geometry.vertices / 64, triangles: geometry.capacity / 64, lines: geometry.capacity / 64 }[step];
        pass.dispatchWorkgroups(Math.ceil(count));
      }
    }
    pass.end();
    const read = this.reading < 3 ? device.createBuffer({ label: "ThreeRT tessellation counts", size: due.length * STEPS * 8, usage: usage.read }) : undefined;
    if (read) for (const [i, [, p]] of due.entries()) encoder.copyBufferToBuffer(p.tile!.state, 0, read, i * STEPS * 8, STEPS * 8);
    device.queue.submit([encoder.finish()]);
    for (const [, p] of due) p.tile!.geometry.changed();
    if (!read) return;
    this.reading++;
    const { bias } = this, tiles = due.map(([, p]) => ({ p, tile: p.tile }));
    read.mapAsync(1).then(() => {
      const all = new Uint32Array(read.getMappedRange());
      for (const [i, { p, tile }] of tiles.entries()) {
        if (!tile || p.tile?.state !== tile.state) continue;
        p.totals = all.slice(i * STEPS * 2, (i + 1) * STEPS * 2);
        p.floor = bias;
      }
      read.unmap();
    }, () => {}).finally(() => { read.destroy(); this.reading--; });
  }

  /** Buffers for a cell that has none, or not enough room in them. */
  private build(r: Raised, p: Part, need: number, corners: number) {
    const { device } = nativeBackend(this.renderer) as { device: GPUDevice }, { surface } = r.prepared!, old = p.tile;
    const room = (least: number, wanted: number) => Math.ceil(Math.max(least, Math.min(MOST, wanted * 1.4)) / 256) * 256;
    const capacity = room(p.count, need), vertices = room(3 * p.count, corners);
    const around = p.cell.sphere.clone();
    around.radius += r.amplitude / (r.scale || 1);
    const geometry = new TessellatedGeometry(this.renderer, p, capacity, vertices, surface.stride, surface.columns, around);
    if (old) {
      this.wires.release(old.geometry);
      old.geometry.dispose();
      p.tile = { ...old, geometry, groups: {} };
      return;
    }
    const make = (label: string, bytes: number, use = usage.storage) => device.createBuffer({ label: "ThreeRT tessellation " + label, size: bytes, usage: use });
    const own = make("patches", p.count * 16);
    device.queue.writeBuffer(own, 0, patches(p.cell, surface.places) as Uint32Array<ArrayBuffer>);
    p.tile = {
      geometry, patches: own, levels: make("levels", p.count * 16), offsets: make("offsets", p.count * 8),
      state: make("state", (STATE_WORDS + 2 * Math.ceil(p.count / PATCH_GROUP)) * 4), params: make("params", PARAM_BYTES, usage.uniform), groups: {},
    };
  }

  private resource(device: GPUDevice, r: Raised, { tile }: Part, step: Step, binding: number): GPUBindingResource {
    const { geometry: g, params, patches, levels, state, offsets } = tile!;
    if (binding === 8 && step === "vertices") return this.map(device, r).createView({ dimension: "2d" });
    if (binding === 9 && step === "vertices") {
      const { texture } = r.relief, wrap = (w?: THREE.Wrapping) => w === THREE.ClampToEdgeWrapping || w === undefined ? "clamp-to-edge" : w === THREE.MirroredRepeatWrapping ? "mirror-repeat" : "repeat";
      return device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: wrap(texture?.wrapS), addressModeV: wrap(texture?.wrapT) });
    }
    const buffer = [params, r.prepared!.source, patches, levels, state, offsets, g.positions, g.values, g.indices, g.hits, undefined][binding] ?? this.wires.buffer(g);
    return { buffer };
  }
  private map(device: GPUDevice, { field, relief: { texture, kind } }: Raised) {
    if (kind === "normals") return field!.texture;
    if (texture && (texture.image as { width?: number } | null)?.width) {
      this.renderer.initTexture(texture);
      return nativeBackend(this.renderer).get(texture).texture;
    }
    let one = white.get(device);
    if (!one) white.set(device, one = device.createTexture({ size: [1, 1], format: "r8unorm", usage: GPUTextureUsage.TEXTURE_BINDING }));
    return one;
  }

  private write(device: GPUDevice, r: Raised, p: Part) {
    const { relief, prepared, mesh, field } = r, { surface } = prepared!, { geometry } = p.tile!;
    const f = new Float32Array(PARAM_BYTES / 4), u = new Uint32Array(f.buffer);
    r.world.toArray(f, P.world);
    const m = relief.texture?.matrix.elements ?? [1, 0, 0, 0, 1, 0, 0, 0, 1];
    for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) f[P.uv + 4 * c + k] = m[3 * c + k];
    this.near.toArray(f, P.near); f[P.near + 3] = 0.05;
    this.far.toArray(f, P.far); f[P.far + 3] = this.options.cell * 0.75;
    f[P.density] = this.density; f[P.floor] = this.bias; f[P.reach] = r.reach;
    const deep = relief.kind === "normals" ? this.unitsPerMap(r) * relief.scale * sign(mesh.material as THREE.MeshStandardMaterial) : relief.scale;
    f[P.height] = deep; f[P.bias] = relief.bias; f[P.seam] = relief.seam / (r.scale || 1);
    f[P.texel] = this.texel(r); f[P.texels] = field?.size[0] ?? (relief.texture?.image as { width?: number } | undefined)?.width ?? 1;
    f[P.smooth] = relief.smooth;
    this.look.toArray(f, P.view); f[P.view + 3] = this.outer; f[P.inner] = this.inner;
    u[P.patches] = p.count; u[P.triangles] = geometry.capacity; u[P.vertices] = geometry.vertices; u[P.stride] = surface.stride;
    const column = (name: string) => surface.columns.find(c => c.name === name), color = column("color"), uv = column("uv");
    u[P.uvAt] = column(relief.texture?.channel ? "uv" + relief.texture.channel : "uv")?.offset ?? 0;
    u[P.colorAt] = color && color.size >= 3 ? columnAt(color) : 0; u[P.colorSize] = color?.size ?? 0;
    u[P.outUV] = uv && uv.size >= 2 ? columnAt(uv) : 0; u[P.tangents] = Number(!!column("tangent"));
    u[P.bend] = Number(!relief.shaded && relief.kind === "map" && surface.unitsPerUV > 0);
    device.queue.writeBuffer(p.tile!.params, 0, f);
  }

  dispose() {
    this.on = false;
    for (const r of this.raised.values()) { for (const p of r.parts) this.release(p); r.active = false; }
    this.raised.clear();
    this.wires.dispose();
  }
}
const nothing = () => {};
/** A normal map can be used inside out. */
const sign = (m: THREE.MeshStandardMaterial) => m.normalScale?.x < 0 ? -1 : 1;

/** A range of its own keeps a geometry from `MeshletDrawingPipeline`. That one makes the clusters of one geometry a frame, again
 *  whenever its index changes, and as long as others wait for theirs it may leave out what is in the picture already. */
const ordinary = (g: THREE.BufferGeometry) => g.setDrawRange(0, g.index!.count);

/** The mesh as it is, a geometry for each block of cells. All have the same vertices. */
function stills(g: THREE.BufferGeometry, { vertices, stride, count, columns, cells }: Surface) {
  if (cells.length === 1) return [g];
  const attribute = (offset: number, width: number) => {
    const out = new Float32Array(count * width);
    for (let k = 0; k < count; k++) for (let c = 0; c < width; c++) out[k * width + c] = vertices[k * stride + offset + c];
    return new THREE.BufferAttribute(out, width);
  };
  const shared = { position: attribute(0, 3), normal: attribute(3, 3), ...Object.fromEntries(columns.map(c => [c.name, attribute(c.offset, c.size)])) };
  const together: Cell[][] = [];
  for (const c of cells) (together[c.block] ??= []).push(c);
  return together.map(list => {
    const one = new THREE.BufferGeometry(), sphere = list[0].sphere.clone(), index = new Uint32Array(list.reduce((sum, c) => sum + c.index.length, 0));
    let at = 0;
    for (const c of list) { index.set(c.index, at); at += c.index.length; sphere.union(c.sphere); }
    one.name = g.name;
    for (const [name, a] of Object.entries(shared)) one.setAttribute(name, a);
    one.setIndex(new THREE.BufferAttribute(index, 1));
    ordinary(one);
    one.boundingSphere = sphere;
    one.boundingBox = sphere.getBoundingBox(new THREE.Box3());
    return one;
  });
}

/** What a block still has of the mesh beside its cells with triangles of their own. */
function rest(block: Block) {
  const { still, parts } = block, left = parts.map(p => p.tile ? 1 : 0).join("");
  if (!block.rest) {
    const one = block.rest = new THREE.BufferGeometry();
    one.name = still.name;
    for (const [name, a] of Object.entries(still.attributes)) one.setAttribute(name, a);
    one.setIndex(new THREE.BufferAttribute(new Uint32Array(still.index!.count), 1));
    ordinary(one);
    one.boundingSphere = still.boundingSphere;
    one.boundingBox = still.boundingBox;
    // The light on it goes on when a cell leaves or comes back.
    (one as { surface?: object }).surface = block;
  }
  if (block.left !== left) {
    block.left = left;
    const index = block.rest.index!, array = index.array as Uint32Array;
    let at = 0;
    for (const p of parts) if (!p.tile) { array.set(p.cell.index, at); at += p.cell.index.length; }
    // The others have no size.
    array.fill(0, at);
    index.needsUpdate = true;
  }
  return block.rest;
}

const installed = new WeakMap<THREE.WebGPURenderer, AdaptiveTessellation>();

/** Turns the triangles of a renderer's scenes into as many as each view needs, on the GPU, before every frame. Nothing in the
 *  scene changes. With a `HybridRenderer`, or after `enableHybridRayTracing` on a renderer of its own, rays meet the
 *  same triangles as the camera. */
export function enableAdaptiveTessellation(renderer: THREE.WebGPURenderer, options: TessellationOptions = {}) {
  installed.get(renderer)?.dispose();
  const tessellation = new AdaptiveTessellation(renderer, options), { render, compileAsync, dispose } = renderer;
  const names = ["render", "compileAsync", "dispose"] as const, own = names.map(name => Object.hasOwn(renderer, name)), before = [render, compileAsync, dispose];
  const mine = [
    (scene: THREE.Object3D, camera: THREE.Camera) => tessellation.during(scene, camera, () => render.call(renderer, scene, camera)),
    (scene: THREE.Object3D, camera: THREE.Camera, ...rest: []) => tessellation.during(scene, camera, () => compileAsync.call(renderer, scene, camera, ...rest)),
    () => { tessellation.dispose(); return dispose.call(renderer); },
  ];
  const release = tessellation.dispose.bind(tessellation);
  tessellation.dispose = () => {
    release();
    if (installed.get(renderer) === tessellation) installed.delete(renderer);
    for (const [k, name] of names.entries()) {
      if (renderer[name] !== mine[k]) continue;
      if (own[k]) Object.assign(renderer, { [name]: before[k] }); else Reflect.deleteProperty(renderer, name);
    }
  };
  for (const [k, name] of names.entries()) Object.assign(renderer, { [name]: mine[k] });
  installed.set(renderer, tessellation);
  return tessellation;
}
