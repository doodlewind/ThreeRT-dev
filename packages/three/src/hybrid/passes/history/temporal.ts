import { ReflectionHistory } from "../reflections/reflection-filter.ts";
import { readReflectionDebug, type ReflectionDebugGrid, type ReflectionDebugView } from "../reflections/reflection-debug.ts";
import { resizeHistory } from "./regrid.ts";
import * as THREE from "three/webgpu";
import { classifyHistory, historyCoordinates, lightPlaces, previousPoseWGSL } from "./history.ts";
import { SignalAge, SignalHistory } from "./history-filter.ts";
import { skyMotionWGSL, skyTurns } from "./sky-motion.ts";
import type { Handle, RenderGraph, Resources } from "../../graph/graph.ts";
import type { Kernel } from "../../graph/shader.ts";
import { LightHistory } from "../../tables/lights/light-history.ts";
import type { FramePlan } from "../../view/frame-plan.ts";
import { motionRegionWGSL, MotionTable } from "../../tables/motion.ts";
import { pixelsWGSL, sameSurfaceWGSL } from "../../shared/pixels.ts";
import type { ViewProgram, Batch } from "../../shared/program.ts";
import { averagesFrames, type Signal, type SignalPlan } from "../../shared/signals.ts";
import { shadowLightCapacity, type ViewParams } from "../../shared/view.ts";

