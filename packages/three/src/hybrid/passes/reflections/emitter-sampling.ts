import * as T from "three/webgpu";
import type { EmitterFeedback, EmitterShape } from "./emitter-feedback.ts";
import type { BatchedObjects, Shape as OwnShape } from "../../scene/batched.ts";
import { emitterCapacity } from "../../shared/view.ts";
import type { ViewParams } from "../../shared/view.ts";
import { hitAt } from "../../tables/materials/layout.ts";
import type { InstanceReader, Placed } from "../../tables/rays/reader.ts";

// Direction proposals only. A rejected or omitted source remains visible
// to ordinary reflection rays. No proposal substitutes for a scene hit.
export { emitterCapacity };

type Shape = EmitterShape & {
  position: T.BufferAttribute; index: T.BufferAttribute | null;
  pv: number; iv: number; start: number; count: number;
  fallback: EmitterShape["regions"];
  maxFill: number;
};

type Light = { shape: Shape; power: number; limit: number };

// Build one proposal per connected island. A draw can contain many separate
// lights. Weld coincident positions across UV/normal seams, including in
// unindexed meshes, without relying on a scene-specific distance tolerance.
function fit(position: T.BufferAttribute, index: T.BufferAttribute | null, start: number, count: number) {
  const point = (v: T.Vector3, i: number) => v.fromBufferAttribute(position, index ? index.getX(i) : i);
  const a = new T.Vector3(), b = new T.Vector3(), c = new T.Vector3();
  const parents = new Uint16Array(count / 3);
  function root(i: number) {
    while (i !== parents[i]) {
      parents[i] = parents[parents[i]];
      i = parents[i];
    }
    return i;
  }
  const vertices = new Map<string, number>();
  for (let i = 0; i < parents.length; i++) {
    parents[i] = i;
    for (let k = 0; k < 3; k++) {
      point(a, start + 3 * i + k);
      const key = `${a.x}/${a.y}/${a.z}`;
      const other = vertices.get(key);
      if (other === undefined) vertices.set(key, i);
      else parents[root(i)] = root(other);
    }
  }
  const parts = new Map<number, { id: number; box: T.Box3; area: number }>();
  const triangles = new Uint16Array(parents.length);
  for (let i = 0; i < parents.length; i++) {
    const key = root(i);
    let part = parts.get(key);
    if (!part) {
      part = { id: parts.size, box: new T.Box3(), area: 0 };
      parts.set(key, part);
    }
    triangles[i] = part.id;
    const j = start + 3 * i;
    point(a, j); point(b, j + 1); point(c, j + 2);
    part.box.expandByPoint(a).expandByPoint(b).expandByPoint(c);
    part.area += 0.5 * b.sub(a).cross(c.sub(a)).length();
  }
  const regions = Array.from(parts.values(), ({ box, area }) => {
    const sphere = box.getBoundingSphere(new T.Sphere());
    const fill = sphere.radius > 0 ? Math.min(1, area / (Math.PI * sphere.radius ** 2)) : 0;
    return { sphere, fill };
  });
  const fallback = regions.length <= emitterCapacity ? regions
    : regions.slice().sort((a, b) => b.fill - a.fill).slice(0, emitterCapacity);
  const maxFill = fallback.reduce((best, region) => Math.max(best, region.fill), 0);
  return { regions, triangles, fallback, maxFill };
}

export class ReflectionEmitters implements InstanceReader {
  readonly feedback?: EmitterFeedback;
  private readonly shapes = new WeakMap<object,Shape>();
  private readonly sphere = new T.Sphere();
  private readonly local = new T.Matrix4();
  private readonly world = new T.Matrix4();
  private weakest = 0;
  /** That of the mesh whose copies are placed, or of each shape if every copy has one of its own. */
  private light?: Light;
  private readonly lights = new Map<OwnShape, Light | undefined>();
  private power = 0;

  private readonly params: ViewParams;

  constructor(params: ViewParams, feedback?: EmitterFeedback) {
    this.params = params;
    this.feedback = feedback;
  }

