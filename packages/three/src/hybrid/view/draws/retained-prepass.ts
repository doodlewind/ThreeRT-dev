// The prepass owns its normal material, but Three owns vertex layouts, shader
// variants, uniforms and coverage. Retain native render bundles only after a
// real draw has populated those resources. Never reuse a camera color bundle.
import * as T from "three/webgpu";
import type { HybridStats } from "../../settings/options.ts";
import type { Draw } from "../../../three-compat.ts";
import { packReceiver } from "../../shared/receiver.ts";
import type { MotionTable } from "../../tables/motion.ts";
import type { TriangleList } from "./list.ts";
import { cutout } from "../../scene/sections.ts";

type Params = { vertexCount: number; instanceCount: number; firstVertex: number };
type Prepared = {
  object: T.Mesh;
  geometryVersion: number;
  pipeline: object;
  drawRange: T.BufferGeometry["drawRange"];
  getBindings(): { name: string; bindings: { isNodeUniformsGroup?: boolean }[] }[];
  getVertexBuffers(): T.BufferAttribute[];
  getIndex(): T.BufferAttribute | null;
  getDrawParameters(): Params | null;
};
type State = {
  currentPass: GPURenderPassEncoder;
  currentSets: { attributes: object; bindingGroups: object[]; pipeline: object | null; index: object | null };
};
type Update = (draw: Prepared) => void;

// Isolate the r188 adapter here. A backend without this exact contract uses
// the ordinary renderObject path. No shared renderer prototype is changed.
interface Adapter {
  renderObject: Draw;
  _currentRenderContext: { clippingContext?: object; occlusionQueryCount?: number };
  _currentRenderBundle: unknown;
  _currentRenderObjectFunction: Draw;
  _currentSourceMaterial: unknown;
  _renderObjects(...args: unknown[]): void;
  _objects: { get(...args: unknown[]): Prepared };
  _pipelines: { isReady(draw: Prepared): boolean };
  _nodes: { needsRefresh(draw: Prepared): number; updateBefore: Update; updateForRender: Update; updateAfter: Update };
  _geometries: { updateForRender: Update };
  _bindings: { updateForRender: Update; updateSharedForRender: Update };
  backend: {
    draw(obj: Prepared, info: Adapter["info"]): void;
    get(key: object): State & { pipeline?: GPURenderPipeline; group?: GPUBindGroup; buffer?: GPUBuffer; error?: boolean };
    pipelineUtils: { createBundleEncoder(context: object, label: string): GPURenderBundleEncoder };
  };
  info: { update(object: T.Mesh, count: number, instances: number): void };
}

export function rigidReceiver(object: T.Object3D, geometry: T.BufferGeometry, material: T.Material) {
  const mesh = object as T.InstancedMesh;
  const node = material as T.NodeMaterial;
  const m = material as T.MeshStandardMaterial;
  return mesh.isMesh && !Array.isArray(mesh.material) &&
    !(mesh as unknown as T.SkinnedMesh).isSkinnedMesh && !(mesh as unknown as T.BatchedMesh).isBatchedMesh &&
    !mesh.morphTargetInfluences && !mesh.morphTexture && !mesh.occlusionTest &&
    !(geometry as T.InstancedBufferGeometry).isInstancedBufferGeometry && !geometry.indirect &&
    (m.isMeshStandardMaterial || (material as T.MeshBasicMaterial).isMeshBasicMaterial) &&
    !node.isNodeMaterial && !node.receivedShadowPositionNode && !node.positionNode &&
    !m.transparent && !(material as T.MeshPhysicalMaterial).transmission && !cutout(m) && !m.displacementMap && !m.stencilWrite &&
    mesh.onBeforeRender === T.Object3D.prototype.onBeforeRender && mesh.onAfterRender === T.Object3D.prototype.onAfterRender;
}

interface RecordDraw {
  draw: Prepared;
  version: number;
  geometryVersion: number;
  geometry: T.BufferGeometry;
  front: boolean;
  matrix?: T.InstancedBufferAttribute;
  color?: T.InstancedBufferAttribute | null;
  pipeline: GPURenderPipeline;
  groups: GPUBindGroup[];
  vertices: GPUBuffer[];
  index?: GPUBuffer;
  format: GPUIndexFormat;
  count: number;
  first: number;
  copies: number;
  fixed?: ObjectUniforms;
  /** Its number among the meshes that draw only visible triangles. */
  visible?: number;
}
type Run = { records: RecordDraw[]; bundle?: GPURenderBundle };

