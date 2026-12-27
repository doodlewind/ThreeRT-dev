// What stands still in a three.js scene, as triangles by surface, and the places where light is worked out for them.
import * as T from "three/webgpu";
import type { Look } from "./file.ts";
import { factsOf, type Facts } from "./facts.ts";
import type { Lamp } from "./light.ts";

/** Numbers of a corner: place, normal, colour, texture coordinates. */
export const CORNER = 11;
export type Surface = {
  key: string;
  /** Three corners for each triangle, in the coordinates of the group that was given. */
  soup: Float32Array;
  /** Of each triangle: how much light it sends back, and what it sends of its own. */
  pale: Float32Array; glow: Float32Array; group: number;
  thin: boolean; importance: number; crowd: boolean; textured: boolean; meshes: string[]; look: Look;
};
export type Scene = {
  surfaces: Surface[]; lamps: Lamp[]; groups: string[];
  sky: Record<string, (d: { x: number; y: number; z: number }) => number>;
  suns: { at: number; towards: [number, number, number] }[];
  within: NonNullable<Facts["within"]>;
  /** From the group's coordinates to the world's. */
  world: T.Matrix4;
};

const luminance = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
// The app may have a three.js of its own: its classes are not these.
const is = <O extends T.Object3D>(o: T.Object3D, what: "Mesh" | "InstancedMesh" | "DirectionalLight" | "PointLight"): o is O => (o as unknown as Record<string, unknown>)["is" + what] === true;
const still = (o: T.Object3D | null): boolean => !!o && ((o as unknown as { static?: boolean }).static === true || still(o.parent));

const lookOf = ({ color, emissive, emissiveIntensity = 1, roughness = 1, metalness = 0, opacity = 1, map }: T.MeshStandardMaterial): Look => ({
  color: color ? [color.r, color.g, color.b] : [1, 1, 1], emissive: emissive ? [emissive.r, emissive.g, emissive.b] : [0, 0, 0], intensity: emissiveIntensity,
  roughness, metalness, opacity, ...(map && { map: map.name }),
});

