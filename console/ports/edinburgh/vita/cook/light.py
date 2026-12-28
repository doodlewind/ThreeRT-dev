"""Diffuse sky visibility, local occlusion, and sun shadowing on the original city."""

import time

import numpy as np
from city import CACHE, City


def bake(city, samples=64):
    scene = city.scene()
    t = time.monotonic()
    sun = np.array([-0.601, -0.668, 0.438], "f4")
    # Solid angles are uniform on the sphere. Evaluate both sides of the original
    # double-sided meshes. The less occluded hemisphere supplies the irradiance.
    k = np.arange(samples)
    z = 1 - (k + 0.5) * 2 / samples
    r, a = np.sqrt(1 - z * z), k * (np.pi * (3 - np.sqrt(5)))
    dirs = np.column_stack([r * np.cos(a), r * np.sin(a), z]).astype("f4")
    result = np.zeros((len(city.pos), 5), "f4")
    for start in range(0, len(result), 100000):
        sl = slice(start, start + 100000)
        p, n = city.center[sl], city.face[sl]
        hemi = np.zeros((2, len(p)), "f4")
        openness = np.zeros_like(hemi)
        for d in dirs:
            cosine = (n * d).sum(axis=1)
            weight = np.stack([np.maximum(cosine, 0), np.maximum(-cosine, 0)])
            org = (
                p
                + d * 0.001
                + n * np.where(cosine[:, None] > 0, 0.00035, -0.00035).astype("f4")
            )
            dist = scene.run(org, np.broadcast_to(d, p.shape).copy(), query="DISTANCE")
            # Nearby blockers darken crevices. Distant buildings still return a
            # broad diffuse bounce, with a cooler, brighter overcast sky above.
            light = (
                0.46 * dist / (dist + 0.26)
                + 0.21 * dist / (dist + 4)
                + 0.33 * (dist > 250)
            )
            hemi += weight * (light * (1 + d[2] * 0.43))
            openness += weight * (dist > 0.36)
        hemi *= 4 / samples
        openness *= 4 / samples
        cast = scene.run(
            p + sun * 0.002, np.broadcast_to(sun, p.shape).copy(), query="DISTANCE"
        )
        result[sl, :2] = hemi.T
        result[sl, 2:4] = openness.T
        result[sl, 4] = (cast > 200) * (n * sun).sum(axis=1)
        if start % 500000 == 0:
            print(
                "Lighting", start, "/", len(result), round(time.monotonic() - t, 1), "s"
            )
    np.save(CACHE / "light.part.npy", result)
    (CACHE / "light.part.npy").replace(CACHE / "light.npy")


if __name__ == "__main__":
    bake(City())
