/// <reference types="@webgpu/types" />
import * as THREE from "three/webgpu";
import { cameraNear, cameraViewMatrix, clearcoatNormalView, clearcoatRoughness, int, mix, normalView, normalWorld, positionView, positionViewDirection, roughness, screenUV, texture3D, uniform, vec3 } from "three/tsl";
import { raysWGSL, shadowQuery } from "../hits/alpha.ts";
import { counterWGSL } from "../../shared/counters.ts";
import type { Handle, Resources } from "../../graph/graph.ts";
import type { HybridStats } from "../../settings/options.ts";
import type { Feature, FeatureScene, FeatureSetup, FeatureView } from "../../view/feature.ts";
import { rayBuffers } from "../../shared/limits.ts";
import { pixelsWGSL } from "../../shared/pixels.ts";
import type { EffectShader, FeatureSwitches, ViewProgram } from "../../shared/program.ts";
import { gatheredRadiance } from "../../shared/receiver.ts";
import type { ViewRecording } from "../../shared/recording.ts";
import type { Builder } from "../../../three-compat.ts";
import { cellShiftWGSL, cellsWGSL, type CellPlan } from "../../shared/cells.ts";
import { directionsWGSL } from "../../shared/directions.ts";
import { radianceWGSL } from "../indirect/radiance.ts";
import { worldPasses, WorldProbes, worldTraceWGSL, worldWGSL, type WorldPlan } from "../indirect/world-probes.ts";

// The light in the air, for everything that the camera sees through: glass, water and smoke. A grid of cells fills the
// view, finer near the camera. Every cell that is not hidden sends nine short rays over the sphere. They end where the
// light of a few probes in the world takes over. The cells share their light with those around them, direction by
// direction, and keep that of the last frames. A surface takes the light on its normal from the cells beside it.

/** The last one ends some 90 m away. */
const plan: CellPlan = { slices: 26, octave: 4, depth: 1 }, { slices, octave } = plan;
/** Along each side of the square of directions. */
const directions = 3;

const airWorld: WorldPlan = {
  name: "Air", levels: 3, grid: 24, extent: 25, resolution: 8, capacity: 1 << 14, probesPerFrame: 100, maxTraces: 2752,
  sphere: 10, guided: false, near: 0,
};
const rayPasses = { ...worldPasses(airWorld), lightCells: "cell rays" };
const cellPasses = {
  measureCells: "cell depth", blurCellsX: "cell filter 1", blurCellsY: "cell filter 2", blurCellsZ: "cell filter 3", gatherCells: "cell light",
};
export type AirPasses = typeof rayPasses & typeof cellPasses;

export class LightVolume implements Feature {
  static readonly stays = "resting";

  static create({ device, options, plan, diffuse }: FeatureSetup) {
    return diffuse && options.lightVolume !== false ? new LightVolume(device, 32 * plan.rays.own.grid.diffuse) : undefined;
  }

  static shaders(view: ViewProgram): EffectShader[] {
    return [
      { label: "light volume", code: airCellsWGSL(view), passes: cellPasses },
      { label: "light volume rays", code: airRaysWGSL(view), passes: rayPasses },
    ];
  }

  private readonly device: GPUDevice;
  /** Pixels along a side of a cell. */
  private readonly cell: number;
  private readonly world: WorldProbes;
  /** The light from all sides, and in alpha whether there is any yet. */
  private readonly ambient = volumeTexture();
  /** Where it comes from. */
  private readonly along = volumeTexture();
  /** The last frame of both. */
  private past?: GPUTexture[];
  private sampler?: GPUSampler;
  private readonly strength = uniform(0).setGroup(THREE.TSL.renderGroup);

  constructor(device: GPUDevice, cell: number) {
    this.device = device;
    this.cell = cell;
    this.world = new WorldProbes(device, airWorld);
  }

  /** The fog takes the light of its surroundings from here. */
  wanted({ air }: FeatureScene, { volumetricFog }: FeatureSwitches) { return air || volumetricFog; }