// Read history only from the surface visible at the reprojected point.
// The integer guide preserves the previous device depth and identity exactly.
// motion.xy is current-to-previous displacement in render pixels (no jitter).
/** The motion of every pixel, and whether the last frame saw the surface at it. All signals share the answer. */
export function reprojectionWGSL(view: ViewProgram) {
  const { deformed, guide, grid: { hasHalf } } = view;
  const bounce = !!view.paths, adaptive = view.sampling === "adaptive";
  // Each of its four pixels is another read of the widest texture there is, and memory is what a phone has least of.
  const light = view.screenProbes || [view.signals.diffuse, view.signals.gloss].some(signal => signal?.denoiser === "temporal");
  return /* wgsl */ `
${pixelsWGSL(view)}
${historyCoordinates}
${lightPlaces}
${skyMotionWGSL}
${previousPoseWGSL(deformed)}
${motionRegionWGSL}
${hasHalf ? sameSurfaceWGSL : ""}
${adaptive ? `@group(0) var previousMask: texture_2d_array<f32>;
${bounce ? "@group(0) var previousDiffuse: texture_2d<f32>;" : ""}
${classifyHistory(bounce, view.lightSlots)}` : ""}
@group(0) var oldGuide: texture_2d<u32>;
@group(0) var newGuide: texture_storage_2d<rgba32uint, write>;
@group(0) var velocityOut: texture_storage_2d<rgba16float, write>;
${light ? "@group(0) var lightPastOut: texture_storage_2d<r32uint, write>;" : ""}

// Pixels of the last frame count for the light at a point unless they lie apart from it in depth. The jitter moves the
// samples, so on a detailed wall even the depth varies, and more so at a slant. A bound that varies shows no edge.
fn depthReach(w: f32, facing: f32, random: f32) -> f32 {
  // An orthographic view has one scale at any distance. Half its height stands for the distance.
  let distance = w * select(length(params.previousWorldFromClip[1].xyz), 1.0, params.perspective != 0.0);
  return distance * 0.01 * (0.5 + random) / mix(0.1,1.0,saturate(facing));
}
fn depthGap(z: f32, w: f32, uv: vec2f, shown: f32) -> f32 {
  let m = params.previousWorldFromClip;
  if (params.perspective == 0.0) { return abs(shown - z) * length(m[2].xyz); }
  return abs(1.0/worldFromDepth(m,uv,shown).w - w);
}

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
  ${hasHalf ? "let ray = z == 1.0 || rayHere(px,size);" : "const ray = true;"}
  var age = u32(ray);
  var lightAge = 1u;
  var lightPast = 0u;
  var velocity = vec2f(0);
  let hasMotion = params.hasPreviousView != 0u && id > 0u;
  if (hasMotion) {
    let w = vec4f(unproject(px, size, z).xyz, 1.0);
    let pose = previousPose(px,w.xyz);
    let prevWorld = vec4f(dot(row.x,pose), dot(row.y,pose), dot(row.z,pose), 1.0);
    let prevClip = params.previousClipFromWorld * prevWorld;
    let prevNdc = prevClip.xyz / max(0.000001,prevClip.w);
    let prevPixel = (prevNdc.xy * vec2f(0.5,-0.5) + 0.5) * vec2f(size);
    velocity = historyVelocity(prevPixel - (vec2f(px) + 0.5));
    if (params.hasHistory != 0u && prevClip.w > 0.0 && prevNdc.z >= 0.0 && prevNdc.z < 1.0 &&
        all(prevPixel >= vec2f(0)) && all(prevPixel < vec2f(size))) {
      let dir = normalize(params.eye-w.xyz*params.perspective);
      ${light ? `let past = pastPixels(px,velocity);
      let reach = depthReach(prevClip.w,dot(dir,decodeOct(attr.xy)),progressivePoint(0u,1u,gid.xy,47u).x);
      var frames = 0.0;
      var total = 0.0;
      for (var i = 0u; i < 4u; i++) {
        let tap = pastPixel(past,i);
        if (past.weights[i] <= 0.01 || any(tap < vec2i(0)) || any(tap >= vec2i(size))) { continue; }
        let shown = textureLoad(oldGuide,tap,0);
        if (shownId(shown) == 0u || depthGap(prevNdc.z,prevClip.w,(vec2f(tap)+0.5)/vec2f(size),bitcast<f32>(shown.x)) >= reach) { continue; }
        lightPast |= 1u << i;
        frames += past.weights[i] * f32(shown.z >> 24u);
        total += past.weights[i];
      }
      if (total > 0.0) { lightAge = min(u32(round(frames/total)) + 1u, params.historyLimit); }` : ""}
      let q = historyPixel(px,size,velocity);
      let prev = textureLoad(oldGuide, q, 0);
      let normal = decodeOct(unpack2x16snorm(prev.y));
      let uv = (vec2f(q) + 0.5) / vec2f(size);
      let prevVisible = worldFromDepth(params.previousWorldFromClip, uv, bitcast<f32>(prev.x));
      let delta = prevVisible.xyz / prevVisible.w - prevWorld.xyz;
      // Reject disocclusions in world units, measured along the old plane.
      let tolerance = max(0.0005, 1.75 * prevClip.w / f32(size.y));
      if (shownId(prev) == id && dot(normal, decodeOct(attr.xy)) > 0.87 &&
          abs(dot(delta,normal)) < tolerance && length(delta) < tolerance * 10.0) {
        let previousAge = prev.w & 255u;
        age = min(previousAge + u32(ray), frameLimit(w.xyz));
        ${adaptive ? `if (all(px == sourcePixel(px/stride,size))) {
          ${guide ? `let lobe = resolvedLobe(surface,vec4f(decodeOct(attr.xy),row.info.y));
          let info = vec4f(row.info.x,lobe.w,row.info.zw);
          flags = budgetFlags(q,length(velocity),info,dot(dir,lobe.xyz),select(-1.0,lobeStrength(surface),surface.z >= 0.0),previousAge >= 2u);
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
  ${light ? "textureStore(lightPastOut, px, vec4u(lightPast | (lightAge << 4u)));" : ""}
  textureStore(newGuide, px, vec4u(bitcast<u32>(z), pack2x16snorm(attr.xy), id | (lightAge << 24u), age${guide ? " | tag" : ""}));
  textureStore(velocityOut, px, vec4f(velocity, markedAge(age,ray), ${adaptive ? "f32(flags)" : "z"}));
}
`;
}

/** What a signal of this frame can go on from: one that was made in the same way, if its past is kept here. */
const kept = (signal?: Signal) => signal?.denoiser === "temporal" ? signal.source : undefined;

interface Reprojection {
  velocity: Handle<GPUTexture>;
  /** The surfaces that the last frame showed, and those of this one. */
  last: Handle<GPUTexture>;
  surfaces: Handle<GPUTexture>;
  /** Where the light of a pixel was in the last frame, and for how many frames it has added up. */
  lightPast: Handle<GPUTexture>;
}

// The stable output textures belong to Three's lighting context. A second
// pair of guides and the history of each signal retain the last frame.
export class TemporalFilter {
  readonly motion: MotionTable;
  private readonly previousJitter = new THREE.Vector2();
  private readonly vp = new THREE.Matrix4();
  private readonly worldFromClip = new THREE.Matrix4();
  private readonly eye = new THREE.Vector3();
  private readonly position = new THREE.Vector3();
  private readonly rotation = new THREE.Quaternion();
  private readonly current = new THREE.Quaternion();
  private readonly guides: GPUTexture[] = [];
  private readonly shadows: SignalHistory;
  /** Which lights the shadows belong to, where every pixel has its own. */
  private readonly lightSlots: SignalHistory;
  private readonly diffuse: SignalHistory;
  /** What the probes give to the reflections. */
  private readonly gloss: SignalHistory;
  private readonly reflections: ReflectionHistory;
  /** The diffuse light before its history. A diagnostic reads the roughness in here after the frame. */
  private noisy?: GPUTexture;
  private readonly device: GPUDevice;
  private readonly limit: number;
  private camera?: THREE.Camera;
  private scene?: THREE.Scene;
  private target?: THREE.RenderTarget | null;
  readonly lighting = new LightHistory();
  private projectionScale = 1;
  private parity = 0;
  private frame = 0;
  private historyFrames = 0;
  private readonly occlusionAge = new SignalAge();
  // For each place among the lights with a shadow. So many of them had one in the last frame.
  private readonly shadowAges = Array.from({ length: shadowLightCapacity }, () => new SignalAge());
  private shadowLights = 0;
  velocity?: GPUTexture;

  constructor(device: GPUDevice, limit: number, validateColor = false, packCopies = !validateColor) {
    this.device = device;
    this.shadows = new SignalHistory(device, "visibility");
    this.lightSlots = new SignalHistory(device, "light slots");
    this.diffuse = new SignalHistory(device, "diffuse light");
    this.gloss = new SignalHistory(device, "gloss");
    this.reflections = new ReflectionHistory(device);
    this.motion = new MotionTable(validateColor, packCopies);
    this.limit = limit;
  }

  readDebug(view: ReflectionDebugView, grid: ReflectionDebugGrid) {
    const { velocity, noisy, reflections: { texture, state } } = this;
    if (!noisy || !this.historyFrames || !velocity || !texture || !state) return null;
    return readReflectionDebug(this.device, view, [velocity, noisy, texture, state], this.limit, grid);
  }

  get reflectionBytes() { return this.reflections.bytes; }

  // After prepare(), the view sequence includes the current frame.
  // Radiance can restart without interrupting motion.
  get hasPreviousView() {
    return this.frame > 1;
  }

  reset() {
    this.frame = this.historyFrames = 0;
  }

  hasView(scene: THREE.Scene, camera: THREE.Camera) {
    return this.scene === scene && this.camera === camera;
  }

  prepare(params: ViewParams, scene: THREE.Scene, camera: THREE.Camera, target: THREE.RenderTarget | null, signals: SignalPlan, lights: THREE.Light[], sceneLights?: readonly THREE.Light[], changed = false, jitter: FramePlan["jitter"] = [0, 0]) {
    // What moves feeds the motion guides even when a provider owns the
    // denoised image.
    const { lighting, motion: { bounds } } = this;
    lighting.update(params, scene, sceneLights ?? lights, lights);
    bounds.write(params);
    params.lightChanged = Number(changed || lighting.changed || bounds.incomplete);
    camera.getWorldPosition(this.position);
    camera.getWorldQuaternion(this.current);
    const scale = camera.projectionMatrix.elements[5]!;
    // A camera cut discards screen-space history. A recent, unchanged
    // world surface can still be valid when the camera turns back.
    if (this.motion.renewed || this.scene !== scene || this.camera !== camera || this.target !== target) this.reset();
    else if (Math.abs(this.rotation.dot(this.current)) < 0.94 || this.eye.distanceToSquared(this.position) > 16 ||
        Math.abs(1 - scale / this.projectionScale) > 0.18) this.reset();
    // Shadows do not depend on how bright the sun is, and a sharp reflection follows what this frame saw.
    if (lighting.jumped) {
      this.diffuse.renew();
      this.gloss.renew();
    }
    // All of the light starts over, or only the signals that are new or made in another way.
    const { limit, shadowAges, occlusionAge } = this, restarts = !this.historyFrames;
    // In another layout the mask of the last frame is gone.
    const mask = kept(signals.shadows);
    if (this.shadows.source !== mask) for (const age of [occlusionAge, ...shadowAges]) age.source = undefined;
    this.shadows.begin(mask, restarts, limit);
    this.lightSlots.begin(mask, restarts, limit);
    // A receiver can be older than the shadow of a lamp. Cap the weight at a plain average of the frames there have been.
    const share = (age: SignalAge, source?: string | number) => {
      const frames = age.next(source, restarts, limit);
      return frames > limit ? 1 : frames && (frames - 1) / frames;
    };
    for (let i = 0; i < Math.max(lights.length, this.shadowLights); i++) {
      const light = lights[i], age = shadowAges[i];
      // What stood in the way of a lamp at another place says nothing about it here. How bright it is does not matter. The
      // sun turns all day long, so it goes on.
      if (light && lighting.moved(light)) age.source = undefined;
      params.shadowHistory[i] = share(age, light?.id);
    }
    this.shadowLights = lights.length;
    params.occlusionHistory = share(occlusionAge, signals.occlusion?.source);
    params.diffuseAge = this.diffuse.begin(kept(signals.diffuse), restarts, limit);
    // The same probes light both, so the age of the diffuse light holds for the gloss.
    this.gloss.begin(kept(signals.gloss), restarts, limit);
    params.reflectionAge = this.reflections.begin(kept(signals.reflections), restarts, limit);
    // A radiance change doesn't invalidate geometric motion.
    const frame = this.frame++;
    params.hasPreviousView = Number(this.hasPreviousView);
    params.skyMoves = Number(this.hasPreviousView && !(this.rotation.equals(this.current) && this.projectionScale === scale) && skyTurns(scene, camera));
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
    const turns = averagesFrames(signals.shadows.denoiser);
    params.frame = turns ? frame % 65536 : 0;
    params.hasHistory = Number(this.historyFrames > 0);
    params.historyLimit = this.limit;
    params.accumulates = Number(mask !== undefined);
    params.probesAccumulate = Number(signals.gloss !== undefined);
    params.jitter.set(jitter);
    this.previousJitter.toArray(params.previousJitter);
    this.previousJitter.set(...jitter);
    params.phase = turns ? [0, 3, 1, 2][frame % 4]! : 0;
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
    const lightPast = graph.createTexture({ name: "past of the light", width: image.width, height: image.height, format: "r32uint" });
    const table: Resources = { ...shared, oldGuide: last, newGuide: surfaces, velocityOut: velocity, lightPastOut: lightPast };
    // Adaptive sampling also looks at what the last frame had there.
    for (const { name } of kernel.bindings) {
      if (name === "previousMask") table[name] = this.shadows.last(graph, outputs[0]);
      if (name === "previousDiffuse") table[name] = this.diffuse.last(graph, outputs[1]);
    }
    graph.addDispatch(kernel, table, Math.ceil(image.width / 8), Math.ceil(image.height / 8));
    this.parity = 1 - this.parity;
    return { velocity, last, surfaces, lightPast };
  }

  /** The mask of the last frame, and the lights that it had in its `slots`. */
  previousShadows(graph: RenderGraph, mask: Handle<GPUTexture>, slots: Handle<GPUTexture>): Resources {
    return { previousMask: this.shadows.last(graph, mask), lastLightSlots: this.lightSlots.last(graph, slots) };
  }

  /** Where the lights of this frame's `slots` go for the next one, if its shadows add up. */
  keptSlots(graph: RenderGraph, slots: Handle<GPUTexture>): Resources { return { lightSlotsKept: this.lightSlots.next(graph, slots) }; }

  /** The diffuse light of the last frame. Without any the shader does not read this. */
  previousDiffuse(graph: RenderGraph, { velocity }: Reprojection) {
    return this.diffuse.texture ? graph.import("last diffuse light", this.diffuse.texture) : velocity;
  }

  /** The gloss of the last frame, with the count of its frames. Without any the shader does not use this. */
  previousGloss(graph: RenderGraph, { velocity }: Reprojection) {
    return this.gloss.texture ? graph.import("last gloss", this.gloss.texture) : velocity;
  }

  /** For what this frame alone has of the signals with a past here, before `accumulate` puts it into the outputs. */
  targets(graph: RenderGraph, outputs: readonly Handle<GPUTexture>[], { shadows, diffuse, reflections }: SignalPlan, denoised: boolean) {
    if (!denoised) {
      this.noisy?.destroy();
      this.noisy = undefined;
    }
    const indirect = kept(diffuse) || kept(reflections);
    if (!kept(shadows) && !indirect) return outputs;
    return outputs.map((output, i) => {
      // The filters of the reflections read the roughness beside the diffuse light, and may wait for the light of the probes.
      if (!(i ? indirect : kept(shadows))) return output;
      const { name, resource, shape } = output, { width, height, layers, format } = shape;
      return denoised && i === 1
        ? graph.import("new " + name, this.noisy ??= this.texture(resource!, format, GPUTextureUsage.STORAGE_BINDING))
        : graph.createTexture({ name: "new " + name, width, height, layers, format });
    });
  }

  /** Blends the light of this frame in the `targets` with that of the last ones, each signal on its own. The materials can
   * have the light of the probes apart from the reflections, in `glossOut`. */
  accumulate(graph: RenderGraph, batch: Batch, resources: Resources, { last, surfaces, velocity, lightPast }: Reprojection,
    targets: readonly Handle<GPUTexture>[], outputs: readonly Handle<GPUTexture>[], glossOut?: Handle<GPUTexture>) {
    const { width, height } = outputs[0].resource!;
    const shared: Resources = { ...resources, velocity, lightPast, oldGuide: last };
    const slots = resources.lightSlots as Handle<GPUTexture> | undefined;
    if (batch.accumulateShadows) {
      const lastLightSlots = slots && this.lightSlots.last(graph, slots);
      this.shadows.accumulate(graph, batch.accumulateShadows, { ...shared, lastLightSlots }, targets[0], outputs[0]);
      if (slots) this.lightSlots.turn();
    }
    // The history of the diffuse light also keeps the errors of the reflections, which come first for that reason.
    const errors = graph.createTexture({ name: "reflection errors", width, height, format: "r32uint" });
    const gloss = batch.accumulateGloss && (glossOut ?? graph.createTexture({ name: "gloss", width, height, format: "rgba16float" }));
    if (gloss) this.gloss.accumulate(graph, batch.accumulateGloss!, shared, targets[1], gloss);
    if (batch.accumulateReflections) this.reflections.record(graph, batch, {
      ...shared, diffuseIn: targets[1], specularIn: targets[2], glossIn: gloss, reflectionErrorOut: errors,
      previousDiffuse: batch.accumulateDiffuse && this.diffuse.last(graph, outputs[1]),
    }, surfaces, outputs[2]);
    else if (batch.mixReflections) graph.addDispatch(batch.mixReflections, {
      ...shared, previousSpecular: targets[2], diffuseIn: targets[1], glossIn: gloss, specularOut: outputs[2],
    }, Math.ceil(width / 8), Math.ceil(height / 8));
    if (batch.accumulateDiffuse)
      this.diffuse.accumulate(graph, batch.accumulateDiffuse, { ...shared, reflectionError: errors, glossIn: gloss }, targets[1], outputs[1]);
  }

  private get signals(): SignalHistory[] { return [this.shadows, this.lightSlots, this.diffuse, this.gloss, this.reflections]; }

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
    const old = this.guides[this.parity], past = this.signals.filter(signal => signal.texture);
    let surfaces: GPUTexture | undefined, light: GPUTexture[] = [], state = this.reflections.state;
    if (width && height && keep && old && this.historyFrames && (past.length || !this.shadows.source)) {
      // A compatible size step still needs the previous surface IDs,
      // depth and phase when the provider owns all radiance history.
      const textures = [old, ...past.map(signal => signal.texture!), ...(state ? [state] : [])];
      // Four storage textures are within the limits of any device.
      const moved = [textures.slice(0, 4), textures.slice(4)].flatMap(part =>
        part.length ? resizeHistory(this.device, part, width, height) : []);
      [surfaces, ...light] = moved;
      state &&= moved.at(-1);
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
      for (const [i, signal] of past.entries()) signal.texture = light[i];
      if (state) this.reflections.resume(state);
    }
  }

  dispose() {
    this.resize();
    this.motion.dispose();
    this.camera = this.scene = this.target = undefined;
  }
}
