import { ReflectionHistory } from "./hybrid-reflection-filter.ts";
import { readReflectionDebug, type ReflectionDebugGrid, type ReflectionDebugView } from "./hybrid-reflection-debug.ts";
import { resizeHistory } from "./hybrid-regrid.ts";
import * as THREE from "three/webgpu";
import { classifyHistory, historyCoordinates, previousPoseWGSL } from "./hybrid-history.ts";
import { SignalAge, SignalHistory } from "./hybrid-history-filter.ts";
import { SkyHistory, skyMotionWGSL } from "./hybrid-sky-motion.ts";
import { directPlan, type FramePlan } from "./hybrid-frame-plan.ts";
import type { Handle, RenderGraph, Resources } from "./hybrid-graph.ts";
import type { Batch } from "./hybrid-pipelines.ts";
import type { Kernel } from "./hybrid-shader.ts";
import { LightRegions, regionWGSL } from "./hybrid-relight.ts";
import { LightHistory } from "./hybrid-light-history.ts";
import { MotionTable } from "./hybrid-motion.ts";
import { pixelsWGSL } from "./hybrid-pixels.ts";
import type { SignalSources, ViewProgram } from "./hybrid-variant.ts";
import type { ViewParams } from "./hybrid-view.ts";

// Read history only from the surface visible at the reprojected point.
// The integer guide preserves the previous device depth and identity exactly.
// motion.xy is current-to-previous displacement in render pixels (no jitter).
/** The motion of every pixel, and whether the last frame saw the surface at it. All signals share the answer. */
export function reprojectionWGSL(view: ViewProgram) {
  const { deformed, guide } = view;
  const bounce = !!view.paths, adaptive = view.sampling === "adaptive";
  return /* wgsl */ `
${pixelsWGSL(view)}
${historyCoordinates}
${skyMotionWGSL}
${previousPoseWGSL(deformed)}
${regionWGSL}
${adaptive ? `@group(0) var previousMask: texture_2d<f32>;
${bounce ? "@group(0) var previousDiffuse: texture_2d<f32>;" : ""}
${classifyHistory(bounce)}` : ""}
@group(0) var oldGuide: texture_2d<u32>;
@group(0) var newGuide: texture_storage_2d<rgba32uint, write>;
@group(0) var velocityOut: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8,8)
fn reproject(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(depth);
  if (any(gid.xy >= size)) { return; }
  let px = vec2i(gid.xy);
  let z = textureLoad(depth, px, 0);
  let attr = textureLoad(normals, px, 0);
  let row = movementAt(attr);
  ${guide ? `let surface = textureLoad(reflectionSurface,px,0);
  let tag = reflectionTag(surface);` : ""}
  let id = select(0u, u32(row.info.x), z < 1.0);
  ${adaptive ? "var flags = FULL_BUDGET;" : ""}
  var age = 1u;
  var relit = false;
  var velocity = vec2f(0);
  let hasMotion = params.hasPreviousView != 0u && id > 0u;
  if (hasMotion) {
    let w = vec4f(unproject(px, size, z).xyz, 1.0);
    // A light switch can affect both sides of a subpixel edge. Test its
    // region even where the old ray guide hit a different surface.
    let localLimit = localAge(w.xyz, 255u);
    relit = localLimit == 1u;
    let pose = previousPose(px,w.xyz);
    let prevWorld = vec4f(dot(row.x,pose), dot(row.y,pose), dot(row.z,pose), 1.0);
    let prevClip = params.previousClipFromWorld * prevWorld;
    let prevNdc = prevClip.xyz / max(0.000001,prevClip.w);
    let prevPixel = (prevNdc.xy * vec2f(0.5,-0.5) + 0.5) * vec2f(size);
    velocity = historyVelocity(prevPixel - (vec2f(px) + 0.5));
    if (params.hasHistory != 0u && prevClip.w > 0.0 && prevNdc.z >= 0.0 && prevNdc.z < 1.0 &&
        all(prevPixel >= vec2f(0)) && all(prevPixel < vec2f(size))) {
      let q = historyPixel(px,size,velocity);
      let prev = textureLoad(oldGuide, q, 0);
      let normal = decodeOct(unpack2x16snorm(prev.y));
      let uv = (vec2f(q) + 0.5) / vec2f(size);
      let prevVisible = worldFromDepth(params.previousWorldFromClip, uv, bitcast<f32>(prev.x));
      let delta = prevVisible.xyz / prevVisible.w - prevWorld.xyz;
      // Reject disocclusions in world units, measured along the old plane.
      let tolerance = max(0.0005, 1.75 * prevClip.w / f32(size.y));
      if (prev.z == id && dot(normal, decodeOct(attr.xy)) > 0.87 &&
          abs(dot(delta,normal)) < tolerance && length(delta) < tolerance * 10.0) {
        let previousAge = prev.w & 255u;
        age = min(localLimit, min(previousAge + 1u, params.historyLimit));
        ${adaptive ? `// Geometry may still match after a local lighting reset. Only trust the
        // old budget when the lighting accumulator can use the same history.
        if (age > 1u && all(px == sourcePixel(px/stride,size))) {
          let dir = normalize(params.eye-w.xyz*params.perspective);
          ${guide ? `let lobe = resolvedLobe(surface,vec4f(decodeOct(attr.xy),row.info.y));
          let info = vec4f(row.info.x,lobe.w,row.info.zw);
          flags = budgetFlags(q,length(velocity),info,dot(dir,lobe.xyz),select(-1.0,surface.w,surface.z >= 0.0),previousAge >= 2u);
          if (!sameReflection(tag,prev.w)) { flags |= FULL_REFLECTION | SECOND_REFLECTION; }` :
          "flags = budgetFlags(q, length(velocity), row.info, dot(dir,decodeOct(attr.xy)), -1.0, previousAge >= 2u);"}
        }` : ""}
      }
    }
  } else if (z == 1.0 && params.skyMoves != 0u) {
    // Only supply motion to reconstruction. Keep ID zero and age one
    // so the background cannot inherit a receiver's lighting or color.
    velocity = skyVelocity(px,size);
  }
  ${adaptive && bounce ? `// Diffuse rays light the widest lobe too. Without them it needs its own.
  if (params.diffuseRays > 0u && (row.skipReflection${guide ? " || (surface.z >= 0.0 && surface.w < 0.0)" : ""})) { flags |= SKIP_REFLECTION; }` : ""}
  textureStore(newGuide, px, vec4u(bitcast<u32>(z), pack2x16snorm(attr.xy), id, age${guide ? " | tag" : ""}));
  // Zero marks a hard shading change for native reconstruction. Like age
  // one it has no lighting history. Keep the new guide's actual age above.
  let lightingAge = select(f32(age), 0.0, relit);
  textureStore(velocityOut, px, vec4f(velocity, lightingAge, ${adaptive ? "f32(flags)" : "z"}));
}
`;
}

