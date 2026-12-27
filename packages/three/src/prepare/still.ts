// Draws a prepared scene with three.js on any GPU: the processor chooses what of each surface is worth drawing from
// here, puts its indices one after the other, and each material is one ordinary draw. A weak GPU spends longer on a
// thousand draws than on what they draw, and gets no triangles that it would throw away. No compute, no indirect draws.
import * as T from "three/webgpu";
import { view, type Plan, type SurfaceRecord } from "./file.ts";
import { decide, GROUP, linksOf, NONE, RUN } from "./runs.ts";

export { film, StillLight, StillMaterial, type Moment, type Surroundings } from "./still-light.ts";
export { StillSun, type SunOptions } from "./still-sun.ts";

/** How far the camera can move (metres), turn (radians) or zoom (a share) until a choice does not hold any more: it is made for all places
 *  in between. After so much of that the next one begins, a few surfaces in each picture. */
const STEP = 0.5, TURN = 0.09, ZOOM = 0.06, SOON = 0.65, PICTURES = 4;
/** A shadow may be this much coarser than the picture. */
const SHADOW = 3;

export type StillOptions = {
  /** What a surface looks like. Undefined: it is not drawn here. */
  material(surface: SurfaceRecord): T.Material | undefined;
  /** The names of the attributes that take the light, four channels each. */
  light?: string;
};
type Item = { mesh: T.Mesh; index: Uint32Array | Uint16Array; runs: Uint32Array; boxes: Float32Array; first: number; base: number; list: T.BufferAttribute; view: [number, number]; sun: [number, number]; spans: number[]; chosen: number };
/** What casts shadows: how far around the camera a map reaches. */
export type Cast = { reach: number };

export class StillScene {
  readonly group = new T.Group();
  readonly geometries: T.BufferGeometry[] = [];
  /** Triangles that were chosen last, for the camera and for the shadows. */
  readonly chosen = { view: 0, sun: 0, runs: 0 };
  private readonly items: Item[] = [];
  private readonly codes: Uint8Array;
  private readonly table: Uint32Array;
  private readonly plan: Plan;
  private readonly views: Uint8Array;
  private readonly shades: Uint8Array;
  private readonly rows: Float64Array;
  /** All groups of all surfaces, what stands on what, and which of them are good enough for the picture and for shadows. */
  private readonly groups: Float32Array;
  private readonly links: Uint32Array;
  private readonly coarse: Uint8Array;
  private readonly rough: Uint8Array;
  /** The runs of the squares around, by surface. */
  private near: Uint32Array[] = [];
  private square = "";
  private readonly last = { eye: new T.Vector3(1e9), way: new T.Vector3(), radians: 0, reach: 0, focal: 0 };
  /** What the choice that is being made goes by, and how many surfaces have it already. */
  private readonly now = { x: 0, y: 0, z: 0, planes: new Float64Array(24), sees: 0, throws: 0, far: 0, done: 0, share: 0 };
  private readonly frustum = new T.Frustum();
  private readonly wide = new T.PerspectiveCamera();
  private readonly matrix = new T.Matrix4();

