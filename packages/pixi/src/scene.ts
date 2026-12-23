// A view's scene graph as the engine's world: each frame, what is new, changed or gone since the last.

import { BatchedMesh3D, type Container3D, type Geometry3D, type Light, Mesh3D, type View3D } from "@pixi/3d";
import type { TextureSource } from "pixi.js";
import type { CameraDesc, EnvironmentDesc, PixiPathEngine, SettingsDesc } from "./engine.ts";
import { note } from "./engine.ts";
import { EnvironmentSync } from "./environment.ts";
import { deform, deforms, meshData, type MeshData, pose } from "./geometry.ts";
import { lightDesc } from "./lights.ts";
import { MaterialSync } from "./materials.ts";
import { TextureSync } from "./textures.ts";

/** Pixi's tone curves by the engine's names. */
const TONE_OPERATORS: Record<string, string> = { none: "linear", custom: "linear", aces: "aces-filmic", reinhard: "reinhard", uncharted2: "cineon" };

/** What the path tracer takes beside the view itself. */
export interface PathOptions {
  /**
   * A thin lens: metres to what is sharp, and the f-number (a 36 mm wide sensor unless given).
   * @default null, a pinhole
   */
  depthOfField?: { focusDistance: number; fStop: number; sensorWidth?: number } | null;
  /** Air that light scatters in. @default null */
  fog?: EnvironmentDesc["fog"] | null;
  /** `"all"`: every light casts shadows. `"authored"`: the ones whose `castShadow` is set. @default "all" */
  shadows?: "all" | "authored";
  /**
   * How many times brighter a live picture (a `RenderTexture` in an emissive slot) lights the scene than it looks to
   * the camera, as a film set helps a lamp in the shot with a brighter one out of it. 1 is what a real screen does,
   * and a camera that sees into the dark around one sees the screen itself burnt out. @default 1
   */
  pictureLight?: number;
  /** Over the engine's preset: `{ post: { bloom: { intensity: 0.4 }, vignette: 0.3 } }` (docs/RUNTIME.md). */
  overrides?: Record<string, unknown>;
}

interface Bound {
  id: number;
  frame: number;
  key: string;
  transform: number;
  visible: boolean;
}

interface BoundGeometry {
  id: number;
  key: string;
  data: MeshData | null;
}

interface BoundBatch {
  id: number;
  frame: number;
  key: string;
  matrices: Float32Array;
  transform: number;
}

function isLight(node: Container3D): node is Light {
  return "intensity" in node && "type" in node && "castShadow" in node;
}

