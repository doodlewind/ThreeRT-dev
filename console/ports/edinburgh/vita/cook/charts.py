"""Separate UV islands before generating the crowd's BC1 mip chains.

The original scans fill the atlas all the way to neighbouring charts. Edges
that are sound at 2048 can therefore pull a high-contrast coat into a face or
a hat at the next mip. Retain the UV mapping inside each chart. Pack the
charts independently with a ring of texels from their own interior.
"""

import struct
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components

SIDE = 2048
TEXEL = 8  # Width on the 2048 atlas of one texel at 256
HEAD_GRID = TEXEL * 4
GUARD = TEXEL // 2


def parts(path):
    data = path.read_bytes()
    n, count, size = struct.unpack_from("<3I", data)
    xyz = np.ndarray((n, 3), "<f4", data, 12)
    uv = np.ndarray((n, 5), "<f4", data, 12 + n * 12)[:, 3:]
    tri = np.ndarray((count // 3, 3), "<u4", data, 12 + n * 32)
    selection = np.ndarray((size,), "<u4", data, 12 + n * 32 + count * 4)
    edges = tri[:, [0, 1, 2]].reshape(-1)
    other = tri[:, [1, 2, 0]].reshape(-1)
    graph = csr_matrix((np.ones(count, np.uint8), (edges, other)), shape=(n, n))
    islands, labels = connected_components(graph, directed=False)
    vertex = labels[selection]
    high = np.zeros(islands, dtype="f4")
    np.maximum.at(high, labels, xyz[:, 1])
    # Retain the original texel density on the face and hair. Coats,
    # trousers and shoes are seen at a fraction of their source size.
    priority = high > float(xyz[:, 1].max()) - 0.325
    result = []
    coords = uv[selection] * SIDE
    source = uv * SIDE
    for key in np.unique(vertex):
        points = np.flatnonzero(vertex == key)
        v = coords[points]
        x, y = np.floor(v.min(axis=0)).clip(0, SIDE - 1).astype(int)
        u, t = np.ceil(v.max(axis=0)).clip(1, SIDE).astype(int)
        result.append(
            (
                key,
                int(x),
                int(y),
                max(1, int(u - x)),
                max(1, int(t - y)),
                bool(priority[key]),
                points,
            )
        )
    order = np.argsort(labels[tri[:, 0]], kind="stable")
    offsets = np.bincount(labels[tri[:, 0]], minlength=islands).cumsum()
    triangles = np.split(tri[order], offsets[:-1])
    return result, source, triangles, coords, vertex


def place(free, width, height):
    """Best short-side fit in the remaining maximal empty rectangles."""
    best = None
    for left, top, right, bottom in free:
        for turn, (w, h) in enumerate(((width, height), (height, width))):
            dx = right - left - w
            dy = bottom - top - h
            if min(dx, dy) < 0:
                continue
            key = min(dx, dy), max(dx, dy), top, left, w, h, turn
            if best is None or key < best:
                best = key
    if best is None:
        return None
    _, _, y, x, w, h, turn = best
    end, foot = x + w, y + h
    kept, split = [], []
    # Free rectangles can overlap. Cut the occupied part out of every
    # rectangle it touches, then discard any strip inside a larger one.
    for left, t, r, b in free:
        if x >= r or y >= b or end <= left or foot <= t:
            kept.append((left, t, r, b))
            continue
        if left < x:
            split.append((left, t, x, b))
        if t < y:
            split.append((left, t, r, y))
        if end < r:
            split.append((end, t, r, b))
        if foot < b:
            split.append((left, foot, r, b))
    for left, t, r, b in sorted(split, key=lambda q: -(q[2] - q[0]) * (q[3] - q[1])):
        if all(left < a or t < u or r > c or b > v for a, u, c, v in kept):
            kept.append((left, t, r, b))
    free[:] = kept
    return x, y, w, h, turn


def layout(charts, heads, scale):
    # Pack the coarsest grid first. At mip 3 a texel covers 8x8 source
    # pixels and a BC1 block covers 32x32. A head chart owns every block
    # it can sample, including the ones next to a UV seam.
    dims = []
    for i, (key, _, _, w, h, face, _) in enumerate(charts):
        head = key in heads
        grid = HEAD_GRID if head else TEXEL
        if not (face or head):
            w = max(1, round(w * scale))
            h = max(1, round(h * scale))
        W = ((w + 2 * GUARD + grid - 1) // grid) * grid
        H = ((h + 2 * GUARD + grid - 1) // grid) * grid
        dims.append((head, max(W, H), min(W, H), i, W, H))
    if sum(a * b for _, a, b, *_ in dims) > SIDE**2:
        return None
    free = [(0, 0, SIDE, SIDE)]
    result = [None] * len(dims)
    for _, _, _, i, W, H in sorted(dims, reverse=True):
        slot = place(free, W, H)
        if slot is None:
            return None
        x, y, across, up, turn = slot
        # Spend slack inside the aligned blocks on resolution.
        w = min(charts[i][3], W - 2 * GUARD)
        h = min(charts[i][4], H - 2 * GUARD)
        result[i] = (x, y, across, up, w, h, turn)
    return result


def arrange(charts, heads):
    lo, hi = 0.0, 1.0
    best = None
    for _ in range(10):
        mid = (lo + hi) * 0.5
        trial = layout(charts, heads, mid)
        if trial is not None:
            best = trial
            lo = mid
        else:
            hi = mid
    if best is None or lo < 0.31:
        raise ValueError("Character charts do not fit")
    return best, lo


def check_tiles(charts, heads, tiles):
    # One cell in this mask corresponds to a texel on the last mip.
    used = np.zeros((SIDE // TEXEL, SIDE // TEXEL), dtype=bool)
    for chart, tile in zip(charts, tiles, strict=True):
        x, y, w, h, m, k, turn = tile
        head = chart[0] in heads
        grid = HEAD_GRID if head else TEXEL
        if any(n % grid for n in (x, y, w, h)):
            raise ValueError("Unaligned chart")
        if head and (m, k) != chart[3:5]:
            raise ValueError("Loss of head texture resolution")
        u, v = (k, m) if turn else (m, k)
        if min(w - u, h - v) < 2 * GUARD:
            raise ValueError("Missing chart guard")
        if x < 0 or y < 0 or x + w > SIDE or y + h > SIDE:
            raise ValueError("Chart outside atlas")
        region = used[y // TEXEL : (y + h) // TEXEL, x // TEXEL : (x + w) // TEXEL]
        if region.any():
            raise ValueError("Overlapping charts")
        region[:] = True


def head_charts(mesh, vertex):
    n, near, _, _, _, mid, street, mirror, shadow = struct.unpack_from("<9I", mesh)
    offset = 36 + (near + mid + street + mirror + shadow) * 2
    weight = np.ndarray((n, 8), "u1", mesh, offset)[:, 7]
    return set(vertex[weight >= 179].tolist())


def patch(image, points, x, y, w, h):
    # Rasterize at subtexel resolution. Extend only from covered texel
    # centres to avoid picking up the previous atlas's unrelated neighbours.
    precision = 3
    mask = Image.new("L", (w * precision, h * precision))
    draw = ImageDraw.Draw(mask)
    xy = np.floor((points - (x, y)) * precision).astype("i4").reshape(-1, 6)
    for row in xy.tolist():
        draw.polygon(row, fill=255)
    inside = np.asarray(mask)[1::3, 1::3] > 0
    if not inside.any():
        inside = np.asarray(mask).reshape(h, precision, w, precision).any(axis=(1, 3))
    if not inside.any():
        raise ValueError("Empty character chart")
    inset = ndimage.binary_erosion(inside, structure=np.ones((3, 3)))
    if inset.sum() > 0.6 * inside.sum():
        # Keep narrow features that vanish entirely under erosion.
        inside = inset | (inside & ~ndimage.binary_dilation(inset, iterations=2))
    fringe = ndimage.distance_transform_edt(
        ~inside, return_distances=False, return_indices=True
    )
    return Image.fromarray(image[y + fringe[0], x + fringe[1]])


def pack(path: Path, mesh: bytes, image: Image.Image):
    charts, source, triangles, coords, vertex = parts(path)
    heads = head_charts(mesh, vertex)
    tiles, scale = arrange(charts, heads)
    check_tiles(charts, heads, tiles)
    pixels = np.asarray(image.convert("RGB"))
    atlas = np.empty((SIDE, SIDE, 3), dtype="u1")
    atlas[:] = [97, 93, 89]
    n, near, *rest = struct.unpack_from("<9I", mesh)
    medium, street, mirror, shadow = rest[3:]
    if n != len(coords):
        raise ValueError("Chart order mismatch")
    for start, count in [(0, near), (near, medium)]:
        indices = np.ndarray((count // 3, 3), "<u2", mesh, 36 + start * 2)
        if (np.ptp(vertex[indices], axis=1) != 0).any():
            raise ValueError("Textured triangles span unrelated surfaces")
    data = bytearray(mesh)
    offset = 36 + (near + medium + street + mirror + shadow) * 2
    attributes = np.ndarray((n, 4), "<i2", data, offset)
    for chart, tile in zip(charts, tiles):
        key, x, y, w, h, _, ids = chart
        a, b, W, H, m, k, turn = tile
        cut = patch(pixels, source[triangles[key]], x, y, w, h)
        if (w, h) != (m, k):
            cut = cut.resize((m, k), Image.Resampling.LANCZOS)
        uv = (coords[ids] - (x, y)) * (m / w, k / h)
        rgb = np.asarray(cut)
        if turn:
            uv = uv[:, ::-1]
            rgb = rgb.transpose(1, 0, 2)
        dx = (W - rgb.shape[1]) // 2
        dy = (H - rgb.shape[0]) // 2
        atlas[b : b + H, a : a + W] = np.pad(
            rgb,
            ((dy, H - dy - rgb.shape[0]), (dx, W - dx - rgb.shape[1]), (0, 0)),
            mode="edge",
        )
        mapped = (uv + (a + dx, b + dy)) * (8192 / SIDE)
        packed = np.rint(mapped).astype("<i2")
        # At the coarsest level the boundary is exactly half a texel
        # from the nearest centre. Check the actual fixed-point UVs.
        low = (np.array((a, b)) + GUARD) * (8192 // SIDE)
        high = (np.array((a + W, b + H)) - GUARD) * (8192 // SIDE)
        if (packed < low).any() or (packed > high).any():
            raise ValueError("Packed UV outside chart guard")
        attributes[ids, :2] = packed
    print(
        path.stem,
        len(tiles),
        "islands, scale",
        round(scale, 3),
        "face",
        1.0,
        len(heads),
        "isolated head charts",
        flush=True,
    )
    return data, Image.fromarray(atlas)