interface Reprojection {
  velocity: Handle<GPUTexture>;
  /** The surfaces that the last frame showed, and those of this one. */
  last: Handle<GPUTexture>;
  surfaces: Handle<GPUTexture>;
}

// The stable output textures belong to Three's lighting context. A second
// pair of guides and the history of each signal retain the last frame.
export class TemporalFilter {
  readonly motion: MotionTable;
  private readonly previousJitter = new THREE.Vector2();
  // Whether the light of the last prepared frame stayed here and not with a provider.
  private kept = false;
  readonly accumulateLighting: boolean;
  private readonly vp = new THREE.Matrix4();
  private readonly worldFromClip = new THREE.Matrix4();
  private readonly eye = new THREE.Vector3();
  private readonly position = new THREE.Vector3();
  private readonly rotation = new THREE.Quaternion();
  private readonly current = new THREE.Quaternion();
  private readonly guides: GPUTexture[] = [];
  private readonly shadows: SignalHistory;
  private readonly diffuse: SignalHistory;
  private readonly reflections: ReflectionHistory;
  /** The diffuse light before its history. A diagnostic reads the roughness in here after the frame. */
  private noisy?: GPUTexture;
  private readonly device: GPUDevice;
  private readonly limit: number;
  private camera?: THREE.Camera;
  private scene?: THREE.Scene;
  private target?: THREE.RenderTarget | null;
  readonly lighting = new LightHistory();
  readonly regions = new LightRegions();
  /** How many regions of the frame are of moving surfaces. */
  movingRegions = 0;
  private projectionScale = 1;
  private parity = 0;
  private frame = 0;
  private historyFrames = 0;
  // The channels of the visibility: three lights and the occlusion.
  private readonly shadowAges = [0, 1, 2, 3].map(() => new SignalAge());
  private readonly sky = new SkyHistory();
  velocity?: GPUTexture;

