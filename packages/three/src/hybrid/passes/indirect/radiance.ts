/// <reference types="@webgpu/types" />
import { raysWGSL, shadowQuery } from "../hits/alpha.ts";
import { counterWGSL, record } from "../../shared/counters.ts";
import type { Handle, Resources } from "../../graph/graph.ts";
import type { HybridStats } from "../../settings/options.ts";
import type { Feature, FeatureSetup, FeatureView } from "../../view/feature.ts";
import { pixelsWGSL } from "../../shared/pixels.ts";
import type { EffectShader, ViewProgram } from "../../shared/program.ts";
import type { ViewRecording } from "../../shared/recording.ts";
import { tally } from "../../shared/sampling.ts";
import { averagesFrames } from "../../shared/signals.ts";

const cells = 1 << 18;
const threads = 64;
// A part of the cells is renewed each frame. For the light that arrives a cell
// traces a whole set of rays, for the light of the lamps one to its own surface.
const gatherCells = 5120;
const lampCells = 8192;
// A mirror shows its cells as they are, so they send all of these. Any other light comes from many cells, and where the
// picture has half the rays, half of these are enough for them.
const mostRays = 16;
const gatherRaysOf = ({ grid }: ViewProgram) => mostRays / grid.diffuse;
const buckets = 16;
// Rays of the picture come back to a cell within this time.
const idleFrames = 16;
// A cell that no ray looks at for longer makes room for another.
const unusedFrames = 64;
const headBytes = 32 + 2 * buckets * 4;
const planBytes = headBytes + (gatherCells + lampCells) * 4;
export const radianceBytes = cells * (4 + 4 * 8 + 48) + planBytes;
/** In this order. */
const passes = {
  resolveRadiance: "radiance resolve", chooseCells: "radiance choice", gatherLight: "radiance rays", shareRows: "radiance rows", shareColumns: "radiance columns",
};

// This table belongs to a view. No staging buffers or host readback.
// The shader library supplies the same keying and quantization functions as
// the path tracer.
export class RadianceCache implements Feature {
  static readonly tables = 1;

  static create({ device, options, bounce }: FeatureSetup) {
    return bounce && options.radianceCache !== false ? new RadianceCache(device) : undefined;
  }

  static shaders(view: ViewProgram): EffectShader[] {
    return [{ label: "radiance cache", code: cellRaysWGSL(view), passes }];
  }

  private readonly device: GPUDevice;
  private buffer?: GPUBuffer;
  private indirect?: GPUBuffer;
  // The scene whose light the cells hold. They follow every change in it.
  private world?: object;

  constructor(device: GPUDevice) {
    this.device = device;
  }

  wanted() { return true; }

