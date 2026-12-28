"""Transfer the original faces to their simplified UV charts.

After decimation an eyebrow can run off the end of a triangle, even with
intact UV seams. Project both meshes from the same cameras in the bind
pose and fit the texels actually read by the simplified surface. All work
here is offline. The Vita uses the same packed UVs and four BC1 levels.
"""

import math
import struct

import numpy as np
from charts import SIDE
from distant import project, surface
from PIL import Image
from scipy.ndimage import map_coordinates
from scipy.sparse import csr_matrix

VIEWS = 55
DENSITY = 1344


def cameras(centre):
    # Sample a band around the head. The input rig is Y-up before skinning.
    side = round(0.38 * DENSITY)
    row, col = np.mgrid[0:side, 0:side]
    for i in range(VIEWS):
        az = (i + 0.17) * math.tau * 0.6180339887498949
        el = math.asin(((i + 0.5) / VIEWS - 0.5) * 1.58)
        a, b = math.sin(az), math.cos(az)
        c, d = math.sin(el), math.cos(el)
        eye = np.array([d * a, c, d * b], "f4")
        right = np.array([b, 0, -a], "f4")
        up = np.array([-a * c, d, -b * c], "f4")
        offset = (i * 0.371) % 1 - 0.5
        x = ((col.ravel() + 0.5 - 0.5 * side + offset) / DENSITY).astype("f4")
        y = ((0.5 * side - row.ravel() - 0.5 + offset * 0.63) / DENSITY).astype("f4")
        origins = centre + eye + x[:, None] * right + y[:, None] * up
        yield origins, eye


def samples(camera, original, reduced, attr, source, chosen, uv, head):
    origins, eye = camera
    rays = np.tile(-eye, (len(origins), 1))
    a, wa, da = project(original, origins, rays)
    b, wb, db = project(reduced, origins, rays)
    distance = np.full_like(da, np.inf)
    np.subtract(da, db, out=distance, where=(da < 2) & (db < 2))
    np.abs(distance, out=distance)
    valid = (distance < 0.026) & head[b].all(axis=1)
    a, b, wa, wb = a[valid], b[valid], wa[valid], wb[valid]

    # A depth match alone can transfer a dark spectacle rim to the skin
    # behind it. Prefer nearby points with aligned, front-facing normals.
    n = (attr[a, :3] * wa[:, :, None]).sum(axis=1)
    m = (attr[chosen[b], :3] * wb[:, :, None]).sum(axis=1)
    cosine = np.minimum((n * eye).sum(axis=1), (m * eye).sum(axis=1))
    aligned = np.clip(((n * m).sum(axis=1) - 0.52) / 0.41, 0, 1)
    weight = (
        aligned
        * np.clip((cosine - 0.13) / 0.87, 0, 1) ** 1.345
        / (1 + np.square(distance[valid] / 0.0034))
    )
    use = weight > 0.01
    coord = (attr[a[use], 3:] * wa[use, :, None]).sum(axis=1)
    xy = coord[:, ::-1].T * SIDE - 0.5
    colour = np.column_stack(
        [
            map_coordinates(ch, xy, output=np.float32, order=1, mode="nearest")
            for ch in source.transpose(2, 0, 1)
        ]
    )
    packed = (uv[b[use]] * wb[use, :, None]).sum(axis=1) * SIDE - 0.5
    return packed, colour, weight[use]