  constructor(device: GPUDevice, limit: number, accumulateLighting = true, validateColor = false, packCopies = !validateColor) {
    this.device = device;
    this.shadows = new SignalHistory(device, "visibility");
    this.diffuse = new SignalHistory(device, "diffuse light");
    this.reflections = new ReflectionHistory(device);
    this.motion = new MotionTable(validateColor, packCopies);
    this.limit = limit;
    this.accumulateLighting = accumulateLighting;
  }

  readDebug(view: ReflectionDebugView, grid: ReflectionDebugGrid) {
    const { velocity, noisy, reflections: { texture, state } } = this;
    if (!noisy || !this.kept || !this.historyFrames || !velocity || !texture || !state) return null;
    return readReflectionDebug(this.device, view, [velocity, noisy, texture, state], this.limit, grid);
  }

  get reflectionBytes() { return this.reflections.bytes; }

  // Motion guides may exist without a lighting history. A joint provider
  // takes ownership only for views where it actually runs.
  keepsLight(plan: FramePlan) {
    return this.accumulateLighting && !plan.joint;
  }

  // After prepare(), the view sequence includes the current frame.
  // A lighting cut can restart radiance without interrupting motion.
  get hasPreviousView() {
    return this.frame > 1;
  }

  reset() {
    this.frame = this.historyFrames = 0;
  }

  // A light edit invalidates old radiance. Preserve the sample sequence so
  // an animated light cannot pin a half-resolution pass to one subpixel.
  invalidateLighting() {
    this.historyFrames = 0;
  }

  hasView(scene: THREE.Scene, camera: THREE.Camera) {
    return this.scene === scene && this.camera === camera;
  }