export function collect(root: T.Object3D): Scene {
  root.updateWorldMatrix(true, true);
  const world = root.matrixWorld.clone(), inverse = world.clone().invert(), parts = new Map<string, { meshes: T.Mesh[]; facts: Facts; material: T.MeshStandardMaterial }>();
  const lamps: Lamp[] = [], groups: string[] = [], suns: Scene["suns"] = [];
  let sky: Scene["sky"] = {}, within: Facts["within"];
  const groupOf = (name: string) => { let i = groups.indexOf(name); if (i < 0) i = groups.push(name) - 1; return i; };
  root.traverse((o) => {
    const facts = factsOf(o);
    if (facts.within) within = facts.within;
    if (facts.sky) sky = { ...sky, ...facts.sky };
    if (is<T.DirectionalLight>(o, "DirectionalLight") && facts.moves && facts.moves !== "freely") {
      const { at, towards } = facts.moves;
      for (const t of at) { const { x, y, z } = towards(t), l = Math.hypot(x, y, z); suns.push({ at: t, towards: [x / l, y / l, z / l] }); }
    }
    if (is<T.PointLight>(o, "PointLight") && facts.changes === "power") {
      const { x, y, z } = new T.Vector3().setFromMatrixPosition(o.matrixWorld);
      lamps.push([x, y, z, o.intensity, o.distance, groupOf(facts.group ?? (o.name || o.uuid))]);
    }
    if (!is<T.Mesh>(o, "Mesh") || !still(o)) return;
    const material = o.material as T.MeshStandardMaterial, key = facts.surface ?? (material.name || material.uuid);
    const part = parts.get(key);
    if (part) part.meshes.push(o); else parts.set(key, { meshes: [o], facts, material });
  });
  if (!within) throw new Error("prepare: nothing says where a camera can be. describe(camera, { within })");
  const surfaces = [...parts].map(([key, { meshes, facts, material }]): Surface => {
    const copies = (m: T.Mesh) => (is<T.InstancedMesh>(m, "InstancedMesh") ? m.count : 1);
    const count = meshes.reduce((s, m) => s + copies(m) * (m.geometry.index?.count ?? m.geometry.getAttribute("position").count), 0), soup = new Float32Array(CORNER * count);
    const local = new T.Matrix4(), own = new T.Matrix4(), turn = new T.Matrix3(), v = new T.Vector3(), tint = new T.Color();
    let to = 0, textured = false;
    for (const mesh of meshes) {
      const g = mesh.geometry as T.BufferGeometry, [p, n, c, u] = ["position", "normal", "color", "uv"].map((k) => g.getAttribute(k) as T.BufferAttribute | undefined);
      textured ||= !!u;
      // Each of many that share a geometry stands for itself: another light falls on it, and others see it.
      for (let copy = 0; copy < copies(mesh); copy++) {
        local.multiplyMatrices(inverse, mesh.matrixWorld);
        tint.setRGB(1, 1, 1);
        if (is<T.InstancedMesh>(mesh, "InstancedMesh")) {
          mesh.getMatrixAt(copy, own);
          local.multiply(own);
          if (mesh.instanceColor) mesh.getColorAt(copy, tint);
        }
        turn.getNormalMatrix(local);
        const same = local.elements.every((x, i) => Math.abs(x - (i % 5 ? 0 : 1)) < 1e-9), end = g.index?.count ?? p!.count, mirrored = local.determinant() < 0;
        for (let i = 0; i < end; i++, to += CORNER) {
          // A mirrored one is seen from the other side: its corners go the other way round.
          const j = mirrored && i % 3 ? (i % 3 === 1 ? i + 1 : i - 1) : i, at = g.index ? g.index.getX(j) : j;
          v.fromBufferAttribute(p!, at);
          if (!same) v.applyMatrix4(local);
          // On a grid of half a millimetre: corners at the very same place count as joined.
          soup[to] = Math.round(v.x * 2000) / 2000; soup[to + 1] = Math.round(v.y * 2000) / 2000; soup[to + 2] = Math.round(v.z * 2000) / 2000;
          if (n) { v.fromBufferAttribute(n, at); if (!same) v.applyMatrix3(turn); v.normalize(); soup[to + 3] = v.x; soup[to + 4] = v.y; soup[to + 5] = v.z; }
          soup[to + 6] = tint.r * (c ? c.getX(at) : 1); soup[to + 7] = tint.g * (c ? c.getY(at) : 1); soup[to + 8] = tint.b * (c ? c.getZ(at) : 1);
          if (u) { soup[to + 9] = u.getX(at); soup[to + 10] = u.getY(at); }
        }
      }
    }
    return { key, soup, pale: new Float32Array(), glow: new Float32Array(), group: facts.glow ? groupOf(facts.group ?? "lamps") : 0, thin: facts.thin ?? material.transparent === true, importance: facts.importance ?? 1, crowd: !!facts.crowd, textured, meshes: meshes.map((m) => m.name), look: lookOf(material) };
  });
  const scene: Scene = { surfaces, lamps, groups, sky, suns, within, world };
  // Walls get places to keep their light at, and only then each triangle its own brightness.
  for (const [i, { facts, material }] of [...parts.values()].entries()) {
    const s = surfaces[i], tint = material.color ?? new T.Color(1, 1, 1);
    s.soup = evenly(s.soup, outside(scene));
    const triangles = s.soup.length / CORNER / 3;
    s.pale = new Float32Array(triangles);
    s.glow = new Float32Array(triangles);
    for (let t = 0; t < triangles; t++) {
      let bright = 0, u = 0, v = 0;
      for (let k = 0, o = t * 3 * CORNER; k < 3; k++, o += CORNER) {
        bright += luminance(s.soup[o + 6] * tint.r, s.soup[o + 7] * tint.g, s.soup[o + 8] * tint.b) / 3;
        u += s.soup[o + 9] / 3;
        v += s.soup[o + 10] / 3;
      }
      s.pale[t] = T.MathUtils.clamp(bright, 0.02, 0.6);
      if (facts.glow) s.glow[t] = typeof facts.glow === "number" ? facts.glow : facts.glow(u, v);
    }
  }
  return scene;
}