  /** Its rays have no other table of their own than that of its probes. */
  allowed({ buffers, limits }: FeatureView, { radianceCache }: FeatureSwitches) {
    return buffers + Number(radianceCache) < rayBuffers(limits);
  }

  /** Returns what a shader with `airLight` reads. */
  record(view: ViewRecording, resources: Resources): Resources {
    const { graph } = view, kernels = view.kernels<AirPasses>();
    const width = Math.ceil(view.width / this.cell), height = Math.ceil(view.height / this.cell);
    const { image } = this.ambient as unknown as { image: { width: number; height: number; depth: number } };
    if (image.width !== width || image.height !== height || image.depth !== slices) {
      this.forget();
      this.ambient.setSize(width, height, slices);
      this.along.setSize(width, height, slices);
    }
    this.strength.value = 1;
    this.sampler ??= this.device.createSampler({ magFilter: "linear", minFilter: "linear" });
    // New ones are empty, and what is empty counts for nothing.
    this.past ??= ["ambient", "along"].map(label => this.device.createTexture({ label: "ThreeRT last " + label, dimension: "3d", format: "rgba16float",
      size: [width, height, slices], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST }));
    const [ambientPast, alongPast] = this.past.map(texture => graph.import("last light in the air", texture));
    const cellDepth = graph.createTexture({ name: "depth of cells", width, height, format: "r32float" });
    graph.addDispatch(kernels.measureCells, { ...resources, cellDepthOut: cellDepth }, width, height);

    const table: Resources & { worldTable: Handle<GPUBuffer> } = { ...resources, cellDepth, worldTable: this.world.table(graph) };
    this.world.record(view, table, mark =>
      graph.addDispatch(mark, table, Math.ceil(width / 4), Math.ceil(height / 4), Math.ceil(slices / 4)));
    const rays = { width: width * directions, height: height * directions };
    let light: Handle<GPUTexture> | undefined;
    for (const name of ["lightCells", "blurCellsX", "blurCellsY", "blurCellsZ"] as const) {
      const next = graph.createTexture({ name: "rays of cells", ...rays, layers: slices, format: "rgba16float" });
      graph.addDispatch(kernels[name], { ...table, cellRays: light, cellRaysOut: next }, Math.ceil(rays.width / 8), Math.ceil(rays.height / 8), slices);
      light = next;
    }
    const ambient = view.import("light in the air", this.ambient), along = view.import("direction of the light in the air", this.along);
    graph.addDispatch(kernels.gatherCells, { ...table, cellRays: light, ambientPast, alongPast, volumeSampler: this.sampler, ambientOut: ambient, alongOut: along },
      Math.ceil(width / 4), Math.ceil(height / 4), Math.ceil(slices / 4));
    graph.addTextureCopy(ambient, ambientPast!);
    graph.addTextureCopy(along, alongPast!);
    return { airAmbient: ambient, airAlong: along };
  }

  /** Nothing needs the light now. */
  rest() {
    this.strength.value = 0;
    this.forget();
  }

  /** The light starts over. */
  invalidate() {
    this.forget();
    this.world.invalidate();
  }

  /** The light from afar starts over, and what the cells had goes over into it. */
  lightJumped() { this.world.invalidate(); }

  private forget() {
    this.past?.forEach(texture => texture.destroy());
    this.past = undefined;
  }