  constructor(plan: Plan, data: ArrayBufferLike, { material, light = "light" }: StillOptions) {
    this.plan = plan;
    this.group.name = "Still";
    this.group.matrixAutoUpdate = false;
    this.codes = view<Uint8Array>(data, plan.sight.codes);
    this.table = view<Uint32Array>(data, plan.sight.table);
    this.views = new Uint8Array(plan.runs);
    this.shades = new Uint8Array(plan.runs);
    this.rows = new Float64Array(plan.runs);
    const channels = plan.channels.length;
    let base = 0;
    this.groups = new Float32Array(plan.surfaces.reduce((n, s) => n + s.groups.count, 0));
    const links: Uint32Array[] = [];
    for (const s of plan.surfaces) {
      const look = material(s);
      if (!look) continue;
      const g = new T.BufferGeometry();
      g.setAttribute("position", new T.BufferAttribute(view<Float32Array>(data, s.position), 3));
      g.setAttribute("normal", new T.BufferAttribute(plain(view<Int16Array>(data, s.normal)), 4, true));
      g.setAttribute("color", new T.BufferAttribute(view<Uint16Array>(data, s.color), 4, true));
      if (s.textured) g.setAttribute("uv", new T.BufferAttribute(view<Float32Array>(data, s.uv), 2));
      const block = new T.InterleavedBuffer(view<Uint8Array>(data, s.light), channels);
      for (let i = 0; i + 4 <= channels; i += 4) g.setAttribute(light + i / 4, new T.InterleavedBufferAttribute(block, 4, i, true));
      const index = view<Uint32Array | Uint16Array>(data, s.index).slice(), list = this.room(index, 4096);
      g.setIndex(list);
      g.boundingSphere = new T.Sphere(new T.Vector3(), Infinity);
      const mesh = new T.Mesh(g, look);
      mesh.name = s.key;
      mesh.frustumCulled = false;
      mesh.matrixAutoUpdate = false;
      const item: Item = { mesh, index, runs: view<Uint32Array>(data, s.runs).slice(), boxes: view<Float32Array>(data, s.boxes).slice(), first: s.first, base, list, view: [0, 0], sun: [0, 0], spans: [], chosen: 0 };
      mesh.onBeforeRender = (_, __, camera) => { const [start, count] = camera instanceof T.OrthographicCamera ? item.sun : item.view; g.setDrawRange(start, count); };
      mesh.raycast = () => {};
      this.items.push(item);
      this.geometries.push(g);
      this.group.add(mesh);
      this.groups.set(view<Float32Array>(data, s.groups), GROUP * base);
      links.push(linksOf(item.runs, s.groups.count / GROUP, base));
      base += s.groups.count / GROUP;
    }
    this.groups = this.groups.slice(0, GROUP * base);
    this.links = Uint32Array.from(links.flatMap((l) => Array.from(l)));
    this.coarse = new Uint8Array(base);
    this.rough = new Uint8Array(base);
    // The table stays; the block goes back to the system once its vertices are on the GPU.
    this.codes = this.codes.slice();
    this.table = this.table.slice();
  }

  private room(index: Uint32Array | Uint16Array, count: number) {
    // Not marked as dynamic: three.js sends such an attribute anew for every picture, and this one changes a few times a second.
    return new T.BufferAttribute(new (index.constructor as Uint32ArrayConstructor)(count), 1);
  }

  /** Makes `mesh` be of the scene's own: it is drawn with another object's looks and flags. */
  mesh(key: string) { return this.items.find(({ mesh }) => mesh.name === key)?.mesh; }

  /** The runs that somebody near a place in the world can see, or whose shadow falls on those. Undefined where no camera was
   *  expected: then all of them. */
  private around(x: number, z: number) {
    const { square, from: [x0, z0], size: [wide, deep] } = this.plan.sight, u = (x - x0) / square - 0.5, v = (z - z0) / square - 0.5, i = Math.floor(u), j = Math.floor(v);
    if (this.square === (this.square = `${i},${j}`)) return false;
    const { views, shades, table, codes, plan } = this, total = plan.runs;
    views.fill(0);
    shades.fill(0);
    let any = false;
    // The square the camera is in and the nearest three, so that what comes into sight is there before.
    for (const [a, b] of [[i, j], [i + 1, j], [i, j + 1], [i + 1, j + 1]]) {
      const row = a >= 0 && b >= 0 && a < wide && b < deep ? table[a + b * wide] : 0;
      if (!row && a === Math.round(u) && b === Math.round(v)) { any = false; break; }
      if (!row) continue;
      any = true;
      for (let k = 0, at = (row - 1) * total; k < total; k++) {
        const code = codes[at + k];
        if (!code) continue;
        if ((code & 15) > views[k]) views[k] = code & 15;
        if (code >> 4 > shades[k]) shades[k] = code >> 4;
      }
    }
    if (!any) { views.fill(15); shades.fill(15); }
    this.near = this.items.map(({ first, runs }) => {
      const list: number[] = [];
      for (let r = 0; r < runs.length / RUN; r++) if (views[first + r] || shades[first + r]) list.push(r);
      return Uint32Array.from(list);
    });
    return true;
  }