/** How far a place is from where a camera can be, in metres over the ground. */
export function outside({ within: { area: [x0, z0, x1, z1] }, world }: Pick<Scene, "within" | "world">) {
  const e = world.elements;
  return (x: number, y: number, z: number) => {
    const u = e[0] * x + e[4] * y + e[8] * z + e[12], w = e[2] * x + e[6] * y + e[10] * z + e[14];
    return Math.max(0, x0 - u, u - x1, z0 - w, w - z1);
  };
}

/** Large triangles without sides longer than a few metres, so that a wall has places to keep its light at. Sides that two
 *  of them share are halved in both. Slender ones stay: a cornice has corners enough. */
function evenly(soup: Float32Array, off: ReturnType<typeof outside>) {
  const WIDE = 3 * CORNER, done: number[][] = [], open: number[][] = [];
  // Grows slowly outside: with a jump, a side on one side of it would never be short enough for the other.
  const long = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) > Math.min(9, 1.6 + off((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2) / 3);
  const middle = (a: number[], b: number[]) => a.map((x, i) => (i < 3 ? Math.round((x + b[i]) * 1000) / 2000 : (x + b[i]) / 2));
  let whole = 0;
  for (let t = 0; t < soup.length; t += WIDE) {
    const [a, b, c] = [0, CORNER, 2 * CORNER].map((k) => Array.from(soup.subarray(t + k, t + k + CORNER)));
    const u = [0, 1, 2].map((i) => b[i] - a[i]), v = [0, 1, 2].map((i) => c[i] - a[i]);
    const area = Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
    if (area < 0.8 || (!long(a, b) && !long(b, c) && !long(c, a))) { soup.copyWithin(WIDE * whole++, t, t + WIDE); continue; }
    open.push([...a, ...b, ...c]);
  }
  while (open.length) {
    const t = open.pop()!, corner = [t.slice(0, CORNER), t.slice(CORNER, 2 * CORNER), t.slice(2 * CORNER)];
    const cut = [long(corner[0], corner[1]), long(corner[1], corner[2]), long(corner[2], corner[0])], many = cut.filter(Boolean).length;
    if (!many) { done.push(t); continue; }
    // Turned so that what is cut comes first.
    const turn = many === 1 ? cut.indexOf(true) : many === 2 ? (cut.indexOf(false) + 1) % 3 : 0;
    const [a, b, c] = [0, 1, 2].map((i) => corner[(i + turn) % 3]), ab = middle(a, b);
    if (many === 1) { open.push([...a, ...ab, ...c], [...ab, ...b, ...c]); continue; }
    const bc = middle(b, c);
    if (many === 2) { open.push([...ab, ...b, ...bc], [...a, ...ab, ...bc], [...a, ...bc, ...c]); continue; }
    const ca = middle(c, a);
    open.push([...a, ...ab, ...ca], [...ab, ...b, ...bc], [...ca, ...bc, ...c], [...ab, ...bc, ...ca]);
  }
  const out = new Float32Array(WIDE * (whole + done.length));
  out.set(soup.subarray(0, WIDE * whole));
  done.forEach((t, i) => out.set(t, WIDE * (whole + i)));
  return out;
}