  /** Lights a surface in the camera pass. Three skips the light in a context for transparent materials, so this
   * exchanges what the lights and the environment have gathered, before the lighting model uses it. */
  light(builder: Builder, diffuse: THREE.Node<"float">, specular: THREE.Node<"float">) {
    const { lightingModel: model } = builder.context;
    if (!model) return;
    const { ambient, along, strength } = this, { indirect } = model, ortho = builder.camera instanceof THREE.OrthographicCamera;
    model.indirect = function (b) {
      const depth = ortho ? positionView.z.negate().sub(cameraNear) : positionView.z.negate();
      const at = vec3(screenUV, depth.max(0).add(1).log2().mul(octave / slices)).toVar();
      const found = texture3D(ambient, at).level(int(0)).toVar();
      const share = found.a.max(1e-4);
      const light = found.rgb.div(share).toVar();
      const color = light.div(light.dot(luminance).add(1e-5));
      const lean = texture3D(along, at).level(int(0)).rgb.div(share).toVar();
      const weight = found.a.greaterThan(0).select(at.z.oneMinus().mul(2 * slices).saturate().mul(strength), 0).toVar();
      const from = (d: THREE.Node<"vec3">, k: number | THREE.Node<"float">) => light.add(color.mul(lean.dot(d).mul(k))).max(0);
      const context = b.context as unknown as { irradiance: THREE.Node<"vec3">; iblIrradiance?: THREE.Node<"vec3"> };
      const irradiance = from(normalWorld, 2).mul(Math.PI).mul(diffuse).toVar();
      context.irradiance.assign(mix(context.irradiance, irradiance, weight));
      context.iblIrradiance?.assign(mix(context.iblIrradiance, irradiance, weight));
      // The wider the lobe, the less of the direction is left.
      gatheredRadiance(b as unknown as THREE.NodeBuilder).forEach((target, coat) => {
        const n = coat ? clearcoatNormalView : normalView, rough = coat ? clearcoatRoughness : roughness;
        const mirror = positionViewDirection.negate().reflect(n).transformNormalByInverseViewMatrix(cameraViewMatrix);
        target.assign(mix(target, from(mirror, rough.mul(rough).mul(-0.42).add(1).mul(3)).mul(specular), weight));
      });
      indirect.call(this, b);
    };
  }

  report(stats: HybridStats) {
    const { width, height, depth } = (this.ambient as unknown as { image: { width: number; height: number; depth: number } }).image;
    stats.lightVolumeBytes = this.world.bytes + width * height * depth * 32;
  }

  dispose() {
    this.forget();
    this.ambient.dispose();
    this.along.dispose();
    this.world.dispose();
  }
}

const luminance = vec3(0.2126, 0.7152, 0.0722);

function volumeTexture() {
  const texture = new THREE.Storage3DTexture(1, 1, 1);
  texture.type = THREE.HalfFloatType;
  texture.generateMipmaps = false;
  return texture;
}

/** The light that arrives at a place in the picture at some depth. The part along a direction counts `lean` times. */
export const airLightWGSL = /* wgsl */ `
@group(0) var airAmbient: texture_3d<f32>;
@group(0) var airAlong: texture_3d<f32>;
@group(0) var volumeSampler: sampler;
fn airLight(uv: vec2f, depth: f32, direction: vec3f, lean: f32) -> vec3f {
  let at = vec3f(uv, log2(depth + 1.0) * ${octave / slices});
  let found = textureSampleLevel(airAmbient, volumeSampler, at, 0.0);
  if (found.a <= 0.0) { return vec3f(0); }
  let light = found.rgb / found.a;
  let along = textureSampleLevel(airAlong, volumeSampler, at, 0.0).xyz / found.a;
  return max(light * (1.0 + lean * dot(along, direction) / (dot(light, vec3f(0.2126, 0.7152, 0.0722)) + 1e-5)), vec3f(0));
}
`;

const airWGSL = /* wgsl */ `
${cellsWGSL(plan)}
const CELL_DIRECTIONS = ${directions}u;
// A cell that nothing in the picture can take light from is hidden. It stands behind every surface of the tiles
// around it, and a lookup reaches one slice further.
fn cellVisible(cell: vec3u) -> bool {
  let last = vec2i(cellGrid().xy) - 1;
  var farthest = 0.0;
  for (var i = 0; i < 9; i++) {
    let tile = clamp(vec2i(cell.xy) + vec2i(i % 3, i / 3) - 1, vec2i(0), last);
    farthest = max(farthest, textureLoad(cellDepth, tile, 0).r);
  }
  return sliceDepth(max(f32(cell.z) - 1.0, 0.0)) < farthest;
}
`;

