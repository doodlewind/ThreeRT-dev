"""Preserve the orientation of narrow face triangles on the fixed-point grid.

The Vita interpolates the same pair of neighbouring gait keys in both weather
tracks. A triangle that is thinner than one position step can turn edge-on or
flip if each coordinate is independently rounded. Choose neighbouring grid
points on the original rig, keeping both sides of every texture seam together.
"""

import struct
from itertools import product

import numpy as np

# The signed projected double area at each key must stay a positive fraction
# of the mean double area on the unrounded mesh.
MARGIN = 0.5
CORNERS = np.array(list(product((0, 1), repeat=3)))


def dot(a, b):
    return np.sum(a * b, axis=-1)


def area(p):
    return np.cross(p[..., 1, :] - p[..., 0, :], p[..., 2, :] - p[..., 0, :])


def reference(p):
    normal = area(p).mean(axis=0)
    length2 = dot(normal, normal)
    if not np.all(length2 > 0):
        raise ValueError("Degenerate source head")
    return normal / length2[:, None]


def bound(p, direction):
    # Write the cross product of the two interpolated edges as a
    # sum over pairs of keys. The pair weights w_i w_j are nonnegative
    # and sum to one. Symmetrizing (i,j) and (j,i) gives a lower bound
    # throughout the blend, including the wrap from the last step to 0.
    a = p[..., 1, :] - p[..., 0, :]
    b = p[..., 2, :] - p[..., 0, :]
    n = len(p) // 2
    i = np.arange(n)
    j = (i + 1) % n
    keys = np.stack([i, j, i + n, j + n])
    u, v = a[keys], b[keys]
    minimum = np.full(len(direction), np.inf)
    for k in range(4):
        for m in range(k + 1):
            c = np.cross(u[k], v[m]) + np.cross(u[m], v[k])
            np.minimum(minimum, dot(c, direction).min(axis=0) * 0.5, out=minimum)
    return minimum


def round_key(src, q, faces, guide):
    moved = 0
    bad = dot(area(q[faces]), guide)
    for i in np.argsort(bad, kind="stable"):
        if bad[i] >= MARGIN:
            break
        face = faces[i]
        if dot(area(q[face]), guide[i]) >= MARGIN:
            continue
        best = None
        for vertex in face:
            choices = np.floor(src[vertex]) + CORNERS
            adjacent, slots = np.nonzero(faces == vertex)
            fan = q[faces[adjacent]]
            candidates = np.repeat(fan[None], len(choices), axis=0)
            candidates[:, np.arange(len(adjacent)), slots] = choices[:, None, :]
            score = dot(area(candidates), guide[adjacent])
            need = np.minimum(MARGIN, dot(area(fan), guide[adjacent]))
            need[adjacent == i] = MARGIN
            ok = (score >= need[None]).all(axis=1)
            if not np.any(ok):
                continue
            # Penalise extra squared grid error and the relative change
            # in the incident area vectors. The second term avoids
            # trading one very narrow facet for another.
            error = np.sum((choices - src[vertex]) ** 2, axis=1)
            loss = error - np.sum((q[vertex] - src[vertex]) ** 2)
            ref = area(src[faces[adjacent]])
            offset = np.sum((area(candidates) - ref) ** 2, axis=-1)
            original = np.sum((area(fan) - ref) ** 2, axis=-1)
            loss += 0.5 * np.sum((offset - original) / dot(ref, ref), axis=1)
            j = np.argmin(np.where(ok, loss, np.inf))
            if best is None or loss[j] < best[0]:
                best = (loss[j], vertex, choices[j])
        if best is None:
            raise ValueError(f"Could not preserve head triangle {i}")
        _, v, choice = best
        q[v] = choice
        moved += 1
    return moved


def stabilize(blob, path):
    n, near, idle, dry, wet, mid, street, mirror, cast = struct.unpack_from("<9I", blob)
    assert idle == 0 and dry == wet == 14
    start = 36 + 2 * (near + mid + street + mirror + cast)
    attrs = np.ndarray((n, 8), "u1", blob, start)
    positions = np.ndarray(
        (dry + wet, n, 3), "<i2", blob, start + n * 8, (n * 12 + 36, 12, 2)
    )
    exact = np.fromfile(path, "<f8").reshape(dry + wet, n, 3)
    if not np.array_equal(np.floor(exact + 0.5), positions):
        raise ValueError("Different skeleton or pose ordering")
    indices = np.frombuffer(blob, "<u2", near + mid, 36).reshape(-1, 3)
    head = indices[(attrs[indices, 7] >= 179).all(axis=1)]
    # Weld by the *entire* quantized animation track, across all
    # five index buffers. The static UV and normal streams stay split.
    _, unique, inverse = np.unique(
        positions.transpose(1, 0, 2).reshape(n, -1),
        axis=0,
        return_index=True,
        return_inverse=True,
    )
    faces = inverse[head]
    src = exact[:, unique]
    q = positions[:, unique].astype("f8")
    guide = reference(src[:, faces])
    changed = sum(round_key(src[k], q[k], faces, guide) for k in range(dry + wet))
    after = bound(q[:, faces], guide)
    local = bound(q[:, faces], reference(q[:, faces]))
    if not (np.all(after > 0) and np.all(local > 0)):
        raise ValueError("Unstable animated face in " + path.stem)
    snapped = q[:, inverse]
    if np.max(np.abs(snapped - exact)) > 1:
        raise ValueError("Changed vertex beyond its source grid cell")
    positions[:] = snapped
    print(
        path.stem,
        len(faces),
        "head triangles,",
        changed,
        "alternative snaps, minimum area fractions",
        round(float(after.min()), 4),
        round(float(local.min()), 4),
        flush=True,
    )
