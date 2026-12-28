// Reduce the 829,000 triangle Model Y for the handheld. Drop everything that
// no outside view can reach, then simplify each finish to one common error in
// metres. The three levels share the vertices of the nearest one.
import * as T from 'three/webgpu'
import { MeshoptSimplifier as reduce } from 'three/addons/libs/meshopt_simplifier.module.js'

const wheelNames = ['frontLeft', 'frontRight', 'rearLeft', 'rearRight']
export const levels = [12600, 5400, 2300]
// Finishes that matter less per millimetre of error. The interior is seen
// through dark glass, and the tread turns too fast to read.
const slack = { trim: 3, gloss: 1.6, caliper: 4, rotor: 5, insert: 2.2, rim: 2.2, rubber: 5, stop: 1.5, reflector: 2 }

/** Every mesh of a car in body space: +X forward, +Y left, +Z up. */
export function gather(root) {
  const list = []
  root.updateMatrixWorld(true)
  root.traverse((mesh) => {
    if (!mesh.isMesh) return
    if (mesh.isSkinnedMesh) mesh.skeleton.update()
    const g = mesh.geometry, a = g.attributes, n = a.position.count
    const points = new Float32Array(n * 3), normals = new Float32Array(n * 3), shade = new Float32Array(n).fill(1)
    const p = new T.Vector3(), normal = new T.Vector3()
    const turn = new T.Matrix3().getNormalMatrix(mesh.matrixWorld)
    for (let i = 0; i < n; i++) {
      mesh.getVertexPosition(i, p).applyMatrix4(mesh.matrixWorld).toArray(points, i * 3)
      if (mesh.isSkinnedMesh) {
        // The seated pose bends every joint. Rebuild its normals below.
      } else normal.fromBufferAttribute(a.normal, i).applyMatrix3(turn).normalize().toArray(normals, i * 3)
      if (a.color) shade[i] = a.color.getX(i)
    }
    const index = Uint32Array.from(g.index?.array ?? Array(n).keys())
    if (mesh.isSkinnedMesh) smooth(points, index, normals)
    const hub = wheelNames.includes(mesh.parent.name) ? mesh.parent.getWorldPosition(new T.Vector3()) : null
    list.push({
      name: mesh.isSkinnedMesh ? 'driver' : mesh.material.name,
      material: mesh.material, points, normals, shade, index, hub, front: !!hub && hub.x > 0,
      uv: a.uv, skin: mesh.isSkinnedMesh ? complexion(mesh, points) : null,
      glass: Boolean(mesh.material.transparent), driver: Boolean(mesh.isSkinnedMesh),
    })
  })
  return list
}

// The atlas is not part of this mesh. Name skin, hair and clothing by joint.
function complexion(mesh, points) {
  const { skinIndex, skinWeight } = mesh.geometry.attributes
  const bones = mesh.skeleton.bones
  const head = bones.find((b) => b.name === 'Head').getWorldPosition(new T.Vector3())
  return Uint8Array.from({ length: points.length / 3 }, (_, i) => {
    let best = 0
    for (let k = 1; k < 4; k++) if (skinWeight.getComponent(i, k) > skinWeight.getComponent(i, best)) best = k
    const name = bones[skinIndex.getComponent(i, best)].name
    if (/head|neck/i.test(name)) {
      const up = points[3 * i + 2] - head.z, back = head.x - points[3 * i]
      return up > 0.135 || (up > 0.03 && back > 0.02) ? 2 : 1
    }
    return /hand|finger|thumb/i.test(name) ? 1 : 0
  })
}

function smooth(points, index, normals) {
  const at = (i) => [points[3 * i], points[3 * i + 1], points[3 * i + 2]]
  // Weld by position, as the atlas splits vertices along its charts.
  const ids = new Map(), weld = new Uint32Array(points.length / 3)
  for (let i = 0; i < weld.length; i++) {
    const key = at(i).map((v) => Math.round(v * 20000)).join()
    if (!ids.has(key)) ids.set(key, i)
    weld[i] = ids.get(key)
  }
  const sum = new Float32Array(points.length)
  for (let f = 0; f < index.length; f += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => at(index[f + k]))
    const u = b.map((v, k) => v - a[k]), v = c.map((w, k) => w - a[k])
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
    for (let k = 0; k < 3; k++) for (let j = 0; j < 3; j++) sum[3 * weld[index[f + k]] + j] += n[j]
  }
  for (let i = 0; i < weld.length; i++) {
    const n = [0, 1, 2].map((j) => sum[3 * weld[i] + j]), l = Math.hypot(...n) || 1
    n.forEach((v, j) => (normals[3 * i + j] = v / l))
  }
}