  allowed({ denoiser, buffers, limits, stats }: FeatureView) {
    const fits = buffers + RadianceCache.tables <= limits.maxStorageBuffersPerShaderStage &&
      radianceBytes <= Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize);
    stats.radianceCacheReason = !averagesFrames(denoiser) ? "temporal-required" : fits ? null : "storage-limit";
    return !stats.radianceCacheReason;
  }

  rest() { this.invalidate(); }
  invalidate() { this.world = undefined; }
  /** Its cells follow every change of the light by themselves. */
  lightJumped() {}

  /** The table, with the light that the last frames left in it. */
  begin({ graph, scene }: Pick<ViewRecording, "graph" | "scene">) {
    this.buffer ??= this.device.createBuffer({
      label: "ThreeRT radiance cache",
      size: radianceBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    this.indirect ??= this.device.createBuffer({ size: 12, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
    const table = graph.import("radiance cache", this.buffer);
    if (this.world !== scene) graph.addClear(table);
    this.world = scene;
    return table;
  }

  /** Rays from the cells see the same scene as the rays of the picture. */
  resolve(view: ViewRecording, table: Handle<GPUBuffer>, resources: Resources) {
    const { graph } = view, kernels = view.kernels<typeof passes>();
    const plan = radianceBytes - planBytes, rays = graph.import("radiance rays", this.indirect!);
    graph.addClear(table, plan, headBytes);
    for (const name of Object.keys(passes) as (keyof typeof passes)[]) {
      if (name !== "gatherLight") graph.addDispatch(kernels[name], resources, cells / threads);
      else {
        // Indirect arguments must not alias a writable storage binding.
        graph.addBufferCopy(table, plan, rays, 12);
        graph.addDispatchIndirect(kernels[name], resources, rays);
      }
    }
  }

  report(stats: HybridStats) { stats.radianceCacheBytes = this.buffer?.size ?? 0; }

  dispose() {
    this.buffer?.destroy();
    this.indirect?.destroy();
  }
}

// Light leaving a surface towards the scene, in world-space cells. A ray that
// reaches a trusted cell needs no material, light or shadow ray at its hit.
// A ray that needs more detail than a cell has shades its hit and takes only
// the indirect light that arrives there.
// Only the passes after tracing write light. Claiming an empty cell
// during tracing is safe because every empty cell has zero confidence.
export const radianceWGSL = ({ radianceLibrary, counters }: ViewProgram) => {
  const counted = !!counters?.sampling;
  return /* wgsl */ `
${radianceLibrary}
struct RadianceCell {
  // A point on the surface, and the level of the cell with the marks below and
  // the lights of the surface.
  position: vec3f, kind: atomic<u32>,
  // Frames without any ray, without one that wants the arriving light, and
  // since that light was traced. Then the bucket in which the cell waits, and
  // a bit for each neighbour behind a wall.
  normal: u32, ages: u32,
  // The same for the outgoing light: frames without a ray that wants it, since
  // it was shaded, and the bucket. Then the part the surface returns of the
  // light that arrives.
  shaded: u32, albedo: u32,
  // What the surface emits and reflects of the lamps, and one if it is there.
  direct: vec2u,
}
// Rays read who owns a cell and then a single light, so each has an array.
struct RadianceTable {
  tags: array<atomic<u32>, ${cells}>,
  // Outgoing radiance with the samples it has seen, then the same for the
  // indirect light that arrives, over the cosine lobe.
  light: array<vec2u, ${cells}>, arriving: array<vec2u, ${cells}>,
  // The arriving light averaged over a row of cells, then over the square
  // around the cell. Rays read the latter.
  row: array<vec2u, ${cells}>, around: array<vec2u, ${cells}>,
  cells: array<RadianceCell, ${cells}>,
  // The cells whose turn it is, the most urgent bucket first: those that trace
  // the arriving light, then those that shade their own surface.
  groups: array<atomic<u32>, 3>, chosen: array<atomic<u32>, 2>,
  lucky: array<atomic<u32>, 2>, spare: u32,
  buckets: array<atomic<u32>, ${2 * buckets}>,
  queue: array<u32, ${gatherCells + lampCells}>,
}
@group(0) var<storage,read_write> radiance: RadianceTable;
const NO_CELL = 0xffffffffu;
// What rays leave at a cell: that the picture asks for it, that a mirror does,
// that a cell the picture asks for does, and that it has a point.
const WANTED = 0x100u;
const MIRRORED = 0x200u;
const PASSED_ON = 0x400u;
const PLACED = 0x800u;
// The first two again. The picture asks for a cell only now and then, so these
// stay until it has not asked for a while.
const KEEPS_DIRECT = 0x1000u;
const KEEPS_MIRROR = 0x2000u;
// Which light a ray of this frame asks for.
const ASKS_LEAVING = 0x4000u;
const ASKS_ARRIVING = 0x8000u;
var<private> pathNoise: u32;
var<private> pathTrains: bool;
var<private> pathShades = false; // it ends at the surface of its own cell
// What such a path found: the light, the part returned of arriving light, and
// one if a cell can hold it.
struct Shaded { light: vec3f, response: vec3f, found: bool }
var<private> pathShaded: Shaded;
var<private> pathMarks: u32;
var<private> pathLights: u32; // the list of the cell's surface
var<private> pathSpread: f32;
var<private> pathFrom: f32; // it passes everything nearer
var<private> pathReach: f32; // and ends here, unless zero
var<private> pathStops: bool; // the hidden side of a solid surface is black and ends it
var<private> pathBehind: bool; // it met one
var<private> pathSides: u32; // DRAWN_SIDES, or zero to meet the hidden sides as well

fn beginPath(cell: vec2u, ray: u32, mirror: bool, spread: f32, leads: bool) {
  let frame = params.frame;
  pathNoise = pcg(cell.x ^ pcg(cell.y ^ pcg(ray ^ (frame << 8u))));
  // Tiles take turns to ask again for the cells they use, and the first ray of
  // each kind is enough for a pixel. Any ray asks for a cell that has no light.
  let tile = cell / 8u;
  pathTrains = leads && (pcg(tile.x ^ pcg(tile.y)) + frame) % 8u == 0u;
  pathMarks = select(WANTED, WANTED | MIRRORED, mirror);
  pathSpread = spread;
  pathReach = 0.0;
}
fn pathEnd() -> f32 { return select(params.secondaryDistance, min(pathReach, params.secondaryDistance), pathReach > 0.0); }

// A cell is a twentieth of its distance wide, and nearby it keeps a size in
// metres, or less in a scene of another unit. The lens makes no difference,
// because rays also land beside and behind the camera: finer cells fill the
// table, and a place without a cell has to light every ray by itself. An
// orthographic view has no distance and counts as one through a lens of 53 degrees.
fn cellWidth(p: vec3f) -> f32 {
  let away = select(2.0 * length(params.worldFromClip[1].xyz), distance(p, params.eye), params.perspective != 0.0);
  return max(max(0.05 * away, min(0.14, 0.08 * away)), max(params.normalBias * 4.0, 1e-6));
}

fn radianceSlot(p: vec3f, n: vec3f, level: i32, claim: bool) -> u32 {
  let voxel = radiance_voxel(p, n, level);
  let key = radiance_key(voxel, level, radiance_direction(n, false), false);
  for (var i = 0u; i < 4u; i++) {
    let slot = (key.x + i) & ${cells - 1}u;
    if (atomicLoad(&radiance.tags[slot]) == key.y) { return slot; }
  }
  // Another ray can take a free cell first, for the same surface or for a
  // different one. The exchange can also fail for no reason.
  var i = 0u;
  for (var tries = 0u; claim && i < 4u && tries < 16u; tries++) {
    let slot = (key.x + i) & ${cells - 1}u;
    let owner = atomicCompareExchangeWeak(&radiance.tags[slot], 0u, key.y);
    if (owner.exchanged) { atomicOr(&radiance.cells[slot].kind, u32(level + 128)); }
    if (owner.exchanged || owner.old_value == key.y) { return slot; }
    i += u32(owner.old_value != 0u);
  }
  return NO_CELL;
}
// The first ray of a frame gives a cell its point, so the light belongs to the
// whole cell in time. While cells trace rays only a new one can get a point.
fn markCell(slot: u32, marks: u32, p: vec3f, n: vec3f, lights: u32) {
  if (slot == NO_CELL) { return; }
  if ((atomicOr(&radiance.cells[slot].kind, marks | PLACED) & PLACED) == 0u) {
    radiance.cells[slot].position = p;
    radiance.cells[slot].normal = pack4x8snorm(vec4f(n, 0.0));
    atomicAnd(&radiance.cells[slot].kind, 0xffffu);
    atomicOr(&radiance.cells[slot].kind, select(0u, lights << 16u, lights < 0x10000u));
  }
}

// A blurred lookup hides the grid, and a blurred level hides its rings. Blur
// towards where the ray came from: that side is open. A cell that reads its own
// light has no ray. It stays at its point, or it could reach behind a thin wall.
fn findCell(p: vec3f, n: vec3f, d: vec3f, claim: bool, arriving: bool) -> u32 {
  let u = vec3f(vec3u(pathNoise, pathNoise >> 10u, pathNoise >> 20u) & vec3u(1023u)) / 1024.0;
  let level = i32(floor(log2(cellWidth(p)) + 0.3 * (u.z - 0.5)));
  if (claim) { return radianceSlot(p, n, level, true); }
  let frame = basis(n);
  var offset = frame * vec3f((u.xy - 0.5) * exp2(f32(level)), 0.0);
  if (dot(offset, d) > 0.0) { offset = -offset; }
  if (all(d == vec3f(0.0))) { offset = vec3f(0.0); }
  let slot = radianceSlot(p + offset, n, level, false);
  if (cellLight(slot, arriving).w > 0.0) { return slot; }
  return radianceSlot(p, n, level, false);
}
// The light that leaves a cell or arrives there, and one in w. Zero
// until there is enough of it. A single turn of its own rays is enough.
fn cellLight(slot: u32, arriving: bool) -> vec4f {
  if (slot == NO_CELL) { return vec4f(0); }
  var light: vec4f;
  if (arriving) { light = halves(radiance.around[slot]); } else { light = halves(radiance.light[slot]); }
  return select(vec4f(0), vec4f(light.rgb, 1.0), light.w >= 1.0);
}
fn hitLight(p: vec3f, n: vec3f, d: vec3f, arriving: bool) -> vec4f {
  return cellLight(findCell(p, n, d, false, arriving), arriving);
}
fn countLookup(found: bool) {${counted ? `
  if (found) { ${record("cacheHits")} } else { ${record("cacheMisses")} }` : ""}
}
`;
};

const passesWGSL = (gatherRays: number) => /* wgsl */ `
// The longer a cell waits the more urgent it is. A new one comes first.
fn bucketOf(waited: f32) -> u32 { return ${buckets - 1}u - min(u32(log2(4.0 * waited)), ${buckets - 1}u); }

@compute @workgroup_size(${threads})
fn resolveRadiance(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (atomicLoad(&radiance.tags[i]) == 0u) { return; }
  countCell();
  let renews = params.frame % ${idleFrames}u == 0u;
  let marks = atomicAnd(&radiance.cells[i].kind,
    ~(ASKS_LEAVING | ASKS_ARRIVING | select(0u, WANTED | MIRRORED | PASSED_ON, renews)));
  if (renews) { atomicAnd(&radiance.cells[i].kind, ~(KEEPS_DIRECT | KEEPS_MIRROR)); }
  atomicOr(&radiance.cells[i].kind, PLACED | ((marks & (WANTED | MIRRORED)) << 4u));
  // A new cell has zeros here. Nothing has asked for either light yet.
  var ages = min(unpack4xU8(select(radiance.cells[i].ages, 0xff00u, radiance.cells[i].ages == 0u)) + vec4u(1u, 1u, 1u, 0u), vec4u(255u));
  var shaded = min(unpack4xU8(select(radiance.cells[i].shaded, 0xffu, radiance.cells[i].shaded == 0u)) + vec4u(1u, 1u, 0u, 0u), vec4u(255u));
  if ((marks & (ASKS_LEAVING | ASKS_ARRIVING)) != 0u) { ages.x = 0u; }
  // Put the outgoing light together again every frame. An average of the whole
  // would add its own delay at every bounce.
  var light = halves(radiance.cells[i].direct);
  if (light.w > 0.0) {
    let p = radiance.cells[i].position;
    let n = normalize(unpack4x8snorm(radiance.cells[i].normal).xyz);
    pathNoise = pcg(i ^ pcg(params.frame));
    let known = hitLight(p, n, vec3f(0), true);
    // The ambient light as it falls on an open surface, where nothing better is known.
    let open = ambientIrradiance(n, lightList(marks >> 16u)) / PI;
    light += vec4f(shareOf(radiance.cells[i].albedo) * select(open, known.rgb, known.w > 0.0), 0.0);
  }
  radiance.light[i] = pack(light);
  if ((marks & ASKS_ARRIVING) != 0u) { ages.y = 0u; }
  if (ages.y <= ${idleFrames}u) {
    // Mirrors show every cell that lags behind.
    let mirror = (atomicLoad(&radiance.cells[i].kind) & KEEPS_MIRROR) != 0u;
    let bucket = bucketOf(select(f32(ages.z) * select(1.0, 4.0, mirror), 2048.0, halves(radiance.arriving[i]).w == 0.0));
    ages.w = (ages.w & 0xf0u) | bucket;
    atomicAdd(&radiance.buckets[bucket], 1u);
  }
  if ((marks & ASKS_LEAVING) != 0u) { shaded.x = 0u; }
  if (shaded.x <= ${idleFrames}u) {
    shaded.z = bucketOf(select(f32(shaded.y), 2048.0, light.w == 0.0));
    atomicAdd(&radiance.buckets[${buckets}u + shaded.z], 1u);
  }
  radiance.cells[i].ages = pack4xU8(ages);
  radiance.cells[i].shaded = pack4xU8(shaded);
}

// Take a place in the queue of a kind, unless more urgent cells fill it.
fn queueCell(slot: u32, kind: u32, bucket: u32, places: u32, perGroup: u32) {
  var before = 0u;
  for (var k = 0u; k < bucket; k++) { before += atomicLoad(&radiance.buckets[kind * ${buckets}u + k]); }
  if (before >= places) { return; }
  // The last bucket that gets places can hold more cells than are left.
  if (before + atomicLoad(&radiance.buckets[kind * ${buckets}u + bucket]) > places &&
      atomicAdd(&radiance.lucky[kind], 1u) >= places - before) { return; }
  let place = atomicAdd(&radiance.chosen[kind], 1u);
  radiance.queue[kind * ${gatherCells}u + place] = slot;
  if (place % perGroup == 0u) { atomicAdd(&radiance.groups[0], 1u); }
  atomicStore(&radiance.groups[1], 1u);
  atomicStore(&radiance.groups[2], 1u);
}
@compute @workgroup_size(${threads})
fn chooseCells(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (atomicLoad(&radiance.tags[i]) == 0u) { return; }
  let ages = unpack4xU8(radiance.cells[i].ages);
  // Empty a cell that nothing asks for. In the other passes cells read each other.
  if (ages.x > ${unusedFrames}u) {
    radiance.light[i] = vec2u(0);
    radiance.arriving[i] = vec2u(0);
    radiance.around[i] = vec2u(0);
    radiance.cells[i].direct = vec2u(0);
    radiance.cells[i].ages = 0u;
    radiance.cells[i].shaded = 0u;
    atomicStore(&radiance.cells[i].kind, 0u);
    atomicStore(&radiance.tags[i], 0u);
    return;
  }
  if (ages.y <= ${idleFrames}u) { queueCell(i, 0u, ages.w & 15u, ${gatherCells}u, ${threads / gatherRays}u); }
  let shaded = unpack4xU8(radiance.cells[i].shaded);
  if (shaded.x <= ${idleFrames}u) { queueCell(i, 1u, shaded.z, ${lampCells}u, ${threads}u); }
}

// So few rays leave noise, and a long memory would only hide a change. So
// cells share the light that arrives with those next to them on the same
// plane, unless a wall stands between them. Outgoing light has the detail of
// textures and shadows, and its cells take no part.
fn share(i: u32, axis: u32) -> vec2u {
  let level = i32(atomicLoad(&radiance.cells[i].kind) & 255u) - 128;
  let n = normalize(unpack4x8snorm(radiance.cells[i].normal).xyz);
  let along = basis(n)[axis] * exp2(f32(level));
  // A cell next to a wall can reach behind it, so it shares nothing that way.
  let walls = 3u << (28u + 2u * axis);
  let alone = (radiance.cells[i].ages & walls) != 0u;
  var sum = vec4f(0);
  for (var k = 0u; k < 3u; k++) {
    var slot = i;
    if (k != 1u) {
      if (alone) { continue; }
      slot = radianceSlot(radiance.cells[i].position + along * (f32(k) - 1.0), n, level, false);
    }
    if (slot == NO_CELL) { continue; }
    if (k != 1u && (radiance.cells[slot].ages & walls) != 0u) { continue; }
    var light: vec4f;
    if (axis == 0u) { light = halves(radiance.arriving[slot]); } else { light = halves(radiance.row[slot]); }
    sum += vec4f(light.rgb, 1.0) * light.w;
  }
  return pack(vec4f(sum.rgb / max(sum.w, 1.0), sum.w));
}
fn gathers(i: u32) -> bool {
  return atomicLoad(&radiance.tags[i]) != 0u && halves(radiance.arriving[i]).w > 0.0;
}
@compute @workgroup_size(${threads})
fn shareRows(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (gathers(i)) { radiance.row[i] = share(i, 0u); }
  else if (radiance.row[i].y != 0u) { radiance.row[i] = vec2u(0); }
}
@compute @workgroup_size(${threads})
fn shareColumns(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (gathers(i)) { radiance.around[i] = share(i, 1u); }
  else if (radiance.around[i].y != 0u) { radiance.around[i] = vec2u(0); }
  // The rays of the next frame set new points.
  if (atomicLoad(&radiance.tags[i]) != 0u) { atomicAnd(&radiance.cells[i].kind, ~PLACED); }
}
`;

/** The rays of the cells, and the passes that choose among them and share their light. */
const cellRaysWGSL = (view: ViewProgram) => {
  const gatherRays = gatherRaysOf(view);
  return /* wgsl */ `
${raysWGSL(view.paths!("cells"), shadowQuery(!!view.coverage, view.shadowTint))}
${pixelsWGSL(view)}
${view.counters ? counterWGSL : ""}
${radianceWGSL(view)}
${passesWGSL(gatherRays)}
fn countUpdate() { ${tally(!!view.counters?.sampling, "cacheUpdates")} }
fn countCell() { ${tally(!!view.counters?.sampling, "cacheCells")} }
fn packShare(v: vec3f) -> u32 { return pack4x8unorm(vec4f(sqrt(saturate(v)), 0.0)); }
fn shareOf(v: u32) -> vec3f { let root = unpack4x8unorm(v).rgb; return root * root; }

// The rays of the cells themselves. They spread evenly over the cosine lobe
// and find light that is already in the cache wherever they can. A single short
// one goes back to the surface of the cell and shades it.
// A cell remembers five turns, and less where the turns are far apart. Light
// goes from cell to cell, and each adds the time that it remembers.
const CELL_TURNS = 5.0;
const CELL_FRAMES = 12.0;
var<workgroup> gathered: array<vec4f, ${threads}>;
// Whether something stands between a cell and the next one on the same plane.
fn wallBeside(slot: u32, side: u32) -> f32 {
  let n = normalize(unpack4x8snorm(radiance.cells[slot].normal).xyz);
  let width = exp2(f32(atomicLoad(&radiance.cells[slot].kind) & 255u) - 128.0);
  let d = basis(n)[side / 2u] * (f32(side % 2u) * 2.0 - 1.0);
  var q: ray_query;
  // Any solid surface will do. Cut-outs are too thin to divide two rooms.
  rayQueryInitialize(&q, scene, RayDesc(0x84u, 4u, 0.0, width, radiance.cells[slot].position + n * 0.1 * width, d));
  rayQueryProceed(&q);
  return select(1.0, 0.0, rayQueryGetCommittedIntersection(&q).kind == 0u);
}
// The new light replaces the old. A cell whose surface has gone holds nothing.
fn shadeCell(slot: u32, found: bool) {
  countUpdate();
  radiance.cells[slot].shaded &= 0xffff00ffu;
  let light = vec4f(limitLight(pathShaded.light, onScreen(BRIGHTEST_RAY)), 1.0);
  radiance.cells[slot].direct = pack(select(vec4f(0), light, found));
  radiance.cells[slot].albedo = packShare(pathShaded.response);
}
@compute @workgroup_size(${threads})
fn gatherLight(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let gathering = (atomicLoad(&radiance.chosen[0]) + ${threads / gatherRays - 1}u) / ${threads / gatherRays}u;
  let gathers = group.x < gathering;
  var place = group.x * ${threads / gatherRays}u + lane / ${gatherRays}u;
  if (!gathers) { place = (group.x - gathering) * ${threads}u + lane; }
  let used = place < atomicLoad(&radiance.chosen[select(1u, 0u, gathers)]);
  let slot = radiance.queue[select(${gatherCells}u + min(place, ${lampCells - 1}u), min(place, ${gatherCells - 1}u), gathers)];
  let marks = atomicLoad(&radiance.cells[slot].kind);
  let rounds = select(1u, ${mostRays / gatherRays}u, gathers && (marks & KEEPS_MIRROR) != 0u);
  let rings = ${gatherRays / 4}u * rounds;
  var light = vec3f(0);
  var wall = 0.0;
  for (var round = 0u; used && round < rounds; round++) {
    let ray = lane % ${gatherRays}u + ${gatherRays}u * round;
    let n = normalize(unpack4x8snorm(radiance.cells[slot].normal).xyz);
    let turn = pcg(slot ^ pcg(params.frame));
    let lift = max(0.1 * exp2(f32(marks & 255u) - 128.0), params.normalBias);
    var origin = radiance.cells[slot].position;
    var d = -n;
    pathNoise = pcg(turn ^ pcg(ray));
    pathSpread = 1.0;
    pathLights = marks >> 16u;
    // Only cells that the picture asks for may ask for others, and those for
    // no more. A surface that is shaded asks on behalf of its own cell.
    let seen = (marks & KEEPS_DIRECT) != 0u;
    if (gathers) {
      let jitter = vec2f(vec2u(turn >> 4u, turn >> 18u) & vec2u(1023u)) / 1024.0;
      let u = (vec2f(vec2u(ray % rings, ray / rings)) + jitter) / vec2f(f32(rings), 4.0);
      let phi = 2.0 * PI * u.y;
      d = basis(n) * vec3f(sqrt(u.x) * vec2f(cos(phi), sin(phi)), sqrt(max(0.0, 1.0 - u.x)));
      origin += n * params.normalBias;
      pathTrains = (turn + ray) % 8u == 0u;
      pathMarks = select(0u, PASSED_ON, seen);
      // A cell can lie within a wall or on its far side.
      pathStops = true;
    } else {
      origin += n * lift;
      pathShades = true;
      pathTrains = true;
      pathMarks = select(marks & PASSED_ON, WANTED, seen);
    }
    let found = incoming(origin, d, 1u, false, false);
    light += select(vec3f(0), limitLight(found.rgb, onScreen(BRIGHTEST_RAY)), all(found.rgb >= vec3f(0)));
    if (!gathers) { shadeCell(slot, pathShaded.found && found.w < 2.0 * lift); }
    else if (ray < 4u) { wall = wallBeside(slot, ray); }
  }
  gathered[lane] = vec4f(light, wall);
  workgroupBarrier();
  if (!used || !gathers || lane % ${gatherRays}u != 0u) { return; }
  countUpdate();
  var sum = vec3f(0);
  for (var k = 0u; k < ${gatherRays}u; k++) { sum += gathered[lane + k].rgb; }
  let walls = vec4f(gathered[lane].w, gathered[lane + 1u].w, gathered[lane + 2u].w, gathered[lane + 3u].w);
  let old = halves(radiance.arriving[slot]);
  let waited = f32(unpack4xU8(radiance.cells[slot].ages).z);
  let turns = min(old.w + 1.0, clamp(CELL_FRAMES / waited, 2.0, CELL_TURNS));
  radiance.arriving[slot] = pack(vec4f(mix(old.rgb, sum / f32(${gatherRays}u * rounds), 1.0 / turns), turns));
  radiance.cells[slot].ages = (radiance.cells[slot].ages & 0x0f00ffffu) | (u32(dot(walls, vec4f(1.0, 2.0, 4.0, 8.0))) << 28u);
}
`;
};
