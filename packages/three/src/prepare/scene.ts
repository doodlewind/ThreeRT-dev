// What stands still in a three.js scene, as triangles by surface, and the places where light is worked out for them.
import * as T from "three/webgpu";
import type { BodyRecord, Look } from "./file.ts";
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
  /** How bright its map is. */
  mapped: number;
  thin: boolean; importance: number; crowd: boolean; textured: boolean; meshes: string[]; look: Look;
  /** The group of lamps that what its material sends out goes with. */
  lamps?: string;
};
export type Scene = {
  surfaces: Surface[]; lamps: Lamp[]; groups: string[];
  sky: Record<string, (d: { x: number; y: number; z: number }) => number>;
  suns: { at: number; towards: [number, number, number] }[];
  within: NonNullable<Facts["within"]>;
  /** From the group's coordinates to the world's. */
  world: T.Matrix4;
  bodies: Body[];
};
/** Something that moves as one, in its own coordinates. */
export type Body = {
  name: string; seconds: number;
  /** `soups`: its corners in each pose. They differ in places and normals alone. */
  surfaces: (Pick<Surface, "key" | "thin" | "importance" | "textured" | "look" | "lamps"> & { both: boolean })[]; soups: Float32Array[][];
  clips?: NonNullable<BodyRecord["clips"]>;
  /** Where its joints are, in each pose one after the other. */
  joints?: { names: string[]; places: Float32Array };
};

const luminance = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
// The app may have a three.js of its own: its classes are not these.
const is = <O extends T.Object3D>(o: T.Object3D, what: "Mesh" | "InstancedMesh" | "SkinnedMesh" | "DirectionalLight" | "PointLight"): o is O => (o as unknown as Record<string, unknown>)["is" + what] === true;
/** The body that something is a part of. */
const bodyOf = (o: T.Object3D | null): T.Object3D | undefined => (!o ? undefined : factsOf(o).body !== undefined ? o : bodyOf(o.parent));
const still = (o: T.Object3D | null): boolean => !!o && factsOf(o).body === undefined && ((o as unknown as { static?: boolean }).static === true || still(o.parent));

const lookOf = ({ color, emissive, emissiveIntensity = 1, roughness = 1, metalness = 0, opacity = 1, transparent, map, metalnessMap, emissiveMap, picture = map ?? emissiveMap }: T.MeshStandardMaterial & { picture?: T.Texture | null }): Look => ({
  color: color ? [color.r, color.g, color.b] : [1, 1, 1], emissive: emissive ? [emissive.r, emissive.g, emissive.b] : [0, 0, 0], intensity: emissiveIntensity,
  // Where a map says which part of it is metal, most of it is not.
  roughness, metalness: metalnessMap ? 0 : metalness, opacity: transparent ? opacity : 1, ...(picture && { map: picture.name, ...(!picture.flipY && { flipY: false }), ...(picture === emissiveMap && { sends: map ? "too" : "alone" }) }),
});

const lampsOf = ({ glow, group = glow ? "lamps" : undefined }: Facts) => (group === undefined ? {} : { lamps: group });