function sameNumbers(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** `world` turned to the camera, its position and its scale kept (`billboardMode`). */
export function billboard(world: ArrayLike<number>, camera: ArrayLike<number>, mode: "spherical" | "cylindrical"): Float32Array {
  const column = (m: ArrayLike<number>, c: number) => [m[c * 4]!, m[c * 4 + 1]!, m[c * 4 + 2]!] as [number, number, number];
  const unit = (v: [number, number, number]) => {
    const l = Math.hypot(...v) || 1;
    return v.map((x) => x / l) as [number, number, number];
  };
  const cross = (a: number[], b: number[]) => [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!] as [number, number, number];
  let [x, y, z] = [unit(column(camera, 0)), unit(column(camera, 1)), unit(column(camera, 2))];
  if (mode === "cylindrical") {
    y = unit(column(world, 1));
    x = unit(cross(y, [camera[12]! - world[12]!, camera[13]! - world[13]!, camera[14]! - world[14]!]));
    z = cross(x, y);
  }
  const out = Float32Array.from(world);
  [x, y, z].forEach((axis, c) => {
    const scale = Math.hypot(...column(world, c));
    for (let r = 0; r < 3; r++) out[c * 4 + r] = axis[r]! * scale;
  });
  return out;
}

export class SceneSync {
  private last = 0;
  private readonly nextId = () => ++this.last;
  private readonly textures: TextureSync;
  private readonly materials: MaterialSync;
  private readonly environment: EnvironmentSync;
  private readonly nodes = new Map<Container3D, Bound>();
  private readonly batches = new Map<string, BoundBatch>();
  private readonly geometries = new WeakMap<Geometry3D, { smooth?: BoundGeometry; flat?: BoundGeometry }>();
  /** A deforming mesh's own vertices. */
  private readonly poses = new WeakMap<Mesh3D, { id: number; pose: string }>();
  private readonly watched = new WeakMap<Geometry3D, { changes: number }>();
  private camera: { id: number; key: string; transform: number } | null = null;
  private settingsKey = "";
  private frame = 0;

  private readonly engine: PixiPathEngine;

  constructor(engine: PixiPathEngine) {
    this.engine = engine;
    this.textures = new TextureSync(engine, this.nextId);
    this.materials = new MaterialSync(engine, this.textures, this.nextId);
    this.environment = new EnvironmentSync(engine, this.nextId);
  }

  /** Everything `view` shows, its transforms up to date, for a picture of `width` x `height`. */
  sync(view: View3D, options: PathOptions, width: number, height: number): void {
    this.frame++;
    this.textures.begin();
    this.materials.begin();
    this.materials.pictureLight = options.pictureLight ?? 1;
    this.visit(view.root, view, options);
    for (const [node, bound] of this.nodes) {
      if (bound.frame !== this.frame) {
        this.engine.remove(bound.id);
        this.nodes.delete(node);
      }
    }
    for (const [key, batch] of this.batches) {
      if (batch.frame !== this.frame) {
        this.engine.remove(batch.id);
        this.batches.delete(key);
      }
    }
    this.environment.sync(view, view.lights, options.fog ?? undefined);
    this.syncCamera(view, options);
    this.syncSettings(view, options, width, height);
  }

  /** The render textures' pictures, into the scene. */
  writeLive(renderer: Parameters<TextureSync["writeLive"]>[0]): void {
    this.textures.writeLive(renderer);
  }

  /** Pixi draws into `source`: a live picture of the next frame. */
  drawn(source: TextureSource): void {
    this.textures.mark(source);
  }

  /** Takes everything out of the engine's world, for another scene. */
  clear(): void {
    for (const { id } of [...this.nodes.values(), ...this.batches.values(), ...(this.camera ? [this.camera] : [])]) this.engine.remove(id);
    this.nodes.clear();
    this.batches.clear();
    this.camera = null;
  }

  private visit(node: Container3D, view: View3D, options: PathOptions): void {
    if (node instanceof Mesh3D) this.syncMesh(node, view);
    else if (node instanceof BatchedMesh3D) this.syncBatch(node);
    else if (isLight(node)) this.syncLight(node, options);
    for (const child of node.children) this.visit(child as Container3D, view, options);
  }

  /** The object for `node`, described again when `key` is another. A hidden one keeps its place and is not seen. */
  private bind(node: Container3D, key: string, describe: () => void, id = this.nodes.get(node)?.id ?? this.nextId()): Bound {
    let bound = this.nodes.get(node);
    if (!bound) this.nodes.set(node, (bound = { id, frame: 0, key: "", transform: -1, visible: true }));
    bound.frame = this.frame;
    if (bound.key !== key) {
      bound.key = key;
      bound.transform = -1;
      bound.visible = true;
      describe();
    }
    const visible = node._worldVisible > 0;
    if (bound.visible !== visible) {
      bound.visible = visible;
      this.engine.visible(bound.id, visible);
    }
    return bound;
  }

  private place(bound: Bound, node: Container3D, elements = node.worldTransform.elements as Float32Array, always = false): void {
    if (!always && bound.transform === node._worldTransformId) return;
    bound.transform = node._worldTransformId;
    this.engine.matrix(bound.id, Float32Array.from(elements));
  }

  private syncMesh(mesh: Mesh3D, view: View3D): void {
    // (A mesh that was never shown is not made: a scene may keep many variants of a thing hidden.)
    if (!mesh._worldVisible && !this.nodes.has(mesh)) return;
    const moving = deforms(mesh);
    const geometry = moving ? this.poseOf(mesh) : this.geometryOf(mesh.geometry, mesh.material.flatShading);
    if (!geometry) return;
    const material = this.materials.sync(mesh.material);
    const id = this.nodes.get(mesh)?.id ?? this.nextId();
    const bound = this.bind(mesh, `mesh|${geometry}|${material}|${mesh.castShadow}`, () =>
      this.engine.object(id, {
        kind: "mesh",
        name: mesh.label ?? "",
        parent: null,
        castShadow: mesh.castShadow,
        geometry,
        material,
        movable: true,
        ...(moving || mesh.geometry.dynamic ? { dynamicGeometry: true } : {}),
      }), id);
    if (mesh.billboardMode === "none") this.place(bound, mesh);
    else this.place(bound, mesh, billboard(mesh.worldTransform.elements, view.camera.worldTransform.elements, mesh.billboardMode), true);
  }

  private geometryOf(geometry: Geometry3D, flat: boolean): number | null {
    let changes = this.watched.get(geometry);
    if (!changes) {
      const made = { changes: 0 };
      this.watched.set(geometry, (changes = made));
      geometry.on("update", () => void made.changes++);
    }
    let pair = this.geometries.get(geometry);
    if (!pair) this.geometries.set(geometry, (pair = {}));
    const side = flat ? "flat" : "smooth";
    let bound = pair[side];
    const key = `${changes.changes}|${geometry.topology}`;
    if (!bound || bound.key !== key) {
      const data = meshData(geometry, flat);
      bound = pair[side] = { id: bound?.id ?? this.nextId(), key, data };
      if (data) this.engine.geometry(bound.id, data.positions, data.normals, data.uvs, data.indices, null, data.colors);
    }
    return bound.data ? bound.id : null;
  }

  private poseOf(mesh: Mesh3D): number | null {
    const rest = this.geometryOf(mesh.geometry, false) && this.geometries.get(mesh.geometry)!.smooth!.data;
    if (!rest) return null;
    let bound = this.poses.get(mesh);
    if (!bound) this.poses.set(mesh, (bound = { id: this.nextId(), pose: "" }));
    const now = pose(mesh);
    if (bound.pose !== now) {
      bound.pose = now;
      const data = deform(mesh, rest);
      this.engine.geometry(bound.id, data.positions, data.normals, data.uvs, data.indices, null, data.colors);
    }
    return bound.id;
  }

  /** One instanced object for each geometry and material a batch has. */
  private syncBatch(node: BatchedMesh3D): void {
    if (!node._worldVisible) return;
    const { items, matrices } = node.batch;
    const groups = new Map<string, { geometry: number; material: number; at: number[] }>();
    items.forEach((item, i) => {
      if (!item.geometry || !item.material || !node.getVisibleAt(i)) return;
      const geometry = this.geometryOf(item.geometry, item.material.flatShading);
      if (geometry === null) return;
      const material = this.materials.sync(item.material);
      const key = `${geometry}|${material}`;
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { geometry, material, at: [] }));
      group.at.push(i);
    });
    const { data, stride, offset } = matrices as { data: Float32Array; stride: number; offset: number };
    for (const [pair, group] of groups) {
      const key = `${node.uid}|${pair}`;
      const placed = new Float32Array(group.at.length * 16);
      group.at.forEach((i, k) => {
        const at = i * stride + offset;
        placed.set(data.subarray(at, at + 16), k * 16);
      });
      let batch = this.batches.get(key);
      const shape = `${group.at.length}`;
      if (!batch || batch.key !== shape) {
        batch = { id: batch?.id ?? this.nextId(), frame: 0, key: shape, matrices: new Float32Array(0), transform: -1 };
        this.batches.set(key, batch);
        this.engine.object(batch.id, { kind: "instanced", name: node.label ?? "", parent: null, castShadow: true, geometry: group.geometry, materials: [group.material], count: group.at.length });
      }
      batch.frame = this.frame;
      if (!sameNumbers(batch.matrices, placed)) {
        batch.matrices = placed;
        this.engine.instances(batch.id, group.at.length, placed, null, null);
      }
      if (batch.transform !== node._worldTransformId) {
        batch.transform = node._worldTransformId;
        this.engine.matrix(batch.id, Float32Array.from(node.worldTransform.elements));
      }
    }
  }

  private syncLight(light: Light, options: PathOptions): void {
    const desc = lightDesc(light, options.shadows === "authored");
    if (!desc) return;
    const id = this.nodes.get(light)?.id ?? this.nextId();
    // (A light made once is changed in place: its brightness may be another every frame.)
    const known = this.nodes.get(light)?.transform;
    const bound = this.bind(light, JSON.stringify(desc), () => {
      if (known === undefined) this.engine.object(id, { kind: "light", name: light.label ?? "", parent: null, castShadow: desc.castShadow, light: desc });
      else this.engine.light(id, desc);
    }, id);
    if (known !== undefined) bound.transform = known;
    this.place(bound, light);
  }

  private syncCamera(view: View3D, options: PathOptions): void {
    const camera = view.camera;
    if (camera.mode !== "perspective") note("an orthographic camera is drawn as a perspective one of the same height at its distance: the path tracer has no other");
    const fov = (2 * Math.atan(camera._tanHalfFovY()) * 180) / Math.PI;
    const lens = options.depthOfField;
    const desc: CameraDesc = {
      fov,
      near: camera.near,
      far: camera.far,
      exposure: { mode: "manual", ev100: -Math.log2(Math.max(view.exposure, 1e-4)) },
      ...(lens ? { dof: { focusDistance: lens.focusDistance, fStop: lens.fStop, sensorWidth: lens.sensorWidth ?? 36 } } : {}),
    };
    const key = JSON.stringify(desc);
    if (!this.camera) {
      this.camera = { id: this.nextId(), key, transform: -1 };
      this.engine.object(this.camera.id, { kind: "camera", name: "camera", parent: null, castShadow: false, camera: desc });
    } else if (this.camera.key !== key) {
      this.camera.key = key;
      this.engine.camera(this.camera.id, desc);
    }
    // (Its number too where another camera took its place.)
    const transform = camera.uid * 1e9 + camera._worldTransformId;
    if (this.camera.transform !== transform) {
      this.camera.transform = transform;
      this.engine.matrix(this.camera.id, Float32Array.from(camera.worldTransform.elements));
    }
  }

  private syncSettings(view: View3D, options: PathOptions, width: number, height: number): void {
    const { post, ...rest } = (options.overrides ?? {}) as { post?: Record<string, unknown> };
    const settings: SettingsDesc = {
      name: "pixi",
      preset: "cinematic",
      // (No lens of the preset's own: a view looks as Pixi's does until its options say otherwise.)
      overrides: { ...rest, post: { tonemapper: { type: TONE_OPERATORS[view.toneMapping] ?? "linear" }, bloom: { intensity: 0 }, vignette: 0, ...post } },
      width,
      height,
      time: 0,
      camera: this.camera!.id,
    };
    const key = JSON.stringify(settings);
    if (key === this.settingsKey) return;
    this.settingsKey = key;
    this.engine.settings(settings);
  }
}