  prepare(params: ViewParams, scene: THREE.Scene, camera: THREE.Camera, target: THREE.RenderTarget | null, lights: THREE.Light[], sceneLights?: readonly THREE.Light[], emission = false, sky?: THREE.Texture, plan = directPlan, sources: SignalSources = { diffuse: "rays", reflections: "rays" }) {
    // Local light regions feed the motion guides even when a provider
    // owns the denoised image.
    const { regions } = this;
    const overflow = regions.update(params,sceneLights ?? lights,this.lighting.writer,emission);
    const cut = this.lighting.update(params, scene, lights, sceneLights, regions) || overflow;
    this.movingRegions = this.motion.bounds.append(params);
    camera.getWorldPosition(this.position);
    camera.getWorldQuaternion(this.current);
    const scale = camera.projectionMatrix.elements[5]!;
    // A camera cut discards screen-space history. A recent, unchanged
    // world surface can still be valid when the camera turns back.
    // A provider that gives up has kept no light here to go on from.
    const keeps = this.keepsLight(plan);
    if (!keeps) this.releaseLight();
    if (cut || this.scene !== scene || keeps !== this.kept) this.invalidateLighting();
    this.kept = keeps;
    if (this.motion.renewed || this.scene !== scene || this.camera !== camera || this.target !== target) this.reset();
    else if (Math.abs(this.rotation.dot(this.current)) < 0.94 || this.eye.distanceToSquared(this.position) > 16 ||
        Math.abs(1 - scale / this.projectionScale) > 0.18) this.reset();
    // All of the light starts over, or only the signals that are new or made in another way.
    const { limit } = this, restarts = !this.historyFrames;
    for (const [i, age] of this.shadowAges.entries()) {
      // A receiver can be older than its lamp's place in this channel. Cap
      // the weight at a plain average of the frames the lamp has been here.
      const frames = age.next(i < 3 ? lights[i]?.id : sources.occlusion, restarts, limit);
      params.shadowHistory[i] = frames > limit ? 1 : frames && (frames - 1) / frames;
    }
    params.diffuseAge = this.diffuse.begin(keeps ? sources.diffuse : undefined, restarts, limit);
    params.reflectionAge = this.reflections.begin(keeps ? sources.reflections : undefined, restarts, limit);
    // A radiance change doesn't invalidate geometric motion.
    const frame = this.frame++;
    params.hasPreviousView = Number(this.hasPreviousView);
    const stableSky = this.sky.update(scene, this.motion.hasBundle ? undefined : sky);
    params.skyMoves = Number(this.hasPreviousView && stableSky && !this.rotation.equals(this.current));
    this.camera = camera;
    this.target = target;
    this.scene = scene;
    this.eye.copy(this.position);
    this.rotation.copy(this.current);
    this.projectionScale = scale;
    this.vp.toArray(params.previousClipFromWorld);
    this.worldFromClip.toArray(params.previousWorldFromClip);
    this.vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.worldFromClip.fromArray(params.worldFromClip);
    // Rotate samples and visit all four half-resolution sub-pixels.
    params.frame = this.accumulateLighting ? frame % 65536 : 0;
    params.hasHistory = Number(this.historyFrames > 0);
    params.historyLimit = this.limit;
    params.accumulates = Number(keeps);
    params.jitter.set(plan.jitter);
    this.previousJitter.toArray(params.previousJitter);
    this.previousJitter.set(...plan.jitter);
    params.phase = this.accumulateLighting ? [0, 3, 1, 2][frame % 4]! : 0;
    this.historyFrames = Math.min(this.historyFrames + 1, this.limit);
    return this.historyFrames;
  }

  /** Where the surfaces were in the last frame. */
  reproject(graph: RenderGraph, kernel: Kernel, shared: Resources, outputs: readonly Handle<GPUTexture>[]): Reprojection {
    const image = outputs[0].resource!, storage = GPUTextureUsage.STORAGE_BINDING;
    this.velocity ??= this.texture(image, "rgba16float", storage);
    this.guides[0] ??= this.texture(image, "rgba32uint", storage);
    this.guides[1] ??= this.texture(image, "rgba32uint", storage);
    const velocity = graph.import("velocity", this.velocity);
    const last = graph.import("last surfaces", this.guides[this.parity]), surfaces = graph.import("surfaces", this.guides[1 - this.parity]);
    const table: Resources = { ...shared, oldGuide: last, newGuide: surfaces, velocityOut: velocity };
    // Adaptive sampling also looks at what the last frame had there.
    for (const { name } of kernel.bindings) {
      if (name === "previousMask") table[name] = this.shadows.last(graph, outputs[0]);
      if (name === "previousDiffuse") table[name] = this.diffuse.last(graph, outputs[1]);
    }
    graph.addDispatch(kernel, table, Math.ceil(image.width / 8), Math.ceil(image.height / 8));
    this.parity = 1 - this.parity;
    return { velocity, last, surfaces };
  }