const foot = new T.Vector3(), tip = new T.Vector3();
/** A normal, as the bones have it now. */
function turned(mesh: T.SkinnedMesh, at: number, position: T.BufferAttribute, normal: T.Vector3) {
  foot.fromBufferAttribute(position, at);
  tip.copy(foot).addScaledVector(normal, 1e-2);
  mesh.applyBoneTransform(at, foot);
  mesh.applyBoneTransform(at, tip);
  normal.subVectors(tip, foot).normalize();
}
const target = new T.Vector3(), from = new T.Vector3();
/** A corner's place or normal on its way to the shapes that the mesh changes into. */
function shift({ geometry: g, morphTargetInfluences: by = [] }: T.Mesh, name: "position" | "normal", at: number, v: T.Vector3) {
  from.copy(v);
  g.morphAttributes[name]?.forEach((shape, k) => {
    if (!by[k]) return;
    target.fromBufferAttribute(shape as T.BufferAttribute, at);
    v.addScaledVector(g.morphTargetsRelative ? target : target.sub(from), by[k]);
  });
}
/** The corners of all triangles of some meshes, in the coordinates that `inverse` leads to from the world. */
function cornersOf(meshes: readonly T.Mesh[], inverse: T.Matrix4) {
  const copies = (m: T.Mesh) => (is<T.InstancedMesh>(m, "InstancedMesh") ? m.count : 1);
  const count = meshes.reduce((s, m) => s + copies(m) * (m.geometry.index?.count ?? m.geometry.getAttribute("position").count), 0), soup = new Float32Array(CORNER * count);
  const local = new T.Matrix4(), own = new T.Matrix4(), turn = new T.Matrix3(), v = new T.Vector3(), tint = new T.Color();
  let to = 0, textured = false;
  for (const mesh of meshes) {
    const g = mesh.geometry as T.BufferGeometry, bent = is<T.SkinnedMesh>(mesh, "SkinnedMesh") && mesh, [p, n, c, u] = ["position", "normal", "color", "uv"].map((k) => g.getAttribute(k) as T.BufferAttribute | undefined);
    const shifted = !!mesh.morphTargetInfluences?.some(Boolean);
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
        if (shifted) shift(mesh, "position", at, v);
        if (bent) bent.applyBoneTransform(at, v);
        if (!same) v.applyMatrix4(local);
        // On a grid of half a millimetre: corners at the very same place count as joined.
        soup[to] = Math.round(v.x * 2000) / 2000; soup[to + 1] = Math.round(v.y * 2000) / 2000; soup[to + 2] = Math.round(v.z * 2000) / 2000;
        if (n) { v.fromBufferAttribute(n, at); if (shifted) shift(mesh, "normal", at, v); if (bent) turned(bent, at, p!, v); if (!same) v.applyMatrix3(turn); v.normalize(); soup[to + 3] = v.x; soup[to + 4] = v.y; soup[to + 5] = v.z; }
        soup[to + 6] = tint.r * (c ? c.getX(at) : 1); soup[to + 7] = tint.g * (c ? c.getY(at) : 1); soup[to + 8] = tint.b * (c ? c.getZ(at) : 1);
        if (u) { soup[to + 9] = u.getX(at); soup[to + 10] = u.getY(at); }
      }
    }
  }
  return { soup, textured };
}

/** Where everything below it is, and what bends there with it: `updateWorldMatrix` leaves out a skin. */
function placed(o: T.Object3D) { o.updateWorldMatrix(true, false); o.updateMatrixWorld(true); }

export function collect(root: T.Object3D): Scene {
  placed(root);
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
    if (is<T.PointLight>(o, "PointLight") && facts.changes === "power" && !bodyOf(o)) {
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
    const { soup, textured } = cornersOf(meshes, inverse);
    return { key, soup, pale: new Float32Array(), glow: new Float32Array(), mapped: facts.mapped ?? 1, group: facts.glow ? groupOf(facts.group ?? "lamps") : 0, thin: facts.thin ?? material.transparent === true, importance: facts.importance ?? 1, crowd: !!facts.crowd, textured, meshes: meshes.map((m) => m.name), look: lookOf(material), ...lampsOf(facts) };
  });
  const scene: Scene = { surfaces, lamps, groups, sky, suns, within, world, bodies: bodies(root) };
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
      s.pale[t] = T.MathUtils.clamp(bright * s.mapped, 0.02, 0.6);
      if (facts.glow) s.glow[t] = typeof facts.glow === "number" ? facts.glow : facts.glow(u, v);
    }
  }
  return scene;
}