  begin() {
    this.feedback?.begin();
    this.params.emitterCount = this.params.ranksEmitters = 0;
    this.weakest = 0;
  }

  // Fit the local geometry once, independently of instance count. Shapes that share a geometry are fitted one by one.
  prepare(geometry: T.BufferGeometry, power: number, count: number, start: number, length: number, own?: OwnShape) {
    if (!(power > 0) || !Number.isFinite(Math.fround(power)) || !Number.isInteger(count) ||
        count < 1 || length < 3 || length > 3*4096 || length % 3 !== 0 ||
        start < 0 || !Number.isInteger(start)) return;
    const position = geometry.getAttribute("position"), index = geometry.index;
    if (!(position instanceof T.BufferAttribute) || position.usage !== T.StaticDrawUsage ||
        (index && index.usage !== T.StaticDrawUsage) || start + length > (index ?? position).count) return;
    const pv = own?.positions ?? position.version, iv = own?.indices ?? index?.version ?? 0;
    let shape = this.shapes.get(own ?? geometry);
    if (!shape || shape.position !== position || shape.index !== index ||
        shape.pv !== pv || shape.iv !== iv || shape.start !== start || shape.count !== length) {
      shape = { position, index, pv, iv, start, count: length, ...fit(position, index, start, length) };
      this.shapes.set(own ?? geometry,shape);
    }
    // Keep the compact uniform available even when feedback is full.
    const limit = Math.min(count, Math.max(emitterCapacity, this.feedback?.available(shape) ?? 0));
    return { shape, power, limit };
  }

  retainRange(light: Light, object: T.Mesh, slots: Int32Array, start: number, end: number) {
    const limit = Math.min(end, light.limit);
    for (let i = start; i < limit; i++)
      this.place(light, object, i, slots[i], this.feedback?.retained(slots[i], object.id, i));
  }

  open(mesh: Placed) {
    const { draw: { geometry, parts, deformed, batched }, traced, met, count } = mesh, [{ hit, start, count: length }] = parts;
    if (!traced || !(met & 4) || parts.length > 1 || deformed || !hit) return false;
    // Spend directional samples on HDR sources. Ordinary surface
    // colours and weak self-lighting keep the same sample pattern
    // whether the mesh is rigid, baked or deformed on the GPU.
    const { values, info } = hit, { emissive: at } = hitAt, power = this.power = Math.max(values[at], values[at + 1], values[at + 2]);
    if (info.fn || !(power > 1)) return false;
    this.lights.clear();
    this.light = batched ? undefined : this.prepare(geometry, power, count, start, length);
    if (this.light) mesh.poses = true;
    return !!batched || !!this.light;
  }

  keep(mesh: Placed, start: number, end: number) {
    if (this.light) this.retainRange(this.light, mesh.draw.o, mesh.slots, start, end);
    else for (let i = start; i < end; i++) this.placeObject(mesh, i, mesh.slots[i]);
  }

  change(mesh: Placed, i: number) {
    const { light } = this, { draw: { o }, slot, rows, at, world } = mesh;
    if (!light) this.placeObject(mesh, i, slot);
    else if (rows) this.placeRowMajor(light, o, i, slot, rows, at);
    else this.place(light, o, i, slot, world);
  }

  /** Nothing that a program moves is among them. */
  whole() {}

  /** An object of a batch, with the light of its own shape. */
  private placeObject({ draw: { o, geometry, batched }, count }: Placed, i: number, slot: number) {
    const { lights, power } = this, own = batched!.shapes[i]!;
    if (!lights.has(own)) lights.set(own, this.prepare(geometry, power, count, own.start, own.count, own));
    const light = lights.get(own);
    if (light) this.place(light, o, i, slot);
  }

  // Consume exactly the transform already resolved for the native ray scene.
  placeRowMajor(light: Light, object: T.Mesh, i: number, slot: number, m: Float32Array, at: number) {
    if (slot < 0 || i >= light.limit) return;
    this.world.set(
      m[at], m[at+1], m[at+2], m[at+3],
      m[at+4], m[at+5], m[at+6], m[at+7],
      m[at+8], m[at+9], m[at+10], m[at+11],
      0, 0, 0, 1
    );
    this.place(light, object, i, slot, this.world);
  }