def solve(atlas, triangles, uv, batches):
    # Restrict the normal equations to head texels. Include all four
    # bilinear taps at the corners, plus one pixel for UV rounding.
    active = np.zeros((SIDE, SIDE), dtype=bool)
    positions = uv[triangles] * SIDE - 0.5
    lo = np.floor(positions.min(axis=1)).astype("i4") - 1
    hi = np.ceil(positions.max(axis=1)).astype("i4") + 2
    for (x, y), (u, v) in zip(lo, hi):
        active[y:v, x:u] = True
    used = np.flatnonzero(active)
    table = np.full(SIDE * SIDE, -1, "i4")
    table[used] = np.arange(len(used))
    matrix = csr_matrix((len(used), len(used)), dtype="f8")
    rhs = np.zeros((len(used), 3), dtype="f8")
    # Accumulate one view at a time to bound host memory.
    for xy, colour, confidence in batches:
        if not len(xy):
            continue
        if xy.min() < 0 or xy.max() >= SIDE - 1:
            raise ValueError("Invalid texture coordinate")
        base = xy.astype("i4")
        u, v = (xy - base).T
        slots = (base[:, 0] + SIDE * base[:, 1])[:, None] + np.array(
            [0, 1, SIDE, SIDE + 1], "i4"
        )
        ids = table[slots]
        if ids.min() < 0:
            raise ValueError("Head sample outside atlas")
        taps = np.column_stack(((1 - u) * (1 - v), u * (1 - v), (1 - u) * v, u * v))
        a = csr_matrix(
            (taps.ravel(), ids.ravel(), np.arange(0, len(xy) * 4 + 1, 4, dtype="i4")),
            shape=(len(xy), len(used)),
        )
        weight = confidence.astype("f8")[:, None]
        matrix += (a.T @ a.multiply(weight)).tocsr()
        rhs += a.T @ (weight * colour)

    mass = np.asarray(matrix.sum(axis=1))
    result = np.array(atlas)
    view = result.reshape(-1, 3)
    prior = view[used].astype("f8")
    fitted = prior.copy()
    # Weight the prior more heavily in occluded areas. Row sums bound
    # the update for this symmetric system with nonnegative entries.
    bias = 0.05 + 0.009 * mass
    for _ in range(15):
        fitted += (rhs - matrix @ fitted + bias * (prior - fitted)) / (mass + bias)
        np.clip(fitted, 0, 255, out=fitted)
    # Restore some fine contrast lost by averaging views. Only texels
    # connected by real bilinear footprints contribute to this low pass.
    # A conventional image blur could pull colour across a chart boundary.
    low = fitted
    for _ in range(3):
        low = (matrix @ low) / np.maximum(1.0e-12, mass)
    detail = np.clip(0.38 * (fitted - low), -9.12, 9.12) * np.minimum(1, 2 * mass)
    view[used] = np.rint(np.clip(fitted + detail, 0, 255)).astype("u1")
    return Image.fromarray(result)


def transfer(path, packed, image, atlas):
    src = path.read_bytes()
    n, count, length = struct.unpack_from("<3I", src)
    xyz = np.ndarray((n, 3), "<f4", src, 12)
    attrs = np.ndarray((n, 5), "<f4", src, 12 + n * 12)
    indices = np.ndarray((count // 3, 3), "<u4", src, 12 + n * 32)
    chosen = np.ndarray((length,), "<u4", src, 12 + n * 32 + 4 * count)
    v, near, _, _, _, mid, street, mirror, shadow = struct.unpack_from("<9I", packed)
    if v != length or atlas.size != (SIDE, SIDE) or image.size != atlas.size:
        raise ValueError("Mismatched head atlas or vertex stream")
    offset = 36 + 2 * (near + mid + street + mirror + shadow)
    reduced = np.ndarray((near // 3, 3), "<u2", packed, 36)
    head = np.ndarray((v, 8), "u1", packed, offset)[:, 7] >= 179
    uv = np.ndarray((v, 4), "<i2", packed, offset)[:, :2].astype("f4") / 8192
    positions = xyz[chosen]
    centre = (positions[head].max(axis=0) + positions[head].min(axis=0)) * 0.5
    centre[1] = xyz[:, 1].max() - 0.158
    original = surface(xyz, indices)
    target = surface(positions, reduced)
    source = np.asarray(image.convert("RGB"))
    batches = (
        samples(camera, original, target, attrs, source, chosen, uv, head)
        for camera in cameras(centre)
    )
    return solve(atlas, reduced[head[reduced].all(axis=1)], uv, batches)
