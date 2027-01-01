/// <reference types="@webgpu/types" />
import * as T from "three/webgpu";
import type { Handle, RenderGraph } from "../../graph/graph.ts";
import { Shader } from "../../graph/shader.ts";
import { rayBuffers } from "../../shared/limits.ts";
import { emitterCapacity, type ViewParams } from "../../shared/view.ts";

// A proposal is a way of choosing a direction, never a cached visibility
// result. IDs are one-based. Keep the optional lookup and score history
// within a single spare storage binding, independent of render resolution.
const maxRegions = 16384;
const maxSlots = 65536;
const maxTriangles = 262144;
const regionStride = 5; // world sphere, emitted power times fill
const headerWords = 4;
const columns = 4, rows = 2;
const tileCount = columns * rows;
const scoreWords = 5; // mass, three first moments, squared distance
const historyWords = tileCount * scoreWords;
// Each shortlisted light is a vec4f and one scalar, rounded to 16 bytes.
const pickWords = tileCount * emitterCapacity * 8;
const tableLimit = headerWords + 2 * maxSlots + maxTriangles + regionStride * maxRegions;
const maxEmitterBytes = 4 * (pickWords + tableLimit + historyWords * maxRegions);

// The trace module is selected before the draw list is submitted. Reserve
// only a spare binding. Never change the shader variant as lights come and go.
export function supportsEmitterFeedback(limits: GPUSupportedLimits, used: number) {
  return used < rayBuffers(limits) &&
    maxEmitterBytes <= Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize) &&
    limits.maxComputeInvocationsPerWorkgroup >= 256 && limits.maxComputeWorkgroupSizeX >= 256;
}

type Region = { sphere: T.Sphere; fill: number };
export type EmitterShape = { regions: Region[]; triangles: Uint16Array };
type Source = {
  shape: EmitterShape;
  owner: number;
  instance: number;
  base: number;
  matrix: T.Matrix4;
  power: number;
  frame: number;
  dirty: boolean;
};

export class EmitterFeedback {
  private readonly sources = new Map<number, Source>();
  private frame = 0;
  private readonly sphere = new T.Sphere();
  private count = 0;
  private triangles = 0;
  private regions = 0;
  private slots = 0;
  private rebuild = true;
  private dirty = false;
  private active = false;
  private encodedFrame = 0;
  private invalidStart = maxRegions;
  private invalidEnd = 0;
  private table = new Uint32Array();
  private values = new Float32Array();
  buffer?: GPUBuffer;

  begin() {
    this.frame++;
    this.count = this.regions = this.triangles = this.slots = 0;
  }

  // The number of angular proposals is unrelated to the draw size.
  // Bound the CPU walk by the remaining space in the actual hit table.
  available(shape: EmitterShape) {
    return Math.min(
      Math.floor((maxRegions - this.regions) / shape.regions.length),
      Math.floor((maxTriangles - this.triangles) / shape.triangles.length)
    );
  }

  retained(slot: number, owner: number, instance: number) {
    const entry = this.sources.get(slot);
    if (entry?.owner === owner && entry.instance === instance) return entry.matrix;
  }

  // Rigid instances share the fit. Retain the packed table while the
  // instance slots and topology are stable, even when the lights move.
  track(slot: number, owner: number, instance: number, shape: EmitterShape, world: T.Matrix4, power: number) {
    if (slot < 0 || slot >= maxSlots || this.regions + shape.regions.length > maxRegions ||
        this.triangles + shape.triangles.length > maxTriangles) return;
    // Traversal order can change without affecting a single ray slot.
    // Keep the dense IDs stable in that case.
    const entry = this.sources.get(slot);
    if (entry?.frame === this.frame) return;
    if (!entry || entry.shape !== shape || entry.owner !== owner || entry.instance !== instance) {
      this.sources.set(slot, { owner, instance, shape, power, matrix: world.clone(), dirty: true, frame: this.frame, base: -1 });
      this.rebuild = true;
    } else {
      entry.frame = this.frame;
      if (entry.power !== power || (entry.matrix !== world && !entry.matrix.equals(world))) {
        entry.matrix.copy(world);
        entry.power = power;
        entry.dirty = this.dirty = true;
      }
    }
    this.count++;
    this.slots = Math.max(this.slots, slot + 1);
    this.triangles += shape.triangles.length;
    this.regions += shape.regions.length;
  }