  place(light: Light, object: T.Mesh, instance: number, slot: number, world?: T.Matrix4) {
    if (slot < 0 || instance >= light.limit) return;
    const { shape, power } = light;
    // A previously dim instance can enter the table on a retained frame.
    if (!world) {
      world = object.matrixWorld;
      if (object instanceof T.InstancedMesh) {
        object.getMatrixAt(instance, this.local);
        world = this.world.multiplyMatrices(world, this.local);
      }
    }
    this.feedback?.track(slot, object.id, instance, shape, world, power);
    if (this.params.emitterCount === emitterCapacity && Math.fround(power * shape.maxFill) <= this.params.emitterPower[this.weakest]) return;
    for (const region of shape.fallback) this.insert(region.sphere, world, power * region.fill);
  }

  end() { this.feedback?.end(); }

  private insert(bounds: T.Sphere, matrix: T.Matrix4, power: number) {
    power = Math.fround(power);
    if (!(power > 0)) return;
    const s = this.sphere.copy(bounds).applyMatrix4(matrix);
    if (!(s.radius > 0) || !Number.isFinite(Math.fround(s.radius + s.center.length()))) return;
    const { emitterPower: powers, emitterBounds: spheres, emitterCount: count } = this.params;
    let i = count < emitterCapacity ? count : this.weakest;
    if (count === emitterCapacity && power <= powers[i]) return;
    // Repeated bounds describe the same angular distribution.
    for (let j = 0; j < count; j++) {
      if (spheres[4*j+3] === Math.fround(s.radius) && spheres[4*j] === Math.fround(s.center.x) &&
          spheres[4*j+1] === Math.fround(s.center.y) && spheres[4*j+2] === Math.fround(s.center.z)) {
        if (powers[j] >= power) return;
        i = j;
        break;
      }
    }
    s.center.toArray(spheres,4*i);
    spheres[4*i+3] = s.radius;
    powers[i] = power;
    if (i === count) this.params.emitterCount++;
    if (this.params.emitterCount === emitterCapacity) {
      this.weakest = 0;
      for (let j = 1; j < emitterCapacity; j++)
        if (powers[j] < powers[this.weakest]) this.weakest = j;
    }
  }
}

// A cone stores its axis and 1-cos(theta). Its solid angle is 2*pi*w.
// Keep GGX support everywhere, even for incomplete or stale proposals.
export const reflectionPdfWGSL = /* wgsl */ `
struct EmitterCones {
  a: vec4f, b: vec4f, c: vec4f, d: vec4f,
  mass: vec4f,
}

fn capDensity(cone: vec4f, d: vec3f, selected: bool) -> f32 {
  let delta = d - cone.xyz;
  // A sampled direction close to the rim can round outside its own
  // tiny cap in f32. Its generating density must always be included.
  return select(0.0, 1.0 / max(cone.w, 1e-12), selected || dot(delta, delta) <= 2.0 * cone.w);
}

// Balance N-1 visible-normal samples against one sample of the mixture.
// Every cone containing the direction contributes to the PDF, regardless
// of the strategy that drew it or the surface ultimately hit.
fn reflectionPdfRatio(p: EmitterCones, d: vec3f, selected: u32, count: u32,
                      a2: f32, nh: f32, nvPlusGv: f32) -> f32 {
  let density = dot(p.mass, vec4f(capDensity(p.a, d, selected == 0u), capDensity(p.b, d, selected == 1u),
                                  capDensity(p.c, d, selected == 2u), capDensity(p.d, d, selected == 3u)));
  let k = nh * nh * a2 + (1.0 - nh * nh);
  let ratio = density * nvPlusGv * k * k / a2;
  // One random draw from the 50/50 mixture has the same likelihood
  // ratio as taking one draw from each distribution and averaging.
  let n = f32(max(2u, count));
  return n / (n - 1.0 + ratio);
}
`;

