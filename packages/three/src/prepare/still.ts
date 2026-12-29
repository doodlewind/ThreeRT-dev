// Draws a prepared scene with three.js on any GPU: the processor chooses what of each surface is worth drawing from
// here, puts its indices one after the other, and each material is one ordinary draw. A weak GPU spends longer on a
// thousand draws than on what they draw, and gets no triangles that it would throw away. No compute, no indirect draws.
import * as T from "three/webgpu";
import { view, type Plan, type SurfaceRecord } from "./file.ts";
import { decide, GROUP, linksOf, NONE, RUN } from "./runs.ts";
import { kind, painted, Palette } from "./unite.ts";

/** See hybrid/view/draws/covered.ts. By name only: a device without that renderer loads none of it. */
type Pieces = { array: Uint32Array<ArrayBuffer>; count: number; triangles: number; version: number };
const PIECES = Symbol.for("ThreeRT.pieces"), READ = Symbol.for("ThreeRT.read"), PIECE = 64, LEAST = 4096;

export { film, StillLight, StillMaterial, type Moment, type Surroundings } from "./still-light.ts";
export { StillSun, type SunOptions } from "./still-sun.ts";
export { StillAir, stillLit } from "./still-rays.ts";
export { unite, type Level, type United } from "./unite.ts";

/** The layer of what rays alone meet. A light has a shadow from it if its `shadow.camera.layers` have this one too. */
export const TRACED_LAYER = 31;

/** How far the camera can move (metres), turn (radians) or zoom (a share) until a choice does not hold any more: it is made for all places
 *  in between. After so much of that the next one begins, a few surfaces in each picture. */
const STEP = 0.5, TURN = 0.09, ZOOM = 0.06, SOON = 0.65, PICTURES = 4;
/** So many triangles at most are in one structure for rays. A ray pays for every structure whose box it is in, an Adreno 740 as much as
 *  half of its way, so the fewer the better. But half a kilobyte for each triangle is needed at once to build one there. */
const PLACE = 2_000_000;
/** A shadow may be this much coarser than the picture. */
const SHADOW = 3;

