// three/webgpu without a GPU: its own tree, geometry and mathematics, and materials that only remember.
export * from 'three/src/Three.Core.js'
import { Material, MeshStandardMaterial, MeshPhysicalMaterial, MeshBasicMaterial, BufferAttribute, InstancedBufferAttribute, RenderTarget, Texture, Mesh, OrthographicCamera, PlaneGeometry, WebGPUCoordinateSystem, CubeTexture } from 'three/src/Three.Core.js'
import { any } from './any.js'
// Moved: an object whose place is what it was needs no new matrix. three.js composes every one at every call.
import { Object3D } from 'three/src/Three.Core.js'
if (__QUICK__) Object3D.prototype.updateMatrixWorld = function (force) {
  if (this.matrixAutoUpdate) {
    const p = this.position, q = this.quaternion, s = this.scale; let c = this.was
    if (c === undefined) { c = this.was = new Float64Array(10); c[0] = NaN }
    if (p.x !== c[0] || p.y !== c[1] || p.z !== c[2] || q.x !== c[3] || q.y !== c[4] || q.z !== c[5] || q.w !== c[6] || s.x !== c[7] || s.y !== c[8] || s.z !== c[9]) {
      this.updateMatrix(); c[0] = p.x; c[1] = p.y; c[2] = p.z; c[3] = q.x; c[4] = q.y; c[5] = q.z; c[6] = q.w; c[7] = s.x; c[8] = s.y; c[9] = s.z
    }
  }
  if (this.matrixWorldNeedsUpdate || force) {
    if (this.matrixWorldAutoUpdate === true) { if (this.parent === null) this.matrixWorld.copy(this.matrix); else this.matrixWorld.multiplyMatrices(this.parent.matrixWorld, this.matrix) }
    this.matrixWorldNeedsUpdate = false; force = true
  }
  const l = this.children; for (let i = 0, n = l.length; i < n; i++) l[i].updateMatrixWorld(force)
}
export const stats = { renders: 0, seen: 0, matrices: 0, views: [] }
class Remembers extends Material { constructor(v) { super(); this.isNodeMaterial = true; this.setValues(v) } setValues(v) { if (v) for (const k in v) this[k] = v[k] } dispose() {} customProgramCacheKey() { return '' } }
export class NodeMaterial extends Remembers {}
const like = (A) => class extends A { constructor(v) { super(); this.isNodeMaterial = true; if (v) for (const k in v) this[k] = v[k] } setValues(v) { if (v) for (const k in v) { if (this[k]?.isColor && !(v[k]?.isColor)) this[k].set(v[k]); else this[k] = v[k] } } }
export const MeshBasicNodeMaterial = like(MeshBasicMaterial), MeshStandardNodeMaterial = like(MeshStandardMaterial), MeshPhysicalNodeMaterial = like(MeshPhysicalMaterial)
const sized = (A) => class extends A { constructor(n, size, T = Float32Array) { const far = typeof n === 'number' && n * size > __ROOM__; super(typeof n === 'number' ? new T(far ? 16 * size : n * size) : n, size); if (far) this.count = n; this.isStorageBufferAttribute = true } }
export const StorageBufferAttribute = sized(BufferAttribute), StorageInstancedBufferAttribute = sized(InstancedBufferAttribute)
export class IndirectStorageBufferAttribute extends StorageBufferAttribute { constructor(n, size) { super(n, size, Uint32Array) } }
export class StorageTexture extends Texture { constructor(w = 1, h = 1) { super({ width: w, height: h }); this.isStorageTexture = true } setSize() {} }
export class CubeRenderTarget extends RenderTarget { constructor(size, o) { super(size, size, o); this.isCubeRenderTarget = true } }
export class QuadMesh extends Mesh { constructor(m) { super(new PlaneGeometry(2, 2), m); this.camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1) } render() {} async compileAsync() {} }
export class WebGPURenderer {
  constructor(o) { this.domElement = o?.canvas; this.shadowMap = {}; this.info = { render: { drawCalls: 0 }, reset() {}, update() {}, autoReset: true }; this.coordinateSystem = WebGPUCoordinateSystem; this.reversedDepthBuffer = true; this.xr = { enabled: false, isPresenting: false }; this.toneMapping = 0; this.toneMappingExposure = 1; this.outputColorSpace = 'srgb'; this.target = null; this.mrt = null; const store = new Map(); this.backend = { device: any, get: (k) => { let v = store.get(k); if (!v) store.set(k, v = { buffer: any, texture: any }); return v }, createRenderPipeline() {}, updateBinding() {}, isWebGPUBackend: true, trackTimestamp: false, set() {}, has: () => true }; this._attributes = { update() {}, delete() {}, get: () => ({}) }; this._geometries = { has: () => true, initGeometry() {}, updateForRender() {}, getIndex: (g) => g.index, get: () => ({}) }; this._nodes = any; this._textures = any; this._bindings = any; this._pipelines = any; this._objects = any; this._renderLists = any }
  async init() {} setSize() {} setPixelRatio() {} setClearAlpha() {} setClearColor() {} getClearAlpha() { return 0 } getDrawingBufferSize(v) { return v.set(1280, 720) } getSize(v) { return v.set(1280, 720) } setAnimationLoop() {} updateFrame() {} initRenderTarget() {} initTexture() {} clear() {} clearDepth() {} compute() {} async computeAsync() {} async compileAsync() {} async dispose() {} hasFeature() { return true } copyTextureToTexture() {} getViewport(v) { return v } setViewport() {} setScissor() {} setScissorTest() {}
  setRenderTarget(t, face) { this.target = t ?? null } getRenderTarget() { return this.target } setMRT(m) { this.mrt = m; return this } getMRT() { return this.mrt } getActiveCubeFace() { return 0 } getActiveMipmapLevel() { return 0 } getRenderObjectFunction() { return null } setRenderObjectFunction() {} getOutputRenderTarget() { return null }
  async readRenderTargetPixelsAsync(t, x, y, w, h) { return new Uint16Array(w * h * 4) }
  /** What a console would do here: the tree's matrices, and a list of what is to be seen. */
  render(scene, camera) {
    stats.renders++
    if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld()
    if (camera.parent === null && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld()
    scene.onBeforeRender?.(this, scene, camera, this.target)
    const list = []; const walk = (o) => { if (!o.visible) return; if (o.isMesh && o.layers.test(camera.layers)) list.push(o); for (const c of o.children) walk(c) }
    walk(scene); stats.seen += list.length; stats.list = list
  }
}