/** What moves about, each looking the way it does now, or in each of its poses. */
function bodies(root: T.Object3D): Body[] {
  const found = new Map<string, T.Object3D>(), at = new T.Vector3(), way = new T.Quaternion(), size = new T.Vector3();
  root.traverse((o) => { const { body } = factsOf(o); if (body !== undefined && !found.has(body)) found.set(body, o); });
  return [...found].map(([name, body]) => {
    const { poses, joints } = factsOf(body), { count, seconds, set } = poses ?? { count: 1, seconds: 0, set() {} }, parts = new Map<string, { meshes: T.Mesh[]; facts: Facts; material: T.MeshStandardMaterial }>();
    // What hangs on it and goes its own way is a body too, and not a part of this one.
    body.traverse((o) => {
      if (!is<T.Mesh>(o, "Mesh") || bodyOf(o) !== body) return;
      const facts = factsOf(o), material = o.material as T.MeshStandardMaterial, key = facts.surface ?? (material.name || material.uuid), part = parts.get(key);
      if (part) part.meshes.push(o); else parts.set(key, { meshes: [o], facts, material });
    });
    if (!parts.size) throw new Error(`prepare: the body ${name} has no meshes`);
    const clips = poses?.clips && Object.entries(poses.clips).map(([name, some]) => (typeof some === "number" ? { name, count: some } : { name, ...some })), all = clips?.reduce((n, { count }) => n + count, 0) ?? count;
    if (all !== count) throw new Error(`prepare: the body ${name} has ${count} poses, and its clips ${all}`);
    const hooks = Object.entries(joints ?? {}), places = new Float32Array(3 * hooks.length * count), hook = new T.Vector3();
    const list = [...parts], textured: boolean[] = [], soups = Array.from({ length: count }, (_, pose) => {
      set(pose);
      placed(body);
      // As large as it is, wherever it is.
      body.matrixWorld.decompose(at, way, size);
      const inverse = new T.Matrix4().compose(at, way, size.set(1, 1, 1)).invert();
      hooks.forEach(([, joint], k) => hook.setFromMatrixPosition(joint.matrixWorld).applyMatrix4(inverse).toArray(places, 3 * (pose * hooks.length + k)));
      return list.map(([, { meshes }], i) => { const made = cornersOf(meshes, inverse); textured[i] = made.textured; return made.soup; });
    });
    return { name, seconds, soups, ...(clips && { clips }), ...(hooks.length && { joints: { names: hooks.map(([name]) => name), places } }), surfaces: list.map(([key, { facts, material }], i) => ({ key, thin: facts.thin ?? material.transparent === true, importance: facts.importance ?? 1, textured: textured[i], both: material.side === T.DoubleSide, look: lookOf(material), ...lampsOf(facts) })) };
  });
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
  const table = new Int32Array(size).fill(-1), keys = new Int32Array(4 * corners), sums = new Float32Array(7 * corners);
  let at = 0;
  for (const { soup, pale: bright, glow: own, group: with_, thin: clear } of scene.surfaces) for (let t = 0; t < soup.length; t += 3 * CORNER) {
    const middle = [0, 1, 2].map((a) => (soup[t + a] + soup[t + CORNER + a] + soup[t + 2 * CORNER + a]) / 3), n0 = t / CORNER / 3;
    const u = [0, 1, 2].map((a) => soup[t + CORNER + a] - soup[t + a]), v = [0, 1, 2].map((a) => soup[t + 2 * CORNER + a] - soup[t + a]);
    // A large face says more of where light is looked for than the slivers along its edge.
    const much = Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) + 1e-9;
    for (let k = 0; k < 3; k++, at++) {
      const o = t + CORNER * k, x = soup[o], y = soup[o + 1], z = soup[o + 2], nx = soup[o + 3], ny = soup[o + 4], nz = soup[o + 5];
      for (let a = 0; a < 3; a++) solid[3 * at + a] = e[a] * x + e[4 + a] * y + e[8 + a] * z + e[12 + a];
      const grid = away(x, y, z) < 12 ? 28 : 2;
      const a = Math.round(x * grid), b = Math.round(y * grid), c = Math.round(z * grid), way = (Math.round(nx * 1.4) + 2) * 25 + (Math.round(ny * 1.4) + 2) * 5 + Math.round(nz * 1.4) + 2;
      let slot = (Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(c, 83492791) ^ Math.imul(way, 2654435)) >>> 0;
      for (slot &= size - 1; table[slot] >= 0; slot = (slot + 1) & (size - 1)) {
        const id = 4 * table[slot];
        if (keys[id] === a && keys[id + 1] === b && keys[id + 2] === c && keys[id + 3] === way) break;
      }
      if (table[slot] < 0) { keys.set([a, b, c, way], 4 * used); table[slot] = used++; }
      const id = table[slot], s = 7 * id, long = Math.hypot(middle[0] - x, middle[1] - y, middle[2] - z), step = Math.min(0.12, 0.4 * long) / (long || 1);
      ids[at] = id;
      // A little into the triangle: right in a corner of a street it is dark, and that is not what a wall gets.
      sums[s] += much * (x + (middle[0] - x) * step); sums[s + 1] += much * (y + (middle[1] - y) * step); sums[s + 2] += much * (z + (middle[2] - z) * step);
      sums[s + 3] += much * nx; sums[s + 4] += much * ny; sums[s + 5] += much * nz;
      sums[s + 6] += much;
    }
    pale[at / 3 - 1] = bright[n0];
    glow[at / 3 - 1] = own[n0];
    group[at / 3 - 1] = with_;
    thin[at / 3 - 1] = Number(clear);
  }
  const places = new Float32Array(6 * used), rear = new Float32Array(3 * used), turn = new T.Matrix3().getNormalMatrix(scene.world).elements;
  for (let s = 0; s < 7 * used; s += 7) {
    const many = sums[s + 6], long = Math.hypot(sums[s + 3], sums[s + 4], sums[s + 5]) || 1;
    for (let a = 0; a < 3; a++) { sums[s + a] /= many; sums[s + 3 + a] /= long; }
  }
  // How far the corners of each lie before it and behind it, as it faces.
  const before = new Float32Array(used), after = new Float32Array(used);
  at = 0;
  for (const { soup } of scene.surfaces) for (let o = 0; o < soup.length; o += CORNER, at++) {
    const id = ids[at], s = 7 * id, off = (soup[o] - sums[s]) * sums[s + 3] + (soup[o + 1] - sums[s + 1]) * sums[s + 4] + (soup[o + 2] - sums[s + 2]) * sums[s + 5];
    before[id] = Math.max(before[id], off);
    after[id] = Math.min(after[id], off);
  }
  for (let i = 0; i < used; i++) {
    const [x, y, z, nx, ny, nz] = sums.subarray(7 * i, 7 * i + 6);
    // As far out as the outermost of them: a joint between two stones gets what the stones get. For who looks from behind,
    // out is the other way.
    const [p, q] = [Math.min(0.1, before[i]), Math.max(-0.1, after[i])].map((far) => [x + far * nx, y + far * ny, z + far * nz]);
    for (let a = 0; a < 3; a++) {
      places[6 * i + a] = e[a] * p[0] + e[4 + a] * p[1] + e[8 + a] * p[2] + e[12 + a];
      places[6 * i + 3 + a] = turn[a] * nx + turn[3 + a] * ny + turn[6 + a] * nz;
      rear[3 * i + a] = e[a] * q[0] + e[4 + a] * q[1] + e[8 + a] * q[2] + e[12 + a];
    }
  }
  return { ids, solid, pale, glow, group, thin, places, rear };
}

