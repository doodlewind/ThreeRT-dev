"""Bake the two untextured crowd levels against the textured one.

Colours sampled only at retained vertices can miss an entire pair of glasses.
Here the target is the appearance of the preceding level from multiple views
of the animated character. The vertex budget, skinning and GPU format stay
the same. Both levels share the last four bytes of the static vertex stream.
"""

import struct
from io import BytesIO

import bc1
import numpy as np
from embreex.mesh_construction import TriangleMesh
from embreex.rtcore_scene import EmbreeScene
from PIL import Image
from scipy.ndimage import map_coordinates
from scipy.sparse import csr_matrix, diags
from scipy.sparse.linalg import spsolve


def last_mip(atlas):
    """Reproduce the last RGB mip of assets.write_texture, including BC1."""
    image = atlas.convert("RGB")
    for size in (1024, 512, 256):
        image = image.resize((size, size), Image.Resampling.BOX)
    with Image.open(BytesIO(bc1.encode(image))) as compressed:
        return np.array(compressed.convert("RGB"), dtype="f4")


def surface(xyz, triangles):
    scene = EmbreeScene()
    TriangleMesh(scene, np.ascontiguousarray(xyz[triangles], dtype="f4"))
    return scene, triangles


def project(model, origins, directions):
    scene, faces = model
    hit = scene.run(origins, directions, output=1)
    idx = hit["primID"]
    u, v = hit["u"], hit["v"]
    return (
        faces[idx],
        np.stack((1 - u - v, u, v), 1),
        np.where(idx >= 0, hit["tfar"], np.inf),
    )


def views(pose):
    # Approximately 18 samples across a head. Rotate and jitter the grid
    # between poses to avoid fitting the colours to one pixel alignment.
    density = 88
    v, u = np.mgrid[0 : 2 * density, 0:density]
    shift = (pose % 7 - 3) * 0.115
    z = 2 - (v.ravel() + 0.5 + shift * 0.67) / density
    side = (u.ravel() + 0.5 + shift - density / 2) / density
    for j in range(9):
        angle = (j + pose * 0.1231) * (2 * np.pi / 9)
        c, s = np.cos(angle), np.sin(angle)
        origins = np.column_stack((1.6 * c + s * side, 1.6 * s - c * side, z))
        directions = np.tile(np.array([-c, -s, 0], "f4"), (len(z), 1))
        yield origins.astype("f4"), directions


def paint(data: bytearray, atlas: Image.Image):
    """Modify just RGB. In particular, never change the head weight or UVs."""
    n, near, _, walk, rain, middle, street, mirror, cast = struct.unpack_from(
        "<9I", data
    )
    count = near + middle + street + mirror + cast
    start = 36 + 2 * count
    idx = np.frombuffer(data, "<u2", count, 36)
    faces = [
        a.reshape(-1, 3)
        for a in np.split(idx, np.cumsum([near, middle, street, mirror]))[1:4]
    ]
    uv = np.ndarray((n, 4), "<i2", data, start)[:, :2].astype("f4") / 8192
    rgb = np.ndarray((n, 8), "u1", data, start)[:, 4:7]
    poses = np.ndarray(
        (walk + rain, n, 6),
        "<i2",
        data,
        start + 8 * n,
        (n * 12 + 36, 12, 2),
    )
    palette = last_mip(atlas)
    gram = csr_matrix((n, n), dtype="f8")
    rhs = np.zeros((n, 3), dtype="f8")
    for pose in (0, 5, 11, 15, 20, 24):
        xyz = poses[pose, :, :3].astype("f4") / 8192
        reference, *levels = [surface(xyz, t) for t in faces]
        for origin, direction in views(pose):
            tri, bc, depth = project(reference, origin, direction)
            hit = np.isfinite(depth)
            coords = (uv[tri[hit]] * bc[hit, :, None]).sum(axis=1)
            xy = coords[:, ::-1].T * len(palette) - 0.5
            target = np.zeros((len(depth), 3), "f4")
            for c in range(3):
                target[hit, c] = map_coordinates(
                    palette[:, :, c], xy, order=1, mode="nearest"
                )
            for model, weight in zip(levels, (1.0, 0.18)):
                raw, bary, distance = project(model, origin, direction)
                # Do not borrow pigment from a different limb or a gap.
                valid = hit.copy()
                valid[hit] = np.abs(distance[hit] - depth[hit]) < 0.065
                ids = raw[valid].ravel()
                weights = bary[valid].ravel().astype("f8")
                # Three barycentric coefficients per sample. Accumulate
                # sparse normal equations so all views need not fit in RAM.
                a = csr_matrix(
                    (weights, ids, np.arange(0, len(ids) + 1, 3)),
                    shape=(len(ids) // 3, n),
                )
                gram += weight * (a.T @ a)
                rhs += weight * (a.T @ target[valid])
    # Tikhonov prior keeps unobserved vertices at their original colour.
    penalty = 1.6 + 0.04 * gram.diagonal()
    result = spsolve((gram + diags(penalty)).tocsc(), rhs + rgb * penalty[:, None])
    if not np.isfinite(result).all():
        raise ValueError("Invalid crowd colour solution")
    rgb[:] = np.clip(np.rint(result), 0, 255).astype("u1")