  /** The diffuse light of the last frame. Without any the shader does not read this. */
  previousDiffuse(graph: RenderGraph, { velocity }: Reprojection) {
    return this.diffuse.texture ? graph.import("last diffuse light", this.diffuse.texture) : velocity;
  }

  /** For the light of this frame alone, before `accumulate` puts it into the outputs. */
  targets(graph: RenderGraph, outputs: readonly Handle<GPUTexture>[], denoised: boolean) {
    if (!denoised) {
      this.noisy?.destroy();
      this.noisy = undefined;
    }
    return outputs.map(({ name, resource }, i) => {
      const { width, height, format } = resource!;
      return denoised && i === 1
        ? graph.import("new " + name, this.noisy ??= this.texture(resource!, format, GPUTextureUsage.STORAGE_BINDING))
        : graph.createTexture({ name: "new " + name, width, height, format });
    });
  }

  /** Blends the light of this frame in the `targets` with that of the last ones, each signal on its own. */
  accumulate(graph: RenderGraph, batch: Batch, resources: Resources, { last, surfaces, velocity }: Reprojection,
    targets: readonly Handle<GPUTexture>[], outputs: readonly Handle<GPUTexture>[]) {
    const { width, height } = outputs[0].resource!;
    const shared: Resources = { ...resources, velocity, oldGuide: last };
    this.shadows.accumulate(graph, batch.accumulateShadows!, shared, targets[0], outputs[0]);
    // The history of the diffuse light also keeps the errors of the reflections, which come first for that reason.
    const errors = graph.createTexture({ name: "reflection errors", width, height, format: "r32uint" });
    if (batch.accumulateReflections) this.reflections.record(graph, batch, {
      ...shared, diffuseIn: targets[1], specularIn: targets[2], reflectionErrorOut: errors,
      previousDiffuse: this.diffuse.last(graph, outputs[1]),
    }, surfaces, outputs[2]);
    if (batch.accumulateDiffuse)
      this.diffuse.accumulate(graph, batch.accumulateDiffuse, { ...shared, reflectionError: errors }, targets[1], outputs[1]);
  }

  private get signals(): SignalHistory[] { return [this.shadows, this.diffuse, this.reflections]; }

  private releaseLight() {
    this.noisy?.destroy();
    this.noisy = undefined;
    for (const signal of this.signals) signal.release();
  }

  private texture({ width, height }: GPUTexture, format: GPUTextureFormat, usage: GPUTextureUsageFlags) {
    return this.device.createTexture({ size: [width, height], format, usage: GPUTextureUsage.TEXTURE_BINDING | usage });
  }

  /** With `keep`, what the last frame left is resampled to the new size. */
  resize(width = 0, height = 0, keep = false) {
    const old = this.guides[this.parity], kept = this.signals.filter(signal => signal.texture);
    let surfaces: GPUTexture | undefined, light: GPUTexture[] = [], state: GPUTexture | undefined;
    if (width && height && keep && old && this.historyFrames && (!this.kept || kept.length)) {
      // A compatible size step still needs the previous surface IDs,
      // depth and phase when the provider owns all radiance history.
      [surfaces, ...light] = resizeHistory(this.device, [old, ...kept.map(signal => signal.texture!)], width, height);
      // A second dispatch keeps the transfer within four storage textures.
      if (this.reflections.state) [state] = resizeHistory(this.device, [this.reflections.state], width, height);
      this.previousJitter.x *= width / old.width;
      this.previousJitter.y *= height / old.height;
    } else this.reset();
    this.releaseLight();
    this.velocity?.destroy();
    this.velocity = undefined;
    for (const t of this.guides) t.destroy();
    this.guides.length = 0;
    if (surfaces) {
      this.parity = 0;
      this.guides.push(surfaces);
      for (const [i, signal] of kept.entries()) signal.texture = light[i];
      if (state) this.reflections.resume(state);
    }
  }

  dispose() {
    this.resize();
    this.motion.dispose();
    this.camera = this.scene = this.target = undefined;
  }
}