export type StillOptions = {
  /** What a surface looks like. Undefined: it is not drawn here. */
  material(surface: SurfaceRecord): T.Material | undefined;
  /** How its mesh is drawn, where that is not as three.js makes one. */
  mesh?(surface: SurfaceRecord): Flags | undefined;
  /** Surfaces whose materials differ in numbers only become one mesh with one material (unite.ts): every object costs as much as
   *  thousands of its triangles. Their materials are read once then, but for what they shine with, so leave it out where the app
   *  changes those. */
  unite?: boolean;
  /** For ThreeRT's ray traced renderer with `visibleTriangles: "covered"`: the indices of all levels go to the GPU once, and a choice
   *  is a list of pieces of them. It costs a hundredth of the bytes, but nothing else can draw these meshes, and they cast no
   *  shadows into maps. Without it, and for what is transparent, each choice is an index of its own, made here and sent.
   *  `StillScene.pieces` changes it for the next picture. */
  pieces?: boolean;
  /** The names of the attributes that take the light, four channels each. */
  light?: string;
};
type Flags = Partial<Pick<T.Mesh, "castShadow" | "receiveShadow" | "renderOrder">>;
type Item = { mesh: T.Mesh; thin: boolean; index: Uint32Array | Uint16Array; runs: Uint32Array; boxes: Float32Array; ids: Uint32Array; base: number; list: T.BufferAttribute; view: [number, number]; sun: [number, number]; spans: number[]; chosen: number; pieces?: Pieces; whole?: { list: T.BufferAttribute; pieces: Pieces; sent?: T.BufferAttribute } };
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
  /** The materials of several surfaces that shine. */
  private readonly glowing: Palette[] = [];
  private readonly frustum = new T.Frustum();
  private readonly wide = new T.PerspectiveCamera();
  private readonly matrix = new T.Matrix4();

  constructor(plan: Plan, data: ArrayBufferLike, { material, mesh: drawn, unite, pieces: whole = false, light = "light" }: StillOptions) {
    this.plan = plan;
    this.group.name = "Still";
    this.group.matrixAutoUpdate = false;
    this.codes = view<Uint8Array>(data, plan.sight.codes);
    this.table = view<Uint32Array>(data, plan.sight.table);
    this.views = new Uint8Array(plan.runs);
    this.shades = new Uint8Array(plan.runs);
    this.rows = new Float64Array(plan.runs);
    const channels = plan.channels.length, links: Uint32Array[] = [], sets = new Map<string, Surface[]>();
    let base = 0;
    this.groups = new Float32Array(plan.surfaces.reduce((n, s) => n + s.groups.count, 0));
    const fronts = new Map<T.Material, T.Material>();
    for (const s of plan.surfaces) {
      const given = material(s);
      if (!given) continue;
      const look = s.sheets ? fronts.get(given) ?? front(given) : given;
      if (s.sheets) fronts.set(given, look);
      const flags = drawn?.(s) ?? {}, alike = unite ? kind(look, true) : undefined, key = alike ? JSON.stringify([alike, flags]) : nameOf(s);
      sets.set(key, [...(sets.get(key) ?? []), { s, look, flags }]);
    }
    for (const set of sets.values()) {
      const { arrays, index, runs, boxes, groups, ids, look, glows } = set.length > 1 ? together(data, set, channels) : alone(data, set[0]), g = new T.BufferGeometry(), count = groups.length / GROUP;
      // What one can see through is not in the G-buffer, so nobody asks its triangles. For a small one that costs more than to send it.
      const own = whole && !look.transparent && index.length >= 3 * LEAST;
      // A renderer can leave out triangles by itself before it draws ("covered" in ThreeRT's ray traced one).
      g.setAttribute("position", Object.assign(new T.BufferAttribute(arrays.position, 3), { [READ]: true }));
      g.setAttribute("normal", new T.BufferAttribute(arrays.normal, 4, true));
      g.setAttribute("color", new T.BufferAttribute(arrays.color, 4, true));
      if (arrays.uv) g.setAttribute("uv", new T.BufferAttribute(arrays.uv, 2));
      const block = new T.InterleavedBuffer(arrays.light, channels);
      for (let i = 0; i + 4 <= channels; i += 4) g.setAttribute(light + i / 4, new T.InterleavedBufferAttribute(block, 4, i, true));
      const list = own ? Object.assign(new T.BufferAttribute(index instanceof Uint32Array ? index : Uint32Array.from(index), 1), { [READ]: true }) : this.room(4096);
      g.setIndex(list);
      const pieces = own ? { array: new Uint32Array(1024), count: 0, triangles: 0, version: 0 } : undefined;
      // The range stays: whoever keeps something about a mesh can go on with it. It has to be one that is drawn.
      if (pieces) { Object.assign(g, { [PIECES]: pieces }); g.setDrawRange(0, Math.min(list.count, 3 * PIECE)); }
      g.boundingSphere = new T.Sphere(new T.Vector3(), Infinity);
      const mesh = Object.assign(new T.Mesh(g, look), set[0].flags);
      mesh.name = set.map(({ s }) => nameOf(s)).join(" + ");
      mesh.frustumCulled = false;
      mesh.matrixAutoUpdate = false;
      const item: Item = { mesh, thin: set.some(({ s }) => s.thin), index, runs, boxes, ids, base, list, view: [0, 0], sun: [0, 0], spans: [], chosen: 0, pieces, whole: pieces && { list, pieces } };
      if (!own) mesh.onBeforeRender = (_, __, camera) => { const [start, count] = camera instanceof T.OrthographicCamera ? item.sun : item.view; g.setDrawRange(start, count); };
      mesh.raycast = () => {};
      if (glows) this.glowing.push(glows);
      this.items.push(item);
      this.geometries.push(g);
      this.group.add(mesh);
      this.groups.set(groups, GROUP * base);
      links.push(linksOf(runs, count, base));
      base += count;
    }
    this.groups = this.groups.slice(0, GROUP * base);
    this.links = Uint32Array.from(links.flatMap((l) => Array.from(l)));
    this.coarse = new Uint8Array(base);
    this.rough = new Uint8Array(base);
    // The table stays; the block goes back to the system once its vertices are on the GPU.
    this.codes = this.codes.slice();
    this.table = this.table.slice();
  }

  private room(count: number) {
    // Not marked as dynamic: three.js sends such an attribute anew for every picture, and this one changes a few times a second.
    // Of 32 bits for every surface, so that a compute pass can read it.
    return Object.assign(new T.BufferAttribute(new Uint32Array(count), 1), { [READ]: true });
  }

  /** With the option `pieces`: whether the next picture is drawn by the renderer that knows them. Set it before `choose`. While it
   *  is false, as when the player switches rays off, each choice is an index of its own and any renderer draws it. */
  get pieces() { return this.items.some(({ pieces }) => pieces); }
  set pieces(on: boolean) {
    let changed = false;
    for (const item of this.items) {
      const { whole, mesh: { geometry } } = item;
      if (!whole || on === !!item.pieces) continue;
      changed = true;
      if (on) {
        whole.sent = item.list;
        item.list = whole.list;
        Object.assign(geometry, { [PIECES]: (item.pieces = whole.pieces) });
        geometry.setDrawRange(0, Math.min(item.list.count, 3 * PIECE));
      } else {
        item.list = whole.sent ?? this.room(4096);
        item.pieces = undefined;
        delete (geometry as { [PIECES]?: Pieces })[PIECES];
      }
      geometry.setIndex(item.list);
    }
    // All of them are chosen again.
    if (changed) this.last.eye.setScalar(1e9);
  }

  /** Makes `mesh` be of the scene's own: it is drawn with another object's looks and flags. */
  mesh(key: string) { return this.items.find(({ mesh }) => mesh.name === key)?.mesh; }

  /** The same scene for rays, which find what the camera does not see: one cut of it that is off by so many metres at most and
   *  stays, so that its acceleration structure is built once. What is drawn is left out of the rays' scene then. Its error
   *  belongs into `hybrid.proxyTolerance`. Call it once the meshes have the materials they keep. `error` can depend on the
   *  surface: what is off by 8 cm on the ground has a shadow four times as long while the sun is low. */
  traced(error: number | ((name: string) => number)) {
    const cut = new T.Group(), layer = new T.Layers();
    cut.name = "Still for rays";
    cut.matrixAutoUpdate = false;
    // Of no camera: rays alone meet it.
    layer.set(TRACED_LAYER);
    const alike = new Map<string, Part[]>();
    for (const { mesh, thin, index, runs, base } of this.items) {
      const most = typeof error === "number" ? error : error(mesh.name), good = (g: number) => this.groups[GROUP * (base + g) + 6] <= most, corners: number[] = [];
      for (let o = 0; o < runs.length; o += RUN) {
        if ((runs[o + 2] !== NONE && !good(runs[o + 2])) || (runs[o + 3] !== NONE && good(runs[o + 3]))) continue;
        for (let i = runs[o]; i < runs[o] + runs[o + 1]; i++) corners.push(index[i]);
      }
      mesh.userData.threeRTTraced = false;
      // Without maps of the sun there is one range to draw. A mesh with a callback of its own could change anything in it:
      // the renderer would trace every lamp at its pixels.
      delete (mesh as Partial<T.Mesh>).onBeforeRender;
      if (!corners.length) continue;
      const { castShadow, receiveShadow, userData } = mesh, m = mesh.material as T.MeshStandardMaterial;
      // Light that is seen through, and what shines, are found by the mesh. What rays pass through or meet from behind asks more of them.
      const apart = m.transparent || m.alphaTest || m.alphaHash || m.emissive?.getHex() || m.emissiveMap;
      const key = apart ? mesh.name : JSON.stringify([castShadow, receiveShadow, thin || m.side, m.shadowSide, userData]);
      alike.set(key, [...(alike.get(key) ?? []), { mesh, thin, corners }]);
    }
    // Each triangle of the file has its front where it is seen from. So a ray that starts inside of the cut may pass the back it leaves by
    // (`hybrid.closedProxies`), whatever the material says.
    const fronts = new Map<T.Material, T.Material>(), faced = ({ mesh, thin }: Part) => {
      const from = mesh.material as T.Material;
      if (from.side !== T.DoubleSide || from.transparent || thin) return from;
      return fronts.get(from) ?? fronts.set(from, front(from)).get(from)!;
    };
    for (const parts of alike.values()) for (const near of places(parts)) {
      const { mesh } = near[0], own = near.length > 1 ? new T.Mesh(joined(near), near.map(faced)) : new T.Mesh(compact(mesh.geometry, near[0].corners), faced(near[0]));
      own.name = near.length > 1 ? `${near.length} surfaces` : mesh.name;
      own.layers.mask = layer.mask;
      own.castShadow = mesh.castShadow;
      own.receiveShadow = mesh.receiveShadow;
      own.matrixAutoUpdate = false;
      own.userData = { ...mesh.userData, threeRTTraced: "only" };
      cut.add(own);
    }
    this.group.add(cut);
    return cut;
  }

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
    this.near = this.items.map(({ ids }) => {
      const list: number[] = [];
      for (let r = 0; r < ids.length; r++) if (views[ids[r]] || shades[ids[r]]) list.push(r);
      return Uint32Array.from(list);
    });
    return true;
  }

  /** Chooses for a camera whose picture is so many lines high. An error may show as `pixels` of them. */
  choose(camera: T.PerspectiveCamera, height: number, pixels: number, cast?: Cast) {
    for (const palette of this.glowing) palette.update();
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
    const { views, shades, rows, now: { x, y, z, planes, sees, throws, far } } = this, { runs, base, boxes, ids, index, mesh } = item, spans: number[] = [];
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
      if (views[ids[r]] < sees || !drawn(this.coarse, r)) continue;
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
    if (item.pieces) {
      mesh.visible = total > 0;
      if (total) cut(item.pieces, spans);
      return;
    }
    mesh.geometry.setDrawRange(0, item.view[1]);
    some = 0;
    // The map lies around the camera. What stands beyond its edge casts nothing into it, unless it is much higher.
    if (far && mesh.castShadow) for (const r of near) if (shades[ids[r]] >= throws && drawn(this.rough, r) && away(6 * r) < far * far) rows[some++] = r;
    item.chosen += some;
    item.sun = [item.view[1], put()];
    mesh.visible = total > 0;
    if (!total || (spans.length === item.spans.length && spans.every((v, i) => v === item.spans[i]))) return;
    item.spans = spans;
    // Grows seldom: twice what is asked for, and never more than there is.
    if (total > item.list.count) mesh.geometry.setIndex((item.list = this.room(Math.min(2 * total, 2 * index.length))));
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
/** Writes what is drawn as pieces of so many triangles, if it is not what it was. */
function cut(pieces: Pieces, spans: number[]) {
  let { array } = pieces, count = 0, triangles = 0, changed = false;
  for (let k = 0; k < spans.length; k += 2) for (let start = spans[k], left = spans[k + 1] / 3; left > 0; start += 3 * PIECE, left -= PIECE) {
    if (2 * count === array.length) { const more = new Uint32Array(2 * array.length); more.set(array); pieces.array = array = more; }
    const many = Math.min(left, PIECE);
    if (array[2 * count] !== start || array[2 * count + 1] !== many) { array[2 * count] = start; array[2 * count + 1] = many; changed = true; }
    triangles += many;
    count++;
  }
  if (!changed && count === pieces.count) return;
  pieces.count = count;
  pieces.triangles = triangles;
  pieces.version++;
}
type Surface = { s: SurfaceRecord; look: T.Material; flags: Flags };
/** What is in the file for one surface. Only what the processor chooses from is a copy. */
function alone(data: ArrayBufferLike, { s, look }: Surface) {
  return {
    look, glows: undefined as Palette | undefined, index: view<Uint32Array | Uint16Array>(data, s.index).slice(), runs: view<Uint32Array>(data, s.runs).slice(), boxes: view<Float32Array>(data, s.boxes).slice(), groups: view<Float32Array>(data, s.groups),
    ids: Uint32Array.from({ length: s.runs.count / RUN }, (_, r) => s.first + r),
    arrays: { position: view<Float32Array>(data, s.position), normal: plain(view<Int16Array>(data, s.normal)), color: view<Uint16Array>(data, s.color), uv: s.textured ? view<Float32Array>(data, s.uv) : undefined, light: view<Uint8Array>(data, s.light) },
  };
}
/** Several surfaces one after the other, as if the file had them as one. */
function together(data: ArrayBufferLike, set: Surface[], channels: number): ReturnType<typeof alone> {
  const sum = (of: (s: SurfaceRecord) => number) => set.reduce((n, { s }) => n + of(s), 0), vertices = sum((s) => s.position.count / 3), palette = new Palette(set[0].look as T.MeshStandardMaterial);
  const index = new Uint32Array(sum((s) => s.index.count)), runs = new Uint32Array(sum((s) => s.runs.count)), boxes = new Float32Array(sum((s) => s.boxes.count)), groups = new Float32Array(sum((s) => s.groups.count)), ids = new Uint32Array(runs.length / RUN);
  const arrays = { position: new Float32Array(3 * vertices), normal: new Int8Array(4 * vertices), color: new Uint16Array(4 * vertices), uv: new Float32Array(2 * vertices), light: new Uint8Array(channels * vertices) };
  let v = 0, i = 0, r = 0, g = 0;
  for (const one of set) {
    const part = alone(data, one), count = part.arrays.position.length / 3, look = one.look as T.MeshStandardMaterial, cell = palette.place(look);
    if (!cell) throw new Error("More kinds of materials than a palette holds");
    arrays.position.set(part.arrays.position, 3 * v);
    arrays.normal.set(part.arrays.normal, 4 * v);
    arrays.light.set(part.arrays.light, channels * v);
    painted(arrays.color, v, count, look, new T.BufferAttribute(part.arrays.color, 4, true));
    for (let k = v; k < v + count; k++) arrays.uv.set(cell, 2 * k);
    for (let k = 0; k < part.index.length; k++) index[i + k] = part.index[k] + v;
    boxes.set(part.boxes, 6 * r);
    groups.set(part.groups, GROUP * g);
    ids.set(part.ids, r);
    runs.set(part.runs, RUN * r);
    for (let o = RUN * r; o < RUN * (r + part.ids.length); o += RUN) {
      runs[o] += i;
      for (const k of [2, 3]) if (runs[o + k] !== NONE) runs[o + k] += g;
    }
    v += count; i += part.index.length; r += part.ids.length; g += part.groups.length / GROUP;
  }
  return { look: palette.material, glows: palette.material.emissiveMap ? palette : undefined, index, runs, boxes, groups, ids, arrays };
}
const nameOf = ({ key, sheets }: SurfaceRecord) => (sheets ? key + " (sheets)" : key);
/** A material that stays what another one is, but draws no backs. */
function front(from: T.Material) {
  const to = from.clone();
  to.userData = from.userData;
  for (const [name, value] of Object.entries(from)) {
    if (["uuid", "side", "version", "userData"].includes(name) || name.startsWith("_")) continue;
    if (typeof value !== "object" || value === null) Object.defineProperty(to, name, { get: () => (from as unknown as Record<string, unknown>)[name], set() {}, enumerable: true, configurable: true });
    else (to as unknown as Record<string, unknown>)[name] = value;
  }
  to.side = T.FrontSide;
  return to;
}
/** Some triangles of a surface. */
type Part = { mesh: T.Mesh; thin: boolean; corners: number[] };
/** Rays enter every structure whose box they cross. Each surface is spread over the whole scene, so there all boxes lie on top of each
 *  other; cut by place, with all surfaces of a place in one structure, few do. */
function places(parts: Part[]): Part[][] {
  const total = parts.reduce((n, { corners }) => n + corners.length / 3, 0);
  if (total <= PLACE) return [parts];
  const owner = new Uint16Array(total), from = new Uint32Array(total), middle = [0, 1, 2].map(() => new Float32Array(total));
  let t = 0;
  parts.forEach(({ mesh, corners }, k) => {
    const { array } = mesh.geometry.getAttribute("position");
    for (let i = 0; i < corners.length; i += 3, t++) {
      owner[t] = k; from[t] = i;
      for (let a = 0; a < 3; a++) middle[a][t] = array[3 * corners[i] + a] + array[3 * corners[i + 1] + a] + array[3 * corners[i + 2] + a];
    }
  });
  const done: Part[][] = [], open = [Uint32Array.from(owner, (_, i) => i)];
  for (let list = open.pop(); list; list = open.pop()) {
    if (list.length <= PLACE) {
      const here = new Map<number, number[]>();
      for (const i of list) {
        const { corners } = parts[owner[i]], to = here.get(owner[i]) ?? here.set(owner[i], []).get(owner[i])!;
        to.push(corners[from[i]], corners[from[i] + 1], corners[from[i] + 2]);
      }
      done.push([...here].map(([k, corners]) => ({ ...parts[k], corners })));
      continue;
    }
    const wide = middle.map((m) => { let low = Infinity, high = -Infinity; for (const i of list) { low = Math.min(low, m[i]); high = Math.max(high, m[i]); } return high - low; });
    const along = middle[wide.indexOf(Math.max(...wide))];
    list.sort((a, b) => along[a] - along[b]);
    open.push(list.subarray(0, list.length >> 1), list.subarray(list.length >> 1));
  }
  return done;
}
/** Parts of several surfaces as one geometry, a group for each. */
function joined(parts: Part[]) {
  const all = parts.map(({ mesh, corners }) => compact(mesh.geometry, corners)), g = new T.BufferGeometry(), count = all.reduce((n, { attributes }) => n + attributes.position.count, 0);
  const names = new Set(all.flatMap(({ attributes }) => Object.keys(attributes))), blocks = new Map<string, T.InterleavedBuffer>();
  for (const name of names) {
    const like = all.find(({ attributes }) => attributes[name])!.attributes[name], split = like instanceof T.InterleavedBufferAttribute, wide = split ? like.data.stride : like.itemSize;
    // The attributes of one block are next to each other in all of them.
    const block = split ? `${wide}` : name;
    let to = blocks.get(block);
    if (!to) {
      const array = new (like.array.constructor as new (count: number) => T.TypedArray)(wide * count);
      let at = 0;
      for (const { attributes } of all) {
        const own = attributes[name] as T.BufferAttribute | T.InterleavedBufferAttribute | undefined;
        if (own) array.set(own instanceof T.InterleavedBufferAttribute ? own.data.array : own.array, at);
        at += wide * attributes.position.count;
      }
      blocks.set(block, (to = new T.InterleavedBuffer(array, wide)));
    }
    g.setAttribute(name, split ? new T.InterleavedBufferAttribute(to, like.itemSize, like.offset, like.normalized) : new T.BufferAttribute(to.array as T.TypedArray, wide, like.normalized));
  }
  const index = new Uint32Array(parts.reduce((n, { corners }) => n + corners.length, 0));
  let at = 0, first = 0;
  all.forEach(({ index: own, attributes }, k) => {
    for (let i = 0; i < own!.count; i++) index[at + i] = own!.array[i] + first;
    g.addGroup(at, own!.count, k);
    at += own!.count; first += attributes.position.count;
  });
  g.setIndex(new T.BufferAttribute(index, 1));
  g.computeBoundingSphere();
  return g;
}
/** A geometry with nothing but the vertices of these corners. */
function compact(from: T.BufferGeometry, corners: number[]) {
  const place = new Map<number, number>(), index = new Uint32Array(corners.length), g = new T.BufferGeometry();
  corners.forEach((v, i) => { let at = place.get(v); if (at === undefined) place.set(v, (at = place.size)); index[i] = at; });
  const vertices = Uint32Array.from(place.keys()), blocks = new Map<T.InterleavedBuffer, T.InterleavedBuffer>();
  const copy = (array: T.TypedArray, stride: number) => {
    const to = new (array.constructor as new (count: number) => T.TypedArray)(stride * vertices.length);
    for (let i = 0, o = 0; i < vertices.length; i++) for (let k = 0, at = stride * vertices[i]; k < stride; k++) to[o++] = array[at + k];
    return to;
  };
  for (const [name, a] of Object.entries(from.attributes)) {
    if (a instanceof T.InterleavedBufferAttribute) {
      let block = blocks.get(a.data);
      if (!block) blocks.set(a.data, (block = new T.InterleavedBuffer(copy(a.data.array, a.data.stride), a.data.stride)));
      g.setAttribute(name, new T.InterleavedBufferAttribute(block, a.itemSize, a.offset, a.normalized));
    } else g.setAttribute(name, new T.BufferAttribute(copy(a.array, a.itemSize), a.itemSize, a.normalized));
  }
  g.setIndex(new T.BufferAttribute(index, 1));
  g.computeBoundingSphere();
  return g;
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
