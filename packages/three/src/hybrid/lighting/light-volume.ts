/// <reference types="@webgpu/types" />
import * as THREE from "three/webgpu";
import { cameraNear, cameraViewMatrix, clearcoatNormalView, clearcoatRoughness, int, mix, normalView, normalWorld, positionView, positionViewDirection, roughness, screenUV, texture3D, uniform, vec3 } from "three/tsl";
import { raysWGSL, shadowQuery } from "../materials/alpha.ts";
import { counterWGSL } from "../view/counters.ts";
import type { Handle, RenderGraph, Resources } from "../graph/graph.ts";
import { pixelsWGSL } from "../view/pixels.ts";
import type { Entry, ViewProgram } from "../view/program.ts";
import { gatheredRadiance } from "../view/receiver.ts";
import type { ViewRecording } from "../view/recording.ts";
import type { Builder } from "../../three-compat.ts";
import { directionsWGSL } from "./directions.ts";
import { radianceWGSL } from "./radiance.ts";
import { WorldProbes, worldEntries, worldTraceWGSL, worldWGSL, type WorldPlan } from "./world-probes.ts";

// The light in the air, for everything that the camera sees through: glass, water and smoke. A grid of cells fills the
// view, finer near the camera. Every cell that is not hidden sends nine short rays over the sphere. They end where the
// light of a few probes in the world takes over. The cells share their light with those around them, direction by
// direction, and keep that of the last frames. A surface takes the light on its normal from the cells beside it.

const slices = 26;
/** For each doubling of the depth. The last one ends some 90 m away. */
const slicesPerOctave = 4;
/** Along each side of the square of directions. */
const directions = 3;

const airWorld: WorldPlan = {
  name: "Air", levels: 3, grid: 24, extent: 25, resolution: 8, capacity: 1 << 14, probesPerFrame: 100, maxTraces: 2752, memory: 1,
  sphere: 10, guided: false,
};
export const airRayEntries = [...worldEntries(airWorld), "lightCells"] as Entry[];
export const airCellEntries: Entry[] = ["measureCells", "blurCellsX", "blurCellsY", "blurCellsZ", "gatherCells"];

export class LightVolume {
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

  record(view: ViewRecording, resources: Resources) {
    const { graph, batch, scene } = view;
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
    graph.addDispatch(batch.measureCells!, { ...resources, cellDepthOut: cellDepth }, width, height);

    const table: Resources & { worldTable: Handle<GPUBuffer> } = { ...resources, cellDepth, worldTable: this.world.table(graph) };
    this.world.record(graph, scene, batch, table, mark =>
      graph.addDispatch(mark, table, Math.ceil(width / 4), Math.ceil(height / 4), Math.ceil(slices / 4)));
    const rays = { width: width * directions, height: height * directions };
    let light: Handle<GPUTexture> | undefined;
    for (const name of ["lightCells", "blurCellsX", "blurCellsY", "blurCellsZ"] as const) {
      const next = graph.createTexture({ name: "rays of cells", ...rays, layers: slices, format: "rgba16float" });
      graph.addDispatch(batch[name]!, { ...table, cellRays: light, cellRaysOut: next }, Math.ceil(rays.width / 8), Math.ceil(rays.height / 8), slices);
      light = next;
    }
    const ambient = view.import("light in the air", this.ambient), along = view.import("direction of the light in the air", this.along);
    graph.addDispatch(batch.gatherCells!, { ...table, cellRays: light, ambientPast, alongPast, volumeSampler: this.sampler, ambientOut: ambient, alongOut: along },
      Math.ceil(width / 4), Math.ceil(height / 4), Math.ceil(slices / 4));
    graph.addTextureCopy(ambient, ambientPast!);
    graph.addTextureCopy(along, alongPast!);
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
      const at = vec3(screenUV, depth.max(0).add(1).log2().mul(slicesPerOctave / slices)).toVar();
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