/** What of the samples is looked at. `ways`: from where its normal points (1) or from behind (2), 0 for those that nobody sees.
 *  One that is seen from both sides, on a flag, becomes two. `ids`: the sample of each corner for whoever sees a triangle's
 *  front, `behind`: the one for its back. `homes`: a corner that each sample is at. */
export function faced({ ids, solid, places: first, rear }: Pick<ReturnType<typeof samples>, "ids" | "solid" | "places" | "rear">, seen: Uint8Array, spots: Float32Array) {
  const ways: number[] = Array.from({ length: first.length / 6 }, () => 0), front = ids.slice(), behind = ids.slice(), triangles = seen.length;
  // Not every normal points to where the corners go round against the clock.
  const along = (t: number, k: number) => {
    const o = 9 * t, n = 6 * ids[3 * t + k] + 3, u = [0, 1, 2].map((a) => solid[o + 3 + a] - solid[o + a]), v = [0, 1, 2].map((a) => solid[o + 6 + a] - solid[o + a]);
    return (u[1] * v[2] - u[2] * v[1]) * first[n] + (u[2] * v[0] - u[0] * v[2]) * first[n + 1] + (u[0] * v[1] - u[1] * v[0]) * first[n + 2] >= 0;
  };
  const from = (t: number, k: number) => { const s = seen[t]; return s & 4 ? 3 : s === 3 ? 1 : (s === 1) === along(t, k) ? 1 : 2; };
  for (let t = 0; t < triangles; t++) if (seen[t]) for (let k = 0; k < 3; k++) ways[ids[3 * t + k]] |= from(t, k);
  const other = new Map<number, number>(), count = ways.length;
  // The largest triangle that each belongs to, of those that were seen themselves if there are any: where something covers a
  // corner, light is looked for further into it.
  const home = new Uint32Array(count).fill(0xffffffff), sizes = new Float32Array(count);
  for (let t = 0; t < triangles; t++) if (seen[t]) {
    const o = 9 * t, u = [0, 1, 2].map((a) => solid[o + 3 + a] - solid[o + a]), v = [0, 1, 2].map((a) => solid[o + 6 + a] - solid[o + a]), twice = (spots[2 * t] < 0 ? 1e-6 : 1) * Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
    for (let k = 0; k < 3; k++) { const s = ids[3 * t + k]; if (twice > sizes[s]) { sizes[s] = twice; home[s] = 3 * t + k; } }
  }
  for (let s = 0; s < count; s++) if (ways[s] === 3) { ways[s] = 1; other.set(s, ways.push(1) - 1); }
  const places = new Float32Array(6 * ways.length);
  places.set(first);
  for (let s = 0; s < count; s++) if (ways[s] === 2) for (let a = 0; a < 3; a++) places[6 * s + a] = rear[3 * s + a];
  for (const [s, twin] of other) for (let a = 0; a < 3; a++) { places[6 * twin + a] = rear[3 * s + a]; places[6 * twin + 3 + a] = -first[6 * s + 3 + a]; }
  for (let t = 0; t < triangles; t++) if (seen[t]) for (let k = 0; k < 3; k++) {
    const twin = other.get(ids[3 * t + k]);
    if (twin !== undefined) (along(t, k) ? behind : front)[3 * t + k] = twin;
  }
  const homes = new Uint32Array(ways.length);
  homes.set(home);
  for (const [s, twin] of other) homes[twin] = home[s];
  return { ids: front, behind, places, ways: Uint8Array.from(ways), homes };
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