const rayWGSL = /* wgsl */ `
${cellShiftWGSL}
@group(0) var cellRaysOut: texture_storage_2d_array<rgba16float, write>;
@compute @workgroup_size(4, 4, 4)
fn markAir(@builtin(global_invocation_id) cell: vec3u) {
  if (any(cell >= cellGrid()) || !cellVisible(cell)) { return; }
  let p = cellPoint(vec3f(cell) + cellShift(params.frame));
  for (var k = 0u; k < 8u; k++) { worldMark(p, k); }
}

@compute @workgroup_size(8, 8)
fn lightCells(@builtin(global_invocation_id) id: vec3u) {
  let cell = vec3u(id.xy / CELL_DIRECTIONS, id.z);
  if (any(cell >= cellGrid())) { return; }
  var light = vec4f(0);
  var at = vec3f(cell) + cellShift(params.frame);
  let front = cellFront(at);
  // A point farther behind a surface than a slice may stand outside the room. It sends no rays, or its light would come
  // through the wall with the filter.
  if (cellVisible(cell) && at.z < front + 1.0) {
    at.z = min(at.z, front);
    let p = cellPoint(at);
    let inside = progressivePoint(0u, 1u, cell.xy, 47u);
    let d = probeDirection((vec2f(id.xy % CELL_DIRECTIONS) + inside) / f32(CELL_DIRECTIONS));
    beginPath(id.xy, id.z, false, 1.0, true);
    pathStart = p;
    pathLevel = worldLevel(p);
    pathReach = select(0.0, worldReach(pathLevel), pathLevel < ${airWorld.levels}u);
    let hit = incoming(p, d, 1u, false, false);
    light = vec4f(limitLight(select(vec3f(0), hit.rgb, all(hit.rgb >= vec3f(0))), onScreen(20.0)), 1.0);
  }
  textureStore(cellRaysOut, id.xy, id.z, light);
}
`;

