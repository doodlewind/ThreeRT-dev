// What stands still casts the shadow that it cast before. For each shadow map of a directional light (or of one cascade) this
// keeps the depth of all that has not moved, in a map somewhat larger than the shadow map. A frame copies the part of it that the
// light sees now and draws only what moves. The map is made again when something in it changed or the light's view left it.
//
// The larger map, which lets a cascade follow the camera for a while, is an idea of ThreeBlood (MIT, `src/lights/maps.blood`).
import * as T from "three/webgpu";
import { attribute, Fn, ivec2, screenCoordinate, texture, uniform, vec4 } from "three/tsl";

/** The edge around the map, as a share of its size, and around its depth. */
const EDGE = 1 / 16, DEEP = 0.25;
/** A map that is made again within so many frames did not pay, and after a few of these the light is left alone for a while. */
const SOON = 4, PATIENCE = 3, PAUSE = 240;

class Kept {
  readonly camera = new T.OrthographicCamera();
  readonly target: T.RenderTarget;
  readonly mesh: T.Mesh;
  readonly size: number;
  readonly edge: number;
  signature = NaN;
  made = -Infinity;
  fails = 0;
  paused = -Infinity;
  /** Where the light's camera was when the map was made, and in the frame before. */
  readonly from = new T.Matrix4();
  readonly last = new T.Matrix4();
  readonly box = new Float64Array(6);
  readonly shift = uniform(new T.Vector2());
  readonly depth = uniform(new T.Vector2(1, 0));

  constructor(size: number) {
    this.size = size;
    this.edge = Math.round(size * EDGE);
    const full = size + 2 * this.edge, map = new T.DepthTexture(full, full, T.FloatType);
    map.name = "Still shadows";
    this.target = new T.RenderTarget(full, full, { depthTexture: map, type: T.UnsignedByteType });
    this.camera.matrixAutoUpdate = false;
    const material = new T.NodeMaterial();
    material.name = "Still shadows";
    material.allowOverride = false;
    material.lights = material.fog = material.toneMapped = false;
    material.depthFunc = T.AlwaysDepth;
    material.vertexNode = Fn(() => vec4(attribute("position", "vec3").xy, 0, 1))();
    material.colorNode = vec4(0, 0, 0, 1);
    material.depthNode = Fn(() => {
      const d = texture(map).load(ivec2(screenCoordinate.xy.floor().add(this.shift))).r;
      return d.greaterThanEqual(1).select(1, d.mul(this.depth.x).add(this.depth.y).clamp(0, 1));
    })();
    const geometry = new T.BufferGeometry().setAttribute("position", new T.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    const mesh = this.mesh = new T.Mesh(geometry, material);
    mesh.name = "Still shadows";
    mesh.castShadow = true;
    mesh.frustumCulled = false;
    mesh.renderOrder = -1e9;
  }

  dispose() { this.target.dispose(); this.target.depthTexture?.dispose(); this.mesh.geometry.dispose(); (this.mesh.material as T.Material).dispose(); }
}

const turned = (a: T.Matrix4, b: T.Matrix4) => { for (let i = 0; i < 11; i++) if (Math.abs(a.elements[i] - b.elements[i]) > 1e-9) return true; return false; };
const delta = new T.Vector3(), here = new T.Vector3();

export class StillShadows {
  private readonly kept = new Map<T.Camera, Kept>();
  private readonly used = new Map<Kept, number>();
  /** How many maps the last frame copied, and how many were made in it. */
  copied = 0;
  renewed = 0;

  /** The mesh that puts what stands still into the shadow map, to be drawn before all else. Undefined: draw everything.
   *  `make` draws what stands still for the camera that it gets. `signature` changes with any of these objects. */
  use(renderer: T.WebGPURenderer, camera: T.Camera, signature: number, frame: number, make: (camera: T.Camera) => void): T.Mesh | undefined {
    const c = camera as T.OrthographicCamera, target = renderer.getRenderTarget() as T.RenderTarget | null, size = target?.width ?? 0;
    if (!c.isOrthographicCamera || !target?.depthTexture || target.height !== size || size < 256 || renderer.shadowMap.type === T.VSMShadowMap ||
      (renderer.shadowMap as { transmitted?: boolean }).transmitted || (renderer as unknown as { reversedDepthBuffer?: boolean }).reversedDepthBuffer) return;
    let k = this.kept.get(camera);
    if (k && k.size !== size) { k.dispose(); this.kept.delete(camera); k = undefined; }
    if (!k) this.kept.set(camera, k = new Kept(size));
    this.used.set(k, frame);
    const turning = turned(k.last, c.matrixWorld);
    k.last.copy(c.matrixWorld);
    // A light that turns has another picture of everything in each frame.
    if (turning || frame < k.paused) return;
    const wide = (c.right - c.left) / size, high = (c.top - c.bottom) / size;
    const offset = () => {
      delta.setFromMatrixPosition(c.matrixWorld).sub(here.setFromMatrixPosition(k.from));
      const e = k.from.elements;
      return [(delta.x * e[0] + delta.y * e[1] + delta.z * e[2]) / wide, (delta.x * e[4] + delta.y * e[5] + delta.z * e[6]) / high, delta.x * e[8] + delta.y * e[9] + delta.z * e[10]] as const;
    };
    const deep = (c.far - c.near) * DEEP, box = [c.left, c.right, c.top, c.bottom, c.near, c.far];
    let [x, y, z] = offset();
    if (k.signature !== signature || turned(k.from, c.matrixWorld) || box.some((v, i) => v !== k.box[i]) || Math.abs(x) > k.edge || Math.abs(y) > k.edge || Math.abs(z) > deep) {
      if (frame - k.made < SOON) { if (++k.fails >= PATIENCE) { k.fails = 0; k.paused = frame + PAUSE; return; } } else k.fails = 0;
      k.signature = signature;
      k.made = frame;
      k.from.copy(c.matrixWorld);
      k.box.set(box);
      const { camera: own, edge } = k;
      own.left = c.left - edge * wide; own.right = c.right + edge * wide; own.top = c.top + edge * high; own.bottom = c.bottom - edge * high;
      own.near = c.near - deep; own.far = c.far + deep;
      own.coordinateSystem = c.coordinateSystem;
      own.updateProjectionMatrix();
      own.matrix.copy(c.matrixWorld);
      own.matrixWorldNeedsUpdate = true;
      own.layers.mask = c.layers.mask;
      renderer.setRenderTarget(k.target);
      try { make(own); } finally { renderer.setRenderTarget(target); }
      this.renewed++;
      [x, y, z] = [0, 0, 0];
    }
    // The pixels of both maps have to lie on each other. A light that follows something without keeping to them is drawn in full.
    if (Math.abs(x - Math.round(x)) > 0.02 || Math.abs(y - Math.round(y)) > 0.02) { k.fails = 0; k.paused = frame + PAUSE; return; }
    k.shift.value.set(k.edge + Math.round(x), k.edge - Math.round(y));
    const range = c.far - c.near;
    k.depth.value.set((range + 2 * deep) / range, (z - deep) / range);
    this.copied++;
    return k.mesh;
  }

  sweep(before: number) {
    for (const [camera, k] of this.kept) if ((this.used.get(k) ?? 0) < before) { k.dispose(); this.kept.delete(camera); this.used.delete(k); }
  }

  dispose() { for (const k of this.kept.values()) k.dispose(); this.kept.clear(); this.used.clear(); }
}