  /** Chooses for a camera whose picture is so many lines high. An error may show as `pixels` of them. */
  choose(camera: T.PerspectiveCamera, height: number, pixels: number, cast?: Cast) {
    const { last, plan, items, now } = this, focal = height / (2 * Math.tan((camera.fov * Math.PI) / 360));
    camera.updateMatrixWorld();
    // It does not move by itself, but may have been put into another group.
    this.group.matrixWorldNeedsUpdate = true;
    this.group.updateWorldMatrix(true, false);
    const world = eye.setFromMatrixPosition(camera.matrixWorld), way = forward.set(0, 0, -1).transformDirection(camera.matrixWorld), radians = pixels / focal;
    const beyond = (share: number) => last.eye.distanceTo(world) > STEP * share || last.way.dot(way) < Math.cos(TURN * share) || differs(last.radians, radians) > ZOOM * share || differs(last.focal, focal) > ZOOM * share || differs(last.reach, cast?.reach ?? 0) > ZOOM * share;
    const late = beyond(1);
    if (!late && now.done >= items.length && !beyond(SOON)) return;
    if (late || now.done >= items.length) {
      this.around(world.x, world.z);
      last.eye.copy(world); last.way.copy(way); last.radians = radians; last.focal = focal; last.reach = cast?.reach ?? 0;
      // As wide as the camera sees until the choice is made again.
      const { wide, matrix, frustum } = this;
      wide.copy(camera, false);
      const half = (camera.fov * Math.PI) / 360, across = Math.atan(Math.tan(half) * camera.aspect);
      wide.fov = (Math.min(1.5, half * (1 + ZOOM) + TURN) * 360) / Math.PI;
      wide.aspect = Math.tan(Math.min(1.5, across * (1 + ZOOM) + TURN)) / Math.tan(Math.min(1.5, half * (1 + ZOOM) + TURN));
      wide.updateProjectionMatrix();
      inverse.copy(this.group.matrixWorld).invert();
      frustum.setFromProjectionMatrix(matrix.multiplyMatrices(wide.projectionMatrix, camera.matrixWorldInverse).multiply(this.group.matrixWorld), camera.coordinateSystem, camera.reversedDepth);
      const { x, y, z } = local.copy(world).applyMatrix4(inverse), least = Math.max(1, 1 + 2 * Math.log2(Math.min(pixels, 4) / focal / plan.sight.smallest));
      frustum.planes.forEach(({ normal: n, constant }, i) => now.planes.set([n.x, n.y, n.z, constant + STEP], 4 * i));
      Object.assign(now, { x, y, z, sees: least + 1, throws: cast ? least + 2 : 99, far: cast ? 2 * cast.reach + STEP : 0, done: 0, share: this.near.reduce((n, l) => n + l.length, 0) / PICTURES });
      decide(this.groups, this.links, x, y, z, radians, STEP, this.coarse);
      if (cast) decide(this.groups, this.links, x, y, z, radians * SHADOW, 0, this.rough);
    }
    for (let work = 0; now.done < items.length && (late || work < now.share); now.done++) {
      work += this.near[now.done].length + 1;
      this.fill(items[now.done], this.near[now.done]);
    }
    if (now.done < items.length) return;
    const { chosen } = this;
    chosen.view = chosen.sun = chosen.runs = 0;
    for (const { view, sun, chosen: runs } of items) { chosen.view += view[1] / 3; chosen.sun += sun[1] / 3; chosen.runs += runs; }
  }