/** Orthographic depth from directions around and above the car. A face stays
 * if its centre reaches the front surface in any view. Glass hides nothing. */
export function visible(list) {
  const px = 0.0045, size = 1330, eps = 0.007
  const keep = list.map((m) => new Uint8Array(m.index.length / 3))
  const views = [[0, 88]]
  for (const [elevation, count] of [[-9, 12], [3, 20], [14, 20], [31, 16], [55, 10]])
    for (let i = 0; i < count; i++) views.push([((i + (elevation % 2 ? 0.5 : 0)) * 360) / count, elevation])
  const depth = new Float32Array(size * size)
  for (const [azimuth, elevation] of views) {
    const a = (azimuth * Math.PI) / 180, e = (elevation * Math.PI) / 180
    const to = [Math.cos(a) * Math.cos(e), Math.sin(a) * Math.cos(e), Math.sin(e)]
    const right = [-Math.sin(a), Math.cos(a), 0]
    const up = [-Math.cos(a) * Math.sin(e), -Math.sin(a) * Math.sin(e), Math.cos(e)]
    depth.fill(-Infinity)
    const flat = list.map(({ points }) => {
      const q = new Float32Array(points.length)
      for (let i = 0; i < points.length; i += 3) {
        const x = points[i], y = points[i + 1], z = points[i + 2] - 0.72
        q[i] = (x * right[0] + y * right[1]) / px + size / 2
        q[i + 1] = (x * up[0] + y * up[1] + z * up[2]) / px + size / 2
        q[i + 2] = x * to[0] + y * to[1] + z * to[2]
      }
      return q
    })
    list.forEach(({ glass, index }, k) => {
      if (glass) return
      const q = flat[k]
      for (let f = 0; f < index.length; f += 3) {
        const i = 3 * index[f], j = 3 * index[f + 1], l = 3 * index[f + 2]
        const ax = q[i], ay = q[i + 1], bx = q[j], by = q[j + 1], cx = q[l], cy = q[l + 1]
        const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
        if (area === 0) continue
        const x0 = Math.ceil(Math.min(ax, bx, cx) - 0.5), x1 = Math.floor(Math.max(ax, bx, cx) - 0.5)
        const y0 = Math.ceil(Math.min(ay, by, cy) - 0.5), y1 = Math.floor(Math.max(ay, by, cy) - 0.5)
        for (let y = y0; y <= y1; y++)
          for (let x = x0; x <= x1; x++) {
            const u = ((bx - x - 0.5) * (cy - y - 0.5) - (by - y - 0.5) * (cx - x - 0.5)) / area
            const v = ((cx - x - 0.5) * (ay - y - 0.5) - (cy - y - 0.5) * (ax - x - 0.5)) / area
            if (u < 0 || v < 0 || u + v > 1) continue
            const d = u * q[i + 2] + v * q[j + 2] + (1 - u - v) * q[l + 2]
            const at = y * size + x
            if (d > depth[at]) depth[at] = d
          }
      }
    })
    list.forEach(({ index, normals }, k) => {
      const q = flat[k], seen = keep[k]
      for (let f = 0; f < index.length; f += 3) {
        if (seen[f / 3]) continue
        const i = 3 * index[f], j = 3 * index[f + 1], l = 3 * index[f + 2]
        const facing = (n) => normals[n] * to[0] + normals[n + 1] * to[1] + normals[n + 2] * to[2]
        if (Math.max(facing(i), facing(j), facing(l)) < -0.05) continue
        const x = Math.floor((q[i] + q[j] + q[l]) / 3), y = Math.floor((q[i + 1] + q[j + 1] + q[l + 1]) / 3)
        if ((q[i + 2] + q[j + 2] + q[l + 2]) / 3 >= depth[y * size + x] - eps) seen[f / 3] = 1
      }
    })
  }
  return keep.map((seen, k) => {
    // Wheels show every side as they turn. Elsewhere keep six rings of
    // neighbours, since the borders of scattered holes would not collapse.
    if (list[k].hub) return list[k].index
    for (let ring = 0; ring < 6; ring++) {
      const near = new Uint8Array(list[k].points.length / 3)
      seen.forEach((s, f) => s && [0, 1, 2].forEach((j) => (near[list[k].index[3 * f + j]] = 1)))
      seen.forEach((s, f) => !s && [0, 1, 2].some((j) => near[list[k].index[3 * f + j]]) && (seen[f] = 1))
    }
    const out = []
    seen.forEach((s, f) => s && out.push(...list[k].index.subarray(3 * f, 3 * f + 3)))
    return Uint32Array.from(out)
  })
}

/**
 * A plain sixteen-sided tyre for the distant level. Collapsing the tread to
 * the same size leaves a visible polygon. Adds its vertices to the mesh.
 */