  private pack(device: GPUDevice) {
    const bounds = headerWords + 2 * this.slots + this.triangles;
    const words = bounds + this.regions * regionStride;
    const size = 4 * (pickWords + (this.active ? words + historyWords * this.regions : headerWords + 4));
    if (!this.buffer || this.buffer.size < size) {
      this.buffer?.destroy();
      this.buffer = device.createBuffer({
        label: "ThreeRT reflection emitters",
        size: Math.min(maxEmitterBytes, Math.ceil(size / 4096) * 4096),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.table = new Uint32Array(this.buffer.size / 4 - pickWords);
      this.values = new Float32Array(this.table.buffer);
      this.rebuild = true;
      this.encodedFrame = 0;
    }
    if (!this.active || !(this.rebuild || this.dirty)) return 0;
    let next = headerWords + 2 * this.slots;
    if (this.rebuild) {
      this.table.fill(0, 0, next);
      // Grow metadata from the front and interleaved scores from the
      // back. A changing slot span cannot relocate an unchanged score.
      this.table.set([this.slots, bounds - headerWords, this.regions, this.table.length - headerWords]);
    }
    let base = 0;
    let lo = this.rebuild ? 0 : words, hi = 0;
    for (const [slot, source] of this.sources) {
      const { shape, power, matrix } = source;
      if (this.rebuild) {
        if (source.base !== base) {
          this.invalidStart = Math.min(this.invalidStart, base);
          this.invalidEnd = Math.max(this.invalidEnd, base + shape.regions.length);
          source.base = base;
        }
        const at = headerWords + slot * 2;
        this.table[at] = next - headerWords;
        this.table[at + 1] = shape.triangles.length;
        for (const index of shape.triangles) this.table[next++] = base + index + 1;
      }
      if (this.rebuild || source.dirty) {
        let cursor = bounds + base * regionStride;
        lo = Math.min(lo, cursor);
        for (const region of shape.regions) {
          const s = this.sphere.copy(region.sphere).applyMatrix4(matrix);
          s.center.toArray(this.values, cursor);
          this.values[cursor + 3] = s.radius;
          this.values[cursor + 4] = Number.isFinite(Math.fround(s.radius + s.center.length()))
            ? power * region.fill : 0;
          cursor += regionStride;
        }
        hi = cursor;
        source.dirty = false;
      }
      base += shape.regions.length;
    }
    if (hi > lo) device.queue.writeBuffer(this.buffer, (pickWords + lo) * 4, this.table, lo, hi - lo);
    this.dirty = false;
    return Math.max(0, hi - lo) * 4;
  }

  // Called even when this frame has to use a different trace variant.
  end() {
    if (this.sources.size === this.count) return;
    for (const [slot, source] of this.sources)
      if (source.frame !== this.frame) this.sources.delete(slot);
    this.rebuild = true;
  }

  prepare(device: GPUDevice, params: ViewParams) {
    // A small scene fits in the existing uniform. No ranking work needed.
    this.active = this.regions > emitterCapacity;
    params.ranksEmitters = Number(this.active);
    if (!this.active) this.rebuild = true;
    return this.pack(device);
  }

  record(graph: RenderGraph, reset: boolean) {
    const table = graph.import("reflection emitters", this.buffer!);
    if (!this.active) return table;
    const fresh = reset || !this.encodedFrame || this.encodedFrame + 1 !== this.frame;
    this.encodedFrame = this.frame;
    this.rebuild = false;
    const start = fresh ? 0 : this.invalidStart;
    const end = fresh ? this.regions : this.invalidEnd;
    this.invalidStart = maxRegions;
    this.invalidEnd = 0;
    if (end > start) graph.addClear(table, this.buffer!.size - end * historyWords * 4, (end - start) * historyWords * 4);
    if (end - start === this.regions) graph.addClear(table, 0, pickWords * 4);
    else graph.addDispatch(ranking.kernel("rankEmitters"), { sources: table }, tileCount);
    return table;
  }

  dispose() {
    this.buffer?.destroy();
    this.buffer = undefined;
    this.sources.clear();
    this.table = new Uint32Array();
    this.values = new Float32Array();
    this.active = false;
    this.rebuild = true;
  }
}

// Rank with one workgroup per screen tile. Build the world-space
// proposals once per view. The trace kernel then reads adjacent entries
// without chasing per-triangle indices for every receiver.
const proposal = /* wgsl */ `
struct ReflectionEmitter { bounds: vec4f, power: f32 }
`;
const feedbackTable = /* wgsl */ `
struct EmitterTable {
  picks: array<ReflectionEmitter, ${tileCount * emitterCapacity}>,
  slots: u32, bounds: u32, count: u32, end: u32,
  rows: array<atomic<u32>>,
}

const MAX_VOTE = 4096.0;

fn emitterScore(id: u32, tile: u32) -> u32 {
  return sources.end - ((id + 1u) * ${tileCount}u - tile) * ${scoreWords}u;
}

fn emitterWord(i: u32) -> u32 { return atomicLoad(&sources.rows[i]); }
fn emitterFloat(i: u32) -> f32 { return bitcast<f32>(emitterWord(i)); }
`;
const ranking = new Shader("ThreeRT reflection emitter selection", proposal + feedbackTable + /* wgsl */ `
@group(0) var<storage, read_write> sources: EmitterTable;
var<workgroup> ranking: array<atomic<u32>, ${emitterCapacity}>;

@compute @workgroup_size(256)
fn rankEmitters(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) tile: vec3u) {
  // One lane can own several of the brightest regions, for instance when a
  // repeated fixture spans a multiple of the workgroup size. Keep enough
  // sorted keys to supply the whole shortlist.
  var held: array<u32, ${emitterCapacity}>;
  for (var i = lane; i < sources.count; i += 256u) {
    let offset = emitterScore(i, tile.x);
    let score = emitterWord(offset);
    if (score > 0u) {
      let next = score - ((score + 7u) >> 3u);
      atomicStore(&sources.rows[offset], next);
      // Decay all moments by the same fraction as the rounded mass.
      let fraction = f32(next)/f32(score);
      for (var j = 1u; j < ${scoreWords}u; j++) {
        let k = offset + j;
        atomicStore(&sources.rows[k], u32(f32(emitterWord(k))*fraction));
      }
    }
    // Compress energy to 16 bits. The low half breaks ties by stable ID.
    var key = pack2x16float(vec2f(0, sqrt(f32(score)))) | select(0u, i + 1u, score > 0u);
    for (var j = 0u; j < ${emitterCapacity}u && key > 0u; j++) {
      let old = held[j];
      held[j] = max(old, key);
      key = min(old, key);
    }
  }
  // Merge the sorted lanes. Keys are unique, so at most one lane advances
  // per round and its cursor cannot pass the round index.
  var cursor = 0u;
  for (var i = 0u; i < ${emitterCapacity}u; i++) {
    let head = held[cursor];
    atomicMax(&ranking[i], head);
    workgroupBarrier();
    if (head > 0u && head == atomicLoad(&ranking[i])) { cursor++; }
  }
  // The winning records may have been decayed by another lane.
  storageBarrier();
  if (lane < ${emitterCapacity}u) {
    var pick: ReflectionEmitter;
    let id = atomicLoad(&ranking[lane]) & 65535u;
    if (id != 0u) {
      let at = sources.bounds + ${regionStride}u * (id - 1u);
      pick.bounds = vec4f(emitterFloat(at), emitterFloat(at+1u), emitterFloat(at+2u), emitterFloat(at+3u));
      pick.power = emitterFloat(at+4u);
      // A shade or a foreground object can leave only part of a source
      // visible. Fit the ordinary hits relative to its moving centre. A
      // uniform disk of radius R has mean squared radius R^2 / 2.
      let k = emitterScore(id-1u,tile.x);
      let mass = f32(emitterWord(k));
      let sums = vec4u(emitterWord(k+1u), emitterWord(k+2u), emitterWord(k+3u), emitterWord(k+4u));
      let moment = vec4f(sums) / (255.0 * max(1.0,mass));
      // Regularize towards the complete disk with one maximum vote.
      // Keep a finite aperture even if all observations coincide.
      let trust = mass / (mass + MAX_VOTE);
      let mean = (2.0*moment.xyz - 1.0) * trust;
      let variance = max(0.0,mix(0.5,moment.w,trust) - dot(mean,mean));
      let scale = clamp(sqrt(2.0*variance),0.4,1.0);
      pick.bounds = vec4f(pick.bounds.xyz + pick.bounds.w*mean, pick.bounds.w*scale);
    }
    sources.picks[${emitterCapacity}u * tile.x + lane] = pick;
  }
}
`);

export function emitterFeedbackWGSL(enabled: boolean) {
  return proposal + /* wgsl */ `
var<private> primaryEmitter: u32;
var<private> primaryEmission: f32;
var<private> primaryPosition: vec3f;
${enabled ? feedbackTable + /* wgsl */ `
@group(0) var<storage, read_write> sources: EmitterTable;
const emitterTiles = vec2u(${columns}, ${rows});
// Select and train the tile at the pixel of the receiver, not at its cell.
var<private> emitterPosition: vec2f;
fn placeEmitters(pixel: vec2i, size: vec2u) { emitterPosition = (vec2f(pixel) + 0.5) * vec2f(emitterTiles) / vec2f(size); }
fn emitterOffset() -> u32 {
  let tile = min(vec2u(emitterPosition), emitterTiles - 1u);
  return (tile.y * emitterTiles.x + tile.x) * ${emitterCapacity}u;
}

fn noteEmitter(slot: u32, triangle: u32, position: vec3f, emission: vec3f) {
  if (params.ranksEmitters == 0u) { return; }
  let y = dot(emission, vec3f(0.2126, 0.7152, 0.0722));
  if (y <= primaryEmission || slot >= sources.slots || triangle >= emitterWord(2u * slot + 1u)) { return; }
  primaryEmitter = emitterWord(emitterWord(2u * slot) + triangle);
  primaryPosition = position;
  primaryEmission = y;
}

// Estimate the second moment of the unguided path. A small cap relative
// to the GGX lobe costs more random trials. Use projected angular size so
// scene units do not affect ranking. No history contributes to radiance.
fn learnEmitter(origin: vec3f, light: vec3f, weight: f32, roughness: f32) {
  if (primaryEmitter == 0u || roughness <= MIRROR_WIDTH) { return; }
  let id = primaryEmitter - 1u;
  let at = sources.bounds + ${regionStride}u * id;
  let center = vec3f(emitterFloat(at), emitterFloat(at+1u), emitterFloat(at+2u));
  let radius = emitterFloat(at+3u);
  // Transmission can leave the first hit much closer than the light.
  let angle = radius / max(distance(center, origin), 1e-12);
  let alpha = roughness * roughness;
  if (!(angle > 0.0 && angle <= 2.0 * alpha)) { return; }
  let y = weight * min(primaryEmission, dot(light, vec3f(0.2126, 0.7152, 0.0722)));
  let relative = min(8.0, alpha / angle);
  let energyVote = min(MAX_VOTE, 64.0 * y*y * relative*relative);
  if (!(energyVote >= 1.0)) { return; }
  let hit = (primaryPosition-center)/max(radius,1e-12);
  let moments = vec4u(round(255.0*saturate(vec4f(0.5*hit+0.5,dot(hit,hit)))));
  // Bilinear splatting shares evidence across tile boundaries. Lights on
  // the opposite side of the view cannot evict a useful local proposal.
  let pos = clamp(emitterPosition - 0.5, vec2f(0), vec2f(emitterTiles - 1u));
  for (var i = 0u; i < 4u; i++) {
    let tile = vec2u(pos) + vec2u(i & 1u, i >> 1u);
    let w = saturate(1.0 - abs(pos - vec2f(tile)));
    let vote = u32(energyVote * w.x * w.y);
    if (vote == 0u) { continue; }
    let offset = emitterScore(id, tile.y * emitterTiles.x + tile.x);
    // Reserve 24 bits of mass and 8 bits per normalized component.
    // A successful reservation bounds all four integer sums, independent
    // of the order in which the contributing threads run.
    var current = emitterWord(offset);
    while (current + vote < (1u << 24u)) {
      let result = atomicCompareExchangeWeak(&sources.rows[offset], current, current + vote);
      if (result.exchanged) {
        let contribution = moments * vote;
        atomicAdd(&sources.rows[offset+1u], contribution.x);
        atomicAdd(&sources.rows[offset+2u], contribution.y);
        atomicAdd(&sources.rows[offset+3u], contribution.z);
        atomicAdd(&sources.rows[offset+4u], contribution.w);
        break;
      }
      current = result.old_value;
    }
  }
}
` : `
fn emitterOffset() -> u32 { return 0u; }
fn noteEmitter(slot: u32, triangle: u32, position: vec3f, emission: vec3f) {}
fn learnEmitter(origin: vec3f, light: vec3f, weight: f32, roughness: f32) {}
`}

fn loadEmitter(offset: u32, index: u32) -> ReflectionEmitter {
  ${enabled ? /* wgsl */ `if (params.ranksEmitters != 0u) {
    let pick = sources.picks[offset + index];
    if (pick.power > 0.0 || index >= params.emitterCount) { return pick; }
  }` : ""}
  return ReflectionEmitter(params.emitterBounds[index], params.emitterPower[index / 4u][index % 4u]);
}
`;
}