// Only the simple geometry proxy has this closed set of object-uniform
// inputs. Material guides, textures and instancing keep Three's refresh.
class ObjectUniforms {
  private readonly world = new T.Matrix4();
  private value = NaN;
  private position = -1;
  private normal = -1;
  private index = -1;

  update(obj: Prepared, geometry: T.BufferGeometry, motion?: MotionTable) {
    const { object } = obj;
    const p = geometry.attributes.position, n = geometry.attributes.normal, idx = geometry.index;
    if (!(p instanceof T.BufferAttribute) || !(n instanceof T.BufferAttribute) ||
        p.usage !== T.StaticDrawUsage || n.usage !== T.StaticDrawUsage || (idx && idx.usage !== T.StaticDrawUsage)) {
      // A temporary dynamic attribute may coincide with a different pose.
      this.value = NaN;
      return true;
    }
    const value = motion ? motion.prepassOffset(object) : packReceiver(object.material as T.Material, object);
    if (p.version === this.position && n.version === this.normal && (idx?.version ?? -1) === this.index &&
        this.value === value && this.world.equals(object.matrixWorld)) return false;
    this.world.copy(object.matrixWorld);
    this.position = p.version;
    this.normal = n.version;
    this.index = idx?.version ?? -1;
    this.value = value;
    return true;
  }
}

function staticInputs(obj: Prepared, normal: T.Material, geometry: T.BufferGeometry) {
  if (!(normal as T.MeshBasicNodeMaterial).isMeshBasicNodeMaterial || (obj.object as T.InstancedMesh).isInstancedMesh ||
      !geometry.attributes.normal || (normal as T.NodeMaterial).mrtNode) return;
  const p = geometry.attributes.position, n = geometry.attributes.normal;
  const groups = obj.getBindings();
  if (groups.length !== 2 || groups[0].name !== "render" || groups[1].name !== "object" ||
      groups.some(g => g.bindings.length !== 1 || !g.bindings[0].isNodeUniformsGroup)) return;
  if (!(p instanceof T.BufferAttribute) || !(n instanceof T.BufferAttribute) ||
      p.usage !== T.StaticDrawUsage || n.usage !== T.StaticDrawUsage || (geometry.index && geometry.index.usage !== T.StaticDrawUsage) ||
      obj.getVertexBuffers().some(a => a !== p && a !== n)) return;
  return new ObjectUniforms();
}

// WebGPU invalidates all programmable state after executeBundles. Invalidate
// the backend's mirror too so an interleaved fallback always rebinds it.
export function executePrepass(state: State, bundle: GPURenderBundle) {
  state.currentPass.executeBundles([bundle]);
  state.currentSets = { attributes: {}, bindingGroups: [], pipeline: null, index: null };
}