const gatherWGSL = /* wgsl */ `
@group(0) var cellDepthOut: texture_storage_2d<r32float, write>;
@group(0) var cellRays: texture_2d_array<f32>;
@group(0) var cellRaysOut: texture_storage_2d_array<rgba16float, write>;
@group(0) var ambientPast: texture_3d<f32>;
@group(0) var alongPast: texture_3d<f32>;
@group(0) var volumeSampler: sampler;
@group(0) var ambientOut: texture_storage_3d<rgba16float, write>;
@group(0) var alongOut: texture_storage_3d<rgba16float, write>;

// The farthest surface of a tile, from every second pixel each way. A group shares the work of one tile.
var<workgroup> farthest: atomic<u32>;
@compute @workgroup_size(8, 8)
fn measureCells(@builtin(workgroup_id) tile: vec3u, @builtin(local_invocation_id) lane: vec3u, @builtin(local_invocation_index) index: u32) {
  let tiles = textureDimensions(cellDepthOut);
  let size = textureDimensions(depth);
  let first = tile.xy * size / tiles;
  let end = (tile.xy + 1u) * size / tiles;
  var own = 0.0;
  for (var y = first.y + 2u * lane.y; y < end.y; y += 16u) {
    for (var x = first.x + 2u * lane.x; x < end.x; x += 16u) { own = max(own, textureLoad(depth, vec2u(x, y), 0)); }
  }
  // Floats from zero to one sort as integers.
  atomicMax(&farthest, bitcast<u32>(own));
  workgroupBarrier();
  if (index != 0u) { return; }
  let z = bitcast<f32>(atomicLoad(&farthest));
  let away = select(z * length(params.worldFromClip[2].xyz),
    abs(1.0 / worldFromDepth(params.worldFromClip, vec2f(0.5), z).w), params.perspective != 0.0);
  textureStore(cellDepthOut, tile.xy, vec4f(select(away, 1e8, z >= 1.0)));
}

// Each direction of a cell averages with the same one of the cells around it. Alpha counts those that sent a ray.
fn blurCells(id: vec3u, axis: vec3i) {
  let grid = vec3i(cellGrid());
  let cell = vec3i(vec3u(id.xy / CELL_DIRECTIONS, id.z));
  if (any(cell >= grid)) { return; }
  let side = vec2i(id.xy % CELL_DIRECTIONS);
  var sum = vec4f(0);
  var weights = 0.0;
  for (var i = -3; i <= 3; i++) {
    let at = cell + axis * i;
    if (any(at < vec3i(0)) || any(at >= grid)) { continue; }
    let w = exp(-f32(i * i) / 50.0);
    sum += textureLoad(cellRays, at.xy * i32(CELL_DIRECTIONS) + side, at.z, 0) * w;
    weights += w;
  }
  textureStore(cellRaysOut, id.xy, id.z, sum / weights);
}
@compute @workgroup_size(8, 8)
fn blurCellsX(@builtin(global_invocation_id) id: vec3u) { blurCells(id, vec3i(1, 0, 0)); }
@compute @workgroup_size(8, 8)
fn blurCellsY(@builtin(global_invocation_id) id: vec3u) { blurCells(id, vec3i(0, 1, 0)); }
@compute @workgroup_size(8, 8)
fn blurCellsZ(@builtin(global_invocation_id) id: vec3u) { blurCells(id, vec3i(0, 0, 1)); }

@compute @workgroup_size(4, 4, 4)
fn gatherCells(@builtin(global_invocation_id) id: vec3u) {
  let grid = cellGrid();
  if (any(id >= grid)) { return; }
  let visible = cellVisible(id) && textureLoad(cellRays, id.xy * CELL_DIRECTIONS, id.z, 0).a > 0.0;
  var ambient = vec4f(0);
  var along = vec3f(0);
  if (visible) {
    for (var i = 0u; i < CELL_DIRECTIONS * CELL_DIRECTIONS; i++) {
      let side = vec2u(i % CELL_DIRECTIONS, i / CELL_DIRECTIONS);
      let found = textureLoad(cellRays, id.xy * CELL_DIRECTIONS + side, id.z, 0);
      let light = found.rgb / max(found.a, 1e-4);
      ambient += vec4f(light, 1.0);
      along += probeLuminance(light) * probeDirection((vec2f(side) + 0.5) / f32(CELL_DIRECTIONS));
    }
    ambient /= f32(CELL_DIRECTIONS * CELL_DIRECTIONS);
    along /= f32(CELL_DIRECTIONS * CELL_DIRECTIONS);
  }
  // A hidden cell forgets its light, or it would come back through the wall as the camera moves.
  let before = cellBefore(id);
  if (visible && all(before >= vec3f(0)) && all(before < vec3f(1))) {
    let last = textureSampleLevel(ambientPast, volumeSampler, before, 0.0);
    if (last.a > 0.0) {
      // Cells that were empty say nothing.
      let keeps = 0.9 * last.a;
      ambient = vec4f(mix(ambient.rgb, last.rgb / last.a, keeps), 1.0);
      along = mix(along, textureSampleLevel(alongPast, volumeSampler, before, 0.0).xyz / last.a, keeps);
    }
  }
  textureStore(ambientOut, id, ambient);
  textureStore(alongOut, id, vec4f(along, 0.0));
}
`;

const airRaysWGSL = (view: ViewProgram) => /* wgsl */ `
${raysWGSL(view.paths!("probes"), shadowQuery(!!view.coverage, view.shadowTint))}
${pixelsWGSL(view)}
${view.counters ? counterWGSL : ""}
${radianceWGSL(view)}
${directionsWGSL(true)}
${worldWGSL(airWorld)}
${worldTraceWGSL(airWorld)}
${airWGSL}
${rayWGSL}
`;

const airCellsWGSL = (view: ViewProgram) => /* wgsl */ `
${pixelsWGSL(view)}
${directionsWGSL(true)}
${airWGSL}
${gatherWGSL}
`;
