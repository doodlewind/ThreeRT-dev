"""Share diffuse irradiance between coplanar corners, across UV seams and draws.
The material itself and carved edges remain discontinuous. Neither lamp energy
nor an occluder should switch on a triangle diagonal within a stone slab.
"""

import hashlib
from pathlib import Path

import numpy as np
from bounce import solve
from city import CACHE
from radiance import distance, transport
from scipy.spatial import cKDTree


def corners(city, light):
    rays, indirect = solve(city, light)
    signature = hashlib.sha256()
    for filename in ("radiance.py", "surfaces.py", "bounce.py"):
        signature.update(Path(__file__).with_name(filename).read_bytes())
    path = CACHE / ("vertices-" + signature.hexdigest()[:14] + ".npz")
    if path.exists():
        with np.load(path) as src:
            return src["transfer"], src["correction"]
    direct = transport(city, light, rays)
    # Fold the first diffuse bounce into the corresponding basis vector
    # before the display curve. The GXM vertex stride and shader stay fixed.
    sun = ((direct[:, :2].astype("f4") / 255) ** (1 / 0.71) + indirect[:, :2]) ** 0.71
    direct[:, :2] = np.rint(sun.clip(0, 1) * 255).astype("u1")
    del rays, sun
    transfer = np.repeat(direct[:, None], 3, axis=1)
    gain = np.ones(city.pos.shape[:2], "f4")
    p = city.center
    ids = np.flatnonzero(
        (p[:, 0] > -123)
        & (p[:, 0] < 84)
        & (p[:, 1] > 283)
        & (p[:, 1] < 377)
        & (p[:, 2] > 74)
        & (p[:, 2] < 123)
        & (city.area > 0.0003)
        & (city.emission == 0)
    )
    # Use millimetres, like the final high-detail geometry. A quantized
    # normal keeps a wall and its coping in separate smoothing groups.
    xyz = city.pos[ids].reshape(-1, 3)
    n = city.face[ids].copy()
    n *= np.where(n[np.arange(len(ids)), np.argmax(abs(n), axis=1)] < 0, -1, 1)[:, None]
    angular = np.rint(n * 4).astype("i8")
    tag = ((angular[:, 0] + 4) * 9 + angular[:, 1] + 4) * 9 + angular[:, 2] + 4
    points = np.rint(xyz * 1000).astype("i8")
    key = (
        (points[:, 0] * 151001 + points[:, 1]) * 65537 + points[:, 2]
    ) * 1024 + np.repeat(tag, 3)
    _, first, index = np.unique(key, return_index=True, return_inverse=True)
    print("Coplanar corners", len(key), "to", len(first), flush=True)
    del key, points, angular
    weight = np.repeat(np.sqrt(city.area[ids]).clip(0.018, 0.45), 3)
    denominator = np.bincount(index, weights=weight)

    def share(values):
        averaged = (
            np.bincount(index, weights=weight * np.repeat(values, 3)) / denominator
        )
        return averaged[index].reshape(-1, 3)

    hemi = light[ids, :2].max(1)
    mixed = share(hemi)
    correction = ((0.158 + mixed) / (0.158 + hemi[:, None])) ** 0.52
    gain[ids] = np.clip(correction, 0.53, 2.24)
    for k in range(2):
        transfer[ids, :, k] = np.rint(
            0.76 * share(direct[ids, k]) + 0.24 * direct[ids, k, None]
        ).astype("u1")
    # Evaluate point-source light at the *vertex* rather than an unrelated
    # point on either triangle. Area visibility uses a finite emitter, with
    # a low-frequency bounced component even behind a cast shadow.
    position = xyz[first].copy()
    normals = n[first // 3]
    tree = cKDTree(position)
    scene = city.scene(~city.mask("lamp", "fabric"))
    irradiance = np.zeros((len(first), 2), "f4")
    for lamp in city.survey["lights"]:
        emitter = np.asarray(lamp["at"], "f4")
        hit = tree.query_ball_point(emitter, lamp["range"] + 1)
        if not hit:
            continue
        sl = np.asarray(hit, "i4")
        pos = position[sl]
        norm = normals[sl]
        delta = emitter - pos
        radius = np.linalg.norm(delta, axis=1)
        axis = delta / np.maximum(radius[:, None], 0.02)
        dot = (axis * norm).sum(1)
        point = pos + norm * np.where(dot > 0, 0.009, -0.009).astype("f4")[:, None]
        visibility = np.zeros(len(pos), "f4")
        # The fixture housing has volume. End the visibility segment before
        # its finial and diffuser. Integrate a small cone around the lamp.
        for offset in [
            (0, 0, -0.08),
            (0.13, 0.08, -0.23),
            (-0.14, 0.07, -0.24),
            (0, -0.16, -0.22),
        ]:
            ray = emitter + np.asarray(offset, "f4") - point
            dist = np.linalg.norm(ray, axis=1)
            direction = ray / np.maximum(dist[:, None], 0.001)
            d = distance(scene, point + direction * 0.024, direction)
            visibility += 0.25 * (d > dist - 0.47)
        cosine = abs(dot)
        cutoff = (1 - (radius / lamp["range"]) ** 4).clip(0, 1) ** 2
        energy = lamp["cd"] * cutoff / (1.82 + radius**2)
        irradiance[sl, int(lamp["bank"] < 0)] += (
            energy * (0.12 + 0.88 * visibility) * (0.22 + 0.78 * cosine)
        )
    value = (1 - np.exp(-0.161 * irradiance)) ** 0.77
    signed = np.where(value[:, 1] > value[:, 0], -value[:, 1], value[:, 0])
    direct_lamp = signed[index].reshape(-1, 3)
    # Mix in a filtered footprint, so a small local pool doesn't vanish
    # on broad survey quads with widely-spaced vertices.
    softness = share((direct[ids, 2].astype("f4") - 128.0) / 84.0)
    flux = direct_lamp * 0.83 + softness * 0.17
    # Preserve the identity of each circuit until after filtering. The
    # signed 8-bit stream has room for the dominant circuit at each corner.
    street = np.maximum(flux, 0.0) + share(indirect[ids, 2]) ** 0.82
    arcade = np.maximum(-flux, 0.0) + share(indirect[ids, 3]) ** 0.82
    flux = np.where(street > arcade, street, -arcade)
    transfer[ids, :, 2] = np.rint(128 + flux * 78).clip(0, 255).astype("u1")
    np.savez(path.with_suffix(".part.npz"), transfer=transfer, correction=gain)
    path.with_suffix(".part.npz").replace(path)
    return transfer, gain