/** One sample of the light for all corners that lie together and face the same way: more of them where a camera gets close. */
export function samples(scene: Scene) {
  const corners = scene.surfaces.reduce((s, { soup }) => s + soup.length / CORNER, 0), away = outside(scene), e = scene.world.elements;
  const ids = new Uint32Array(corners), solid = new Float32Array(3 * corners), pale = new Float32Array(corners / 3), glow = new Float32Array(corners / 3), group = new Uint8Array(corners / 3), thin = new Uint8Array(corners / 3);
  let size = 1 << 22, used = 0;
  while (size < corners) size *= 2;
  const table = new Int32Array(size).fill(-1), keys = new Int32Array(4 * corners), sums = new Float32Array(8 * corners);
  let at = 0;
  for (const { soup, pale: bright, glow: own, group: with_, thin: clear } of scene.surfaces) for (let t = 0; t < soup.length; t += 3 * CORNER) {
    const middle = [0, 1, 2].map((a) => (soup[t + a] + soup[t + CORNER + a] + soup[t + 2 * CORNER + a]) / 3), n0 = t / CORNER / 3;
    for (let k = 0; k < 3; k++, at++) {
      const o = t + CORNER * k, x = soup[o], y = soup[o + 1], z = soup[o + 2], nx = soup[o + 3], ny = soup[o + 4], nz = soup[o + 5];
      for (let a = 0; a < 3; a++) solid[3 * at + a] = e[a] * x + e[4 + a] * y + e[8 + a] * z + e[12 + a];
      const grid = away(x, y, z) < 12 ? 14 : 2;
      const a = Math.round(x * grid), b = Math.round(y * grid), c = Math.round(z * grid), way = (Math.round(nx * 1.4) + 2) * 25 + (Math.round(ny * 1.4) + 2) * 5 + Math.round(nz * 1.4) + 2;
      let slot = (Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(c, 83492791) ^ Math.imul(way, 2654435)) >>> 0;
      for (slot &= size - 1; table[slot] >= 0; slot = (slot + 1) & (size - 1)) {
        const id = 4 * table[slot];
        if (keys[id] === a && keys[id + 1] === b && keys[id + 2] === c && keys[id + 3] === way) break;
      }
      if (table[slot] < 0) { keys.set([a, b, c, way], 4 * used); table[slot] = used++; }
      const id = table[slot], s = 8 * id, long = Math.hypot(middle[0] - x, middle[1] - y, middle[2] - z), step = Math.min(0.12, 0.4 * long) / (long || 1);
      ids[at] = id;
      // A little into the triangle: right in a corner of a street it is dark, and that is not what a wall gets.
      sums[s] += x + (middle[0] - x) * step; sums[s + 1] += y + (middle[1] - y) * step; sums[s + 2] += z + (middle[2] - z) * step;
      sums[s + 3] += nx; sums[s + 4] += ny; sums[s + 5] += nz;
      const out = x * nx + y * ny + z * nz;
      sums[s + 7] = sums[s + 6] ? Math.max(sums[s + 7], out) : out;
      sums[s + 6]++;
    }
    pale[at / 3 - 1] = bright[n0];
    glow[at / 3 - 1] = own[n0];
    group[at / 3 - 1] = with_;
    thin[at / 3 - 1] = Number(clear);
  }
  const places = new Float32Array(6 * used), turn = new T.Matrix3().getNormalMatrix(scene.world).elements;
  for (let i = 0; i < used; i++) {
    const [x, y, z, nx, ny, nz, many, out] = sums.subarray(8 * i, 8 * i + 8), long = Math.hypot(nx, ny, nz) || 1, n = [nx / long, ny / long, nz / long], p = [x / many, y / many, z / many];
    // As far out as the outermost of them: a joint between two stones gets what the stones get.
    const deep = T.MathUtils.clamp(out - (p[0] * n[0] + p[1] * n[1] + p[2] * n[2]), 0, 0.1);
    for (let a = 0; a < 3; a++) p[a] += deep * n[a];
    for (let a = 0; a < 3; a++) {
      places[6 * i + a] = e[a] * p[0] + e[4 + a] * p[1] + e[8 + a] * p[2] + e[12 + a];
      places[6 * i + 3 + a] = turn[a] * n[0] + turn[3 + a] * n[1] + turn[6 + a] * n[2];
    }
  }
  return { ids, solid, pale, glow, group, thin, places };
}

/** Places of a camera: two in each square of three metres that somebody can stand in. */
export function eyes({ within: { area: [x0, z0, x1, z1], floor, eyes: [low, high] } }: Scene, square = 3) {
  const found: number[] = [], middle = low + (high - low) * 0.45;
  let state = 11;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  for (let v = z0; v < z1; v += square) for (let u = x0; u < x1; u += square) for (let n = 0, got = 0; n < 16 && got < 2; n++) {
    const x = u + square * random(), z = v + square * random(), y = floor(x, z);
    if (y === undefined) continue;
    found.push(x, y + (got++ ? middle + (high - middle) * random() : low + (middle - low) * random()), z);
  }
  return new Float32Array(found);
}