  get bytes() {
    const { width, height, depth } = (this.ambient as unknown as { image: { width: number; height: number; depth: number } }).image;
    return this.world.bytes + width * height * depth * 32;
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

const cellsWGSL = /* wgsl */ `
@group(0) var cellDepth: texture_2d<f32>;
const SLICES = ${slices}u;
const CELL_DIRECTIONS = ${directions}u;
fn cellGrid() -> vec3u { return vec3u(textureDimensions(cellDepth), SLICES); }
// In metres from the camera, or from the near plane of an orthographic one.
fn sliceDepth(slice: f32) -> f32 { return exp2(slice / ${slicesPerOctave}.0) - 1.0; }
fn depthSlice(depth: f32) -> f32 { return ${slicesPerOctave}.0 * log2(max(depth, 0.0) + 1.0); }
fn clipDepth(clip: vec4f, worldFromClip: mat4x4f) -> f32 {
  return select(clip.z * length(worldFromClip[2].xyz), clip.w, params.perspective != 0.0);
}
// How far away the surface at a pixel is.
fn surfaceDepth(p: vec2i) -> f32 {
  let z = textureLoad(depth, p, 0);
  if (z >= 1.0) { return 1e8; }
  let at = unproject(p, textureDimensions(depth), z);
  return select(z * length(params.worldFromClip[2].xyz), abs(at.w), params.perspective != 0.0);
}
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
fn cellPoint(at: vec3f) -> vec3f {
  let uv = at.xy / vec2f(cellGrid().xy);
  let away = sliceDepth(max(at.z, 0.0));
  if (params.perspective == 0.0) { return worldFromDepth(params.worldFromClip, uv, away / length(params.worldFromClip[2].xyz)).xyz; }
  let world = worldFromDepth(params.worldFromClip, uv, 0.5);
  return params.eye + (world.xyz / world.w - params.eye) * away * abs(world.w);
}
`;

const rayWGSL = /* wgsl */ `
@group(0) var cellRaysOut: texture_storage_2d_array<rgba16float, write>;
fn halton(index: u32, base: u32) -> f32 {
  var i = index;
  var share = 1.0;
  var sum = 0.0;
  while (i > 0u) {
    share /= f32(base);
    sum += share * f32(i % base);
    i /= base;
  }
  return sum;
}
// The whole grid moves within a cell from frame to frame, and the history averages its places.
fn cellShift() -> vec3f {
  let i = params.frame & 1023u;
  return vec3f(halton(i, 2u), halton(i, 3u), halton(i, 5u));
}
@compute @workgroup_size(4, 4, 4)
fn markAir(@builtin(global_invocation_id) cell: vec3u) {
  if (any(cell >= cellGrid()) || !cellVisible(cell)) { return; }
  let p = cellPoint(vec3f(cell) + cellShift());
  for (var k = 0u; k < 8u; k++) { worldMark(p, k); }
}

@compute @workgroup_size(8, 8)
fn lightCells(@builtin(global_invocation_id) id: vec3u) {
  let cell = vec3u(id.xy / CELL_DIRECTIONS, id.z);
  if (any(cell >= cellGrid())) { return; }
  var light = vec4f(0);
  var at = vec3f(cell) + cellShift();
  let size = textureDimensions(depth);
  let pixel = vec2i(clamp(at.xy / vec2f(cellGrid().xy) * vec2f(size), vec2f(0), vec2f(size) - 1.0));
  let front = depthSlice(surfaceDepth(pixel)) - 0.5;
  // A point just behind a surface moves in front of it. One farther behind may stand outside the room and sends no
  // rays, or its light would come through the wall with the filter.
  if (cellVisible(cell) && at.z < front + 1.0) {
    at.z = min(at.z, front);
    let p = cellPoint(at);
    let inside = progressivePoint(0u, 1u, cell.xy, 47u);
    let d = probeDirection((vec2f(id.xy % CELL_DIRECTIONS) + inside) / f32(CELL_DIRECTIONS));
    beginPath(id.xy, id.z, false, 1.0, true);
    pathStart = p;
    pathLevel = worldLevel(p);
    pathReach = select(0.0, worldReach(pathLevel), pathLevel < ${airWorld.levels}u);
    let hit = incoming(p, d, 1u, false);
    light = vec4f(select(vec3f(0), hit.rgb, all(hit.rgb >= vec3f(0))), 1.0);
    // The brightest light of one ray, as bright as twenty on the screen.
    let gain = unpack2x16float(params.meteredExposure.x).x;
    let ceiling = 20.0 / (params.exposure * select(1.0, gain, gain > 0.0));
    let peak = max(light.r, max(light.g, light.b));
    if (peak > ceiling) { light = vec4f(light.rgb * (ceiling / peak), 1.0); }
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
  if (visible && params.hasPreviousView != 0u) {
    let clip = params.previousClipFromWorld * vec4f(cellPoint(vec3f(id) + 0.5), 1.0);
    let at = vec3f(clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5, depthSlice(clipDepth(clip, params.previousWorldFromClip)) / f32(SLICES));
    if (clip.w > 0.0 && all(at >= vec3f(0)) && all(at < vec3f(1))) {
      let last = textureSampleLevel(ambientPast, volumeSampler, at, 0.0);
      if (last.a > 0.0) {
        // Cells that were empty say nothing.
        let keeps = 0.9 * last.a;
        ambient = vec4f(mix(ambient.rgb, last.rgb / last.a, keeps), 1.0);
        along = mix(along, textureSampleLevel(alongPast, volumeSampler, at, 0.0).xyz / last.a, keeps);
      }
    }
  }
  textureStore(ambientOut, id, ambient);
  textureStore(alongOut, id, vec4f(along, 0.0));
}
`;

export const airRaysWGSL = (view: ViewProgram) => /* wgsl */ `
${raysWGSL(view.paths!("probes"), shadowQuery(!!view.coverage, view.tinted))}
${pixelsWGSL(view)}
${view.counters ? counterWGSL : ""}
${radianceWGSL(view)}
${directionsWGSL(true)}
${worldWGSL(airWorld)}
${worldTraceWGSL(airWorld)}
${cellsWGSL}
${rayWGSL}
`;

export const airCellsWGSL = (view: ViewProgram) => /* wgsl */ `
${pixelsWGSL(view)}
${directionsWGSL(true)}
${cellsWGSL}
${gatherWGSL}
`;