function sameDraws(a: readonly RecordDraw[], b: readonly RecordDraw[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class RetainedPrepass {
  private readonly renderer: Adapter;
  private draws = new Map<T.Mesh, RecordDraw>();
  private visible = new Map<T.Mesh, RecordDraw>();
  private runs = new Map<RecordDraw, Run>();
  private next = new Map<RecordDraw, Run>();
  private pending: RecordDraw[] = [];
  private state?: State;
  private stats?: HybridStats;
  private readonly cameraGroups = new Set<GPUBindGroup>();
  private source?: TriangleList;
  private revision = 0;

  constructor(renderer: T.WebGPURenderer) {
    this.renderer = renderer as unknown as Adapter;
  }

  // A list boundary must flush the last run before Three ends the pass.
  // This hook surrounds only this renderer's private G-buffer render.
  render(callback: Draw, stats: HybridStats, render: () => void, visible?: TriangleList) {
    if (this.source !== visible || this.revision !== (visible?.revision ?? 0)) {
      this.source = visible;
      this.revision = visible?.revision ?? 0;
      this.clear();
    }
    const r = this.renderer, original = r._renderObjects;
    const own = Object.getOwnPropertyDescriptor(r, "_renderObjects");
    if (T.REVISION !== "188" || (own ? !own.configurable : !Object.isExtensible(r)) ||
        typeof original !== "function" || !r._objects?.get || !r._nodes?.needsRefresh ||
        !r._geometries?.updateForRender || !r._nodes.updateForRender || !r._nodes.updateBefore || !r._nodes.updateAfter ||
        !r._bindings?.updateSharedForRender || !r._bindings.updateForRender || !r._pipelines?.isReady ||
        !r.backend.pipelineUtils?.createBundleEncoder || !r.backend.draw || !r.info?.update) {
      this.clear();
      return render();
    }
    const list = (...args: unknown[]) => {
      if (this.state) {
        // Recursive lists own a different pass. Keep the outer run pending
        // until the renderer restores its original context.
        const outer = this.state;
        this.state = undefined;
        try { return original.apply(r, args); }
        finally { this.state = outer; }
      }
      const context = r._currentRenderContext;
      if (r._currentRenderObjectFunction !== callback || !context ||
          r._currentRenderBundle || r._currentSourceMaterial || context.occlusionQueryCount) return original.apply(r, args);
      const state = r.backend.get(context);
      if (!state.currentPass?.executeBundles || !state.currentSets) return original.apply(r, args);
      this.state = state;
      try {
        original.apply(r, args);
        this.flush();
      } finally {
        this.pending.length = 0;
        this.state = undefined;
      }
    };
    Object.defineProperty(r, "_renderObjects", { value: list, configurable: true, writable: true });
    this.stats = stats;
    this.cameraGroups.clear();
    let complete = false;
    try {
      render();
      complete = true;
    } finally {
      if (own) Object.defineProperty(r, "_renderObjects", own);
      else Reflect.deleteProperty(r, "_renderObjects");
      this.stats = undefined;
      this.cameraGroups.clear();
      this.runs.clear();
      this.draws.clear();
      if (!complete) this.clear();
      const previousDraws = this.draws;
      this.draws = this.visible;
      this.visible = previousDraws;
      const prev = this.runs;
      this.runs = this.next;
      this.next = prev;
    }
  }

  clear() {
    this.draws.clear();
    this.visible.clear();
    this.runs.clear();
    this.next.clear();
    this.pending.length = 0;
  }

  get active() { return !!this.state; }

  // Reuse Three's render object identity. Geometry disposal, replacement and
  // shader changes must go through the same cache as an ordinary draw.
  // `visible` is the number of the mesh in the list of triangles, if it is there.
  draw(mesh: T.Mesh, scene: T.Scene, camera: T.Camera, geometry: T.BufferGeometry,
       normal: T.Material, lights: Parameters<Draw>[6], clip: Parameters<Draw>[7], passId: Parameters<Draw>[8],
       motion?: MotionTable, visible?: number) {
    const r = this.renderer;
    if (clip !== r._currentRenderContext.clippingContext) {
      this.flush();
      return r.renderObject(mesh, scene, camera, geometry, normal, null, lights, clip, passId);
    }
    const old = this.draws.get(mesh);
    const inst = mesh as T.InstancedMesh;
    const front = mesh.matrixWorld.determinantAffine() < 0;
    if (old && old.visible === visible && old.geometry === geometry && old.version === normal.version && old.front === front &&
        old.matrix === inst.instanceMatrix && old.color === inst.instanceColor &&
        old.draw === r._objects.get(mesh, normal, scene, camera, lights, r._currentRenderContext, clip, passId ?? null) &&
        this.refresh(old, geometry, motion)) {
      this.visible.set(mesh, old);
      this.pending.push(old);
      return;
    }
    this.flush();
    this.draws.delete(mesh);
    r.renderObject(mesh, scene, camera, geometry, normal, null, lights, clip, passId);
    const obj = r._objects.get(mesh, normal, scene, camera, lights, r._currentRenderContext, clip, passId ?? null);
    if (!obj.pipeline || !r._pipelines.isReady(obj)) return;
    const gpu = r.backend.get(obj.pipeline);
    const params = obj.getDrawParameters();
    if (!params || !params.vertexCount || !gpu.pipeline || gpu.error) return;
    const groups: GPUBindGroup[] = [], vertices: GPUBuffer[] = [];
    for (const binding of obj.getBindings()) {
      const group = r.backend.get(binding).group;
      if (!group) return;
      groups.push(group);
    }
    for (const attr of obj.getVertexBuffers()) {
      const buffer = r.backend.get(attr).buffer;
      if (!buffer) return;
      vertices.push(buffer);
    }
    const index = obj.getIndex();
    const buffer = index ? r.backend.get(index).buffer : undefined;
    if (index && !buffer) return;
    const fixed = staticInputs(obj, normal, geometry);
    fixed?.update(obj, geometry, motion);
    this.visible.set(mesh, {
      fixed,
      visible,
      draw: obj, geometry, geometryVersion: obj.geometryVersion, front, version: normal.version,
      matrix: inst.instanceMatrix, color: inst.instanceColor,
      pipeline: gpu.pipeline, groups, vertices, index: buffer,
      format: index?.array instanceof Uint16Array ? "uint16" : "uint32",
      count: params.vertexCount, first: params.firstVertex, copies: params.instanceCount,
    });
  }

  private refresh(rec: RecordDraw, geometry: T.BufferGeometry, motion?: MotionTable) {
    const r = this.renderer, obj = rec.draw;
    // Replacing an attribute in-place can keep the same geometry and
    // pipeline while Three still needs to rebuild its vertex buffer list.
    if (obj.geometryVersion !== rec.geometryVersion || obj.drawRange !== geometry.drawRange || !obj.pipeline ||
        (geometry.index && (geometry.index.array instanceof Uint16Array ? "uint16" : "uint32") !== rec.format)) return false;
    const pipeline = r.backend.get(obj.pipeline);
    if (pipeline.pipeline !== rec.pipeline || pipeline.error || !r._pipelines.isReady(obj)) return false;
    const params = obj.getDrawParameters();
    if (!params || params.vertexCount !== rec.count || params.instanceCount !== rec.copies ||
        params.firstVertex !== rec.first || obj.getIndex() !== geometry.index) return false;
    // Match Three's render bundle refresh rules before inspecting resource identities.
    const fixed = rec.fixed;
    const changed = fixed?.update(obj, geometry, motion) ?? true;
    const refresh = changed || !this.cameraGroups.has(rec.groups[0]) ? r._nodes.needsRefresh(obj) : 0;
    if (refresh) {
      if (fixed) this.cameraGroups.add(rec.groups[0]);
      r._nodes.updateBefore(obj);
      if (refresh === T.RenderObjectRefreshType.FULL) r._geometries.updateForRender(obj);
      r._nodes.updateForRender(obj);
      if (refresh === T.RenderObjectRefreshType.FULL) r._bindings.updateForRender(obj);
      else r._bindings.updateSharedForRender(obj);
      r._nodes.updateAfter(obj);
    }
    const groups = obj.getBindings(), vertices = obj.getVertexBuffers();
    if (groups.length !== rec.groups.length || vertices.length !== rec.vertices.length) return false;
    for (let i = 0; i < groups.length; i++) if (r.backend.get(groups[i]).group !== rec.groups[i]) return false;
    for (let i = 0; i < vertices.length; i++) if (r.backend.get(vertices[i]).buffer !== rec.vertices[i]) return false;
    return (geometry.index ? r.backend.get(geometry.index).buffer : undefined) === rec.index;
  }

  flush() {
    const n = this.pending.length;
    if (!n) return;
    const r = this.renderer;
    const first = this.pending[0];
    let run = this.runs.get(first);
    if (!run || !sameDraws(run.records, this.pending)) {
      // Do not compile a new bundle whenever the camera reorders the list.
      // Admit a run only when its exact order survives a second frame.
      this.next.set(first, { records: this.pending.slice() });
      for (const item of this.pending) r.backend.draw(item.draw, r.info);
      this.pending.length = 0;
      return;
    }
    if (!run.bundle) {
      const encoder = r.backend.pipelineUtils.createBundleEncoder(r._currentRenderContext, "Hybrid G-buffer");
      let prior: RecordDraw | undefined;
      for (const item of this.pending) {
        if (prior?.pipeline !== item.pipeline) {
          encoder.setPipeline(item.pipeline);
          prior = undefined;
        }
        for (let i = 0; i < item.groups.length; i++) {
          if (prior?.groups[i] !== item.groups[i]) encoder.setBindGroup(i, item.groups[i]);
        }
        for (let i = 0; i < item.vertices.length; i++) {
          if (prior?.vertices[i] !== item.vertices[i]) encoder.setVertexBuffer(i, item.vertices[i]);
        }
        if (item.visible !== undefined) {
          const { source } = this;
          if (prior?.visible === undefined) encoder.setIndexBuffer(source!.indexBuffer, "uint32");
          encoder.drawIndexedIndirect(source!.drawBuffer, source!.drawOffset(item.visible));
        } else if (item.index) {
          if (prior?.visible !== undefined || prior?.index !== item.index || prior.format !== item.format) encoder.setIndexBuffer(item.index, item.format);
          encoder.drawIndexed(item.count, item.copies, item.first);
        } else encoder.draw(item.count, item.copies, item.first);
        prior = item;
      }
      run.bundle = encoder.finish();
      this.stats!.prepassBundleBuilds++;
    } else this.stats!.prepassReusedDraws += n;
    executePrepass(this.state!, run.bundle);
    this.next.set(first, run);
    for (const item of this.pending) r.info.update(item.draw.object, item.count, item.copies);
    this.pending.length = 0;
  }
}