  /** What is drawn of one surface: for the camera, then for the shadows. */
  private fill(item: Item, near: Uint32Array) {
    const { views, shades, rows, now: { x, y, z, planes, sees, throws, far } } = this, { runs, base, boxes, first, index, mesh } = item, spans: number[] = [];
    let total = 0, some = 0;
    const away = (b: number) => Math.max(boxes[b] - x, x - boxes[b + 3], 0) ** 2 + Math.max(boxes[b + 1] - y, y - boxes[b + 4], 0) ** 2 + Math.max(boxes[b + 2] - z, z - boxes[b + 5], 0) ** 2;
    const drawn = (coarse: Uint8Array, r: number) => { const made = runs[RUN * r + 2], into = runs[RUN * r + 3]; return (made === NONE || coarse[base + made]) && (into === NONE || !coarse[base + into]); };
    const put = () => {
      let end = -1, count = 0;
      rows.subarray(0, some).sort();
      for (let k = 0; k < some; k++) {
        const o = RUN * (rows[k] % 0x4000000), start = runs[o], many = runs[o + 1];
        // What lies side by side goes in one piece.
        if (start === end) spans[spans.length - 1] += many; else spans.push(start, many);
        end = start + many;
        count += many;
      }
      total += count;
      return count;
    };
    each: for (const r of near) {
      if (views[first + r] < sees || !drawn(this.coarse, r)) continue;
      const b = 6 * r;
      for (let p = 0; p < 24; p += 4) {
        const nx = planes[p], ny = planes[p + 1], nz = planes[p + 2];
        if (nx * boxes[nx > 0 ? b + 3 : b] + ny * boxes[ny > 0 ? b + 4 : b + 1] + nz * boxes[nz > 0 ? b + 5 : b + 2] + planes[p + 3] < 0) continue each;
      }
      // The nearest first: what stands behind it is then not shaded.
      rows[some++] = nearness(away(b)) * 0x4000000 + r;
    }
    item.chosen = some;
    item.view = [0, put()];
    some = 0;
    // The map lies around the camera. What stands beyond its edge casts nothing into it, unless it is much higher.
    if (far && mesh.castShadow) for (const r of near) if (shades[first + r] >= throws && drawn(this.rough, r) && away(6 * r) < far * far) rows[some++] = r;
    item.chosen += some;
    item.sun = [item.view[1], put()];
    mesh.visible = total > 0;
    if (!total || (spans.length === item.spans.length && spans.every((v, i) => v === item.spans[i]))) return;
    item.spans = spans;
    // Grows seldom: twice what is asked for, and never more than there is.
    if (total > item.list.count) mesh.geometry.setIndex((item.list = this.room(index, Math.min(2 * total, 2 * index.length))));
    const to = item.list.array as Uint32Array;
    let at = 0;
    for (let k = 0; k < spans.length; k += 2) {
      const start = spans[k], many = spans[k + 1];
      // A call of its own has a price as well.
      if (many > 60) to.set(index.subarray(start, start + many), at); else for (let i = 0; i < many; i++) to[at + i] = index[start + i];
      at += many;
    }
    item.list.clearUpdateRanges();
    item.list.addUpdateRange(0, Math.min(item.list.count, at + (at & 1)));
    item.list.needsUpdate = true;
  }
}
const differs = (a: number, b: number) => Math.abs(a - b) / (Math.max(a, b) || 1);
/** Steps of a distance, by its square: a quarter further each. In a step the runs stay as they lie in memory. */
const nearness = (squared: number) => Math.max(0, Math.ceil(Math.log2(squared + 1e-6) * 1.5));
const eye = new T.Vector3(), forward = new T.Vector3(), local = new T.Vector3(), inverse = new T.Matrix4();

/** Octahedral normals as four bytes that every GPU reads. */
function plain(from: Int16Array) {
  const out = new Int8Array(2 * from.length);
  for (let i = 0; i < from.length; i += 2) {
    let x = from[i] / 32767, y = from[i + 1] / 32767;
    const z = 1 - Math.abs(x) - Math.abs(y);
    if (z < 0) { const t = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1); y = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1); x = t; }
    const l = 127 / (Math.hypot(x, y, z) || 1);
    out[2 * i] = Math.round(x * l); out[2 * i + 1] = Math.round(y * l); out[2 * i + 2] = Math.round(z * l);
  }
  return out;
}