export const emitterSampling = reflectionPdfWGSL + /* wgsl */ `
fn reflectionCones(origin: vec3f, n: vec3f, v: vec3f, alpha: f32, count: u32, sharedWeight: bool) -> EmitterCones {
  var p: EmitterCones;
  if (count == 0u || alpha <= MIRROR_WIDTH * MIRROR_WIDTH) { return p; }
  // A lone normalized sample loses its PDF correction if the next
  // pass consumes only RGB. Keep its original distribution in that case.
  if (count == 1u && (!sharedWeight || params.accumulates == 0u)) { return p; }
  let axis = reflect(-v, n);
  let width = alpha * alpha;
  let offset = emitterOffset();
  let candidates = select(params.emitterCount, ${emitterCapacity}u, params.ranksEmitters != 0u);
  for (var i = 0u; i < candidates; i++) {
    let emitter = loadEmitter(offset, i);
    if (emitter.power <= 0.0) { continue; }
    let delta = emitter.bounds.xyz - origin;
    let d2 = dot(delta, delta);
    let r2 = emitter.bounds.w * emitter.bounds.w;
    if (d2 <= r2 || r2 > 4.0 * width * d2) { continue; }
    let dir = delta * inverseSqrt(d2);
    let deviation = dir - axis;
    // The lobe has long tails: one ray in ten leaves it by more than six widths, and lights up a spot if it meets a lamp
    // there. By more than twenty it is one in a hundred.
    if (dot(n, dir) <= 0.0 || dot(deviation, deviation) > 400.0 * width) { continue; }
    let sin2 = r2 / d2;
    let cap = sin2 / (1.0 + sqrt(max(0.0, 1.0 - sin2)));
    if (cap < 1e-12) { continue; }
    // Project the source through the half vector. Angular distance from
    // the mirror direction alone badly misranks sources at grazing angles.
    let h = v + dir;
    let h2 = dot(h, h);
    let nh = dot(n, h);
    let slope = (max(0.0, h2 - nh*nh) + nh*nh * width) / max(h2, 1e-12);
    let score = emitter.power * cap / max(slope * slope, 1e-14);
    let cone = vec4f(dir, cap);
    if (score > p.mass.x) {
      p.d = p.c; p.c = p.b; p.b = p.a; p.a = cone;
      p.mass = vec4f(score, p.mass.xyz);
    } else if (score > p.mass.y) {
      p.d = p.c; p.c = p.b; p.b = cone;
      p.mass = vec4f(p.mass.x, score, p.mass.yz);
    } else if (score > p.mass.z) {
      p.d = p.c; p.c = cone;
      p.mass = vec4f(p.mass.xy, score, p.mass.z);
    } else if (score > p.mass.w) {
      p.d = cone; p.mass.w = score;
    }
  }
  p.mass /= max(dot(p.mass, vec4f(1)), 1e-30);
  return p;
}

// Reuse the uniform position within the selected CDF interval to sample
// the cap. The original two low-discrepancy dimensions are sufficient.
struct EmitterSample { direction: vec3f, selected: u32 }

fn sampleCone(p: EmitterCones, point: vec2f) -> EmitterSample {
  var selected = 0u;
  var cone = p.a;
  var start = 0.0;
  var mass = p.mass.x;
  if (point.x >= mass && p.mass.y > 0.0) {
    start = mass; cone = p.b; mass = p.mass.y; selected = 1u;
    if (point.x >= start + mass && p.mass.z > 0.0) {
      start += mass; cone = p.c; mass = p.mass.z; selected = 2u;
      if (point.x >= start + mass && p.mass.w > 0.0) {
        start += mass; cone = p.d; mass = p.mass.w; selected = 3u;
      }
    }
  }
  let drop = cone.w * saturate((point.x - start) / mass);
  let angle = 2.0 * PI * point.y;
  let dir = basis(cone.xyz) * vec3f(vec2f(cos(angle), sin(angle)) * sqrt(drop * (2.0 - drop)), 1.0 - drop);
  return EmitterSample(dir, selected);
}
`;
