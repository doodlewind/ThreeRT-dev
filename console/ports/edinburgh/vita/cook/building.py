"""Sparse, fully inset surfaces behind the street's fine masonry.

The view-dependent lists omit tiny details. As on the pavement, a gap
should reveal a dark interior instead of bright sky. An interior panel
is kept only if the original scene occludes its samples from the public
street, a raised camera and exterior flight probes. Never use these faces
for navigation, light transport or shadow casting.
"""

import numpy as np
from city import CACHE, grid
from scipy import ndimage


def interior_grid(scene):
    # Half-metre lattice. Only the built-up blocks and the kirk reach
    # this height. Stay in from eaves and above local ground level.
    x = np.arange(-100, 100.25, 0.5, dtype="f4")
    y = np.arange(268, 388.25, 0.5, dtype="f4")
    z = np.arange(77, 124.25, 0.5, dtype="f4")
    xy = np.stack(np.meshgrid(x, y, indexing="ij"), axis=-1)
    uv = xy.reshape(-1, 2)
    origin = np.column_stack((uv, np.full(len(uv), 180, "f4")))
    down = np.zeros_like(origin)
    down[:, 2] = -1
    hit = scene.run(origin, down, output=1)
    roof = (180.0 - hit["tfar"]).reshape(xy.shape[:2])
    roof = ndimage.minimum_filter(roof, 3)
    roof[roof < 92] = 0
    info, h = grid("paving-height")
    i = np.rint((xy[:, :, 0] - info["ox"]) * info["scale"]).astype("i4")
    j = np.rint((xy[:, :, 1] - info["oy"]) * info["scale"]).astype("i4")
    floor = ndimage.maximum_filter(70.0 + h[j, i] * 0.001, 7)
    floor[floor < 74] = 81
    cells = (z < roof[:, :, None] - 0.40) & (z >= floor[:, :, None] - 0.65)
    axes = (x, y, z)
    points = np.column_stack([q[k] for q, k in zip(axes, np.nonzero(cells))])
    inside = np.ones(len(points), bool)
    for ring, slope in enumerate((0.34, 1.1, 0.0, -0.39)):
        azimuths = (np.arange(8) + 0.5 * (ring % 2)) * (np.pi / 4)
        for a in azimuths:
            for start in range(0, len(points), 100000):
                p = points[start : start + 100000]
                d = np.empty_like(p)
                d[:] = (np.cos(a), np.sin(a), slope)
                hits = scene.run(p, d, output=1)
                inside[start : start + len(p)] &= (hits["primID"] >= 0) & (
                    hits["tfar"] < 95
                )
    cells[cells] = inside
    return cells, axes, roof


def largest(mask):
    """Maximal solid rectangle using a stack of increasing run lengths."""
    row = np.arange(1, len(mask) + 1)[:, None]
    runs = row - np.maximum.accumulate(np.where(mask, 0, row), axis=0)
    best, box = 0, None
    for x, run in enumerate(runs.tolist()):
        stack = []
        for j, height in enumerate(run + [0]):
            start = j
            while stack and stack[-1][1] > height:
                start, v = stack.pop()
                # Widths in half-metre intervals, not lattice samples.
                area = (v - 1) * (j - start - 1)
                if area > best:
                    best = area
                    box = (x + 1 - v, x, start, j - 1)
            if height > 1 and (not stack or stack[-1][1] < height):
                stack.append((start, height))
    return best, box


def rectangles(cells, axes):
    for normal, step in enumerate((10, 10, 20)):
        dims = [normal] + [i for i in range(3) if i != normal]
        p, v, u = (axes[i] for i in dims)
        slices = cells.transpose(dims)
        for k in range(step // 2, len(p), step):
            cut = ndimage.binary_opening(slices[k], np.ones((3, 3), bool))
            labels, _ = ndimage.label(cut)
            for a, b in ndimage.find_objects(labels):
                block = cut[a, b].copy()
                while True:
                    area, box = largest(block)
                    if area < 42:
                        break
                    x, xx, y, yy = box
                    quad = np.empty((4, 3), "f4")
                    quad[:, normal] = p[k]
                    quad[:, dims[1]] = v[
                        [a.start + x, a.start + xx, a.start + xx, a.start + x]
                    ]
                    quad[:, dims[2]] = u[
                        [b.start + y, b.start + y, b.start + yy, b.start + yy]
                    ]
                    yield quad
                    # Adjacent rectangles can reuse boundary points.
                    block[x + 1 : max(xx, x + 2), y + 1 : max(yy, y + 2)] = False


def cameras(axes, roof):
    sites = np.load(CACHE / "visibility/eyes.npy")
    street = sites[
        [i for i in range(len(sites)) if (CACHE / "detail" / f"{i}.bin").is_file()]
    ]
    air = np.load(CACHE / "air/probes.npy")[:, :3]
    x, y = (
        np.rint((air[:, i] - q[0]) / 0.5).astype(int).clip(0, len(q) - 1)
        for i, q in enumerate(axes[:2])
    )
    exterior = air[air[:, 2] >= roof[x, y] + 1.25]
    return np.vstack((street, street + [0, 0, 1.5], exterior[::2])).astype("f4")


def occluded(scene, quads, eyes):
    samples, labels = [], []
    for i, q in enumerate(quads):
        a, b = q[1] - q[0], q[3] - q[0]
        u, v = (
            np.linspace(0, 1, max(3, 1 + int(np.ceil(np.linalg.norm(d) / 1.3))))
            for d in (a, b)
        )
        p = (q[0] + u[:, None, None] * a + v[None, :, None] * b).reshape(-1, 3)
        samples.append(p)
        labels.append(np.full(len(p), i, "i4"))
    points = np.concatenate(samples).astype("f4")
    ids = np.concatenate(labels)
    keep = np.ones(len(quads), bool)
    for i, eye in enumerate(eyes):
        if i % 40 == 0:
            active = keep[ids]
            points, ids = points[active], ids[active]
            if not len(ids):
                break
        origin = np.empty_like(points)
        origin[:] = eye
        hit = scene.run(origin, points - origin, output=1)
        exposed = (hit["primID"] < 0) | (hit["tfar"] > 0.999)
        keep[ids[exposed]] = False
    return quads[keep]


def interior(city):
    scene = city.scene()
    cells, axes, roof = interior_grid(scene)
    proposed = np.array(list(rectangles(cells, axes)))
    eyes = cameras(axes, roof)
    quads = occluded(scene, proposed, eyes)
    print(
        "Hidden panels",
        len(quads),
        "of",
        len(proposed),
        "from",
        len(eyes),
        "eyes",
        flush=True,
    )
    # Reuse the paving origin and the ordinary opaque material. No wetness,
    # solar or lamp terms apply inside an unlit building.
    pos = quads.reshape(-1, 3)
    xyz = np.rint((pos - [0.0, 320.0, 86.0]) * 128)
    assert 0 < len(pos) <= 65535 and np.max(np.abs(xyz)) < 32768
    vertices = np.zeros((len(pos), 8), "<i2")
    vertices[:, :3] = xyz
    vertices.view("u1")[:, 12:] = [42, 40, 38, 128]
    indices = (np.arange(0, len(pos), 4)[:, None] + [0, 1, 2, 2, 3, 0]).astype("<u2")
    return vertices, indices.ravel()