function lathe(mesh) {
  const { hub, points } = mesh, sides = 16
  let radius = 0, inner = 1, y0 = Infinity, y1 = -Infinity
  for (let i = 0; i < points.length; i += 3) {
    const r = Math.hypot(points[i] - hub.x, points[i + 2] - hub.z)
    radius = Math.max(radius, r)
    inner = Math.min(inner, r)
    y0 = Math.min(y0, points[i + 1])
    y1 = Math.max(y1, points[i + 1])
  }
  const out = Math.sign(hub.y), middle = (y0 + y1) / 2, half = (y1 - y0) / 2
  // Radius, sideways offset towards the outside, and the normal's lean.
  const rings = [[inner, 0.92, 1], [radius, 0.8, 0.45], [radius, -0.8, -0.45], [inner, -0.92, -1]]
  const first = points.length / 3, p = [], n = [], index = []
  for (const [r, offset, lean] of rings)
    for (let k = 0; k < sides; k++) {
      const a = (2 * Math.PI * k) / sides, flat = Math.sqrt(1 - lean * lean)
      p.push(hub.x + r * Math.cos(a), middle + out * half * offset, hub.z + r * Math.sin(a))
      n.push(flat * Math.cos(a), out * lean, flat * Math.sin(a))
    }
  const quad = (a, b, c, d) => index.push(...(out > 0 ? [a, b, c, a, c, d] : [a, c, b, a, d, c]))
  for (let ring = 0; ring < 3; ring++)
    for (let k = 0; k < sides; k++) {
      const next = (k + 1) % sides, at = first + ring * sides
      quad(at + k, at + next, at + sides + next, at + sides + k)
    }
  const join = (a, b) => Float32Array.from([...a, ...b])
  mesh.points = join(points, p)
  mesh.normals = join(mesh.normals, n)
  mesh.shade = join(mesh.shade, new Array(sides * 4).fill(1))
  return Uint32Array.from(index)
}

const plate = new Set(['plates', 'ink', 'badge', 'projector', 'tail'])
function simplify(mesh, index, error, level) {
  if (index.length < 12) return index
  // Letters, plaques and lamp faces are already minimal.
  if (plate.has(mesh.name)) return level < 2 ? index : mesh.name === 'ink' || mesh.name === 'badge' ? index.slice(0, 0) : index
  const n = mesh.points.length / 3
  const attributes = new Float32Array(n * 4)
  for (let i = 0; i < n; i++) {
    attributes.set(mesh.normals.subarray(3 * i, 3 * i + 3), 4 * i)
    attributes[4 * i + 3] = mesh.shade[i]
  }
  // Reflections follow the normal, so paint and glass pay more for a change.
  const w = mesh.name === 'paint' || mesh.glass ? 0.017 : mesh.driver ? 0.004 : 0.008
  const loose = error * (slack[mesh.name] ?? (mesh.driver ? 3 : 1))
  if (level === 2 && mesh.name === 'rubber') return (mesh.far ??= lathe(mesh))
  // A wheel has to stay round at any distance.
  const limit = mesh.hub ? Math.min(loose, mesh.name === 'rubber' ? 0.026 : 0.06) : loose
  const [found] = reduce.simplifyWithAttributes(
    index, mesh.points, 3, attributes, 4, [w, w, w, w * 0.7], null, 0, limit,
    ['ErrorAbsolute', 'Permissive', 'Prune'],
  )
  return found
}

/** Index lists of all meshes at every level, for the opaque or the glass batch. */
export function reduceCar(list, seen, glass) {
  const wanted = levels.map((n) => (glass ? n * 0.105 : n))
  const out = list.map(() => [])
  wanted.forEach((want, level) => {
    let low = 0.0002, high = 0.6, best
    for (let i = 0; i < 15; i++) {
      const error = Math.sqrt(low * high)
      const got = list.map((m, k) => (m.glass === glass ? simplify(m, seen[k], error, level) : new Uint32Array()))
      const total = got.reduce((sum, a) => sum + a.length / 3, 0)
      if (total > want) low = error
      else (high = error), (best = { got, total, error })
    }
    if (!best) throw Error('Cannot reach ' + want + ' triangles')
    console.log(glass ? 'glass' : 'opaque', 'level', level, best.total, 'triangles,', (best.error * 1000).toFixed(1), 'mm',
      list.map((m, k) => [m.name, best.got[k].length / 3]).filter(([, n]) => n).reduce((o, [k, n]) => ((o[k] = (o[k] ?? 0) + n), o), {}))
    best.got.forEach((a, k) => out[k].push(a))
  })
  return out
}
