# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy==2.5.5", "Pillow==13.0.0", "embreex==4.4.0.post1", "scipy==1.18.1"]
# ///
"""Occluded direct transport and continuous irradiance samples for travellers."""

import hashlib
import struct
from pathlib import Path

import numpy as np
from city import CACHE, City, grid
from scipy.ndimage import gaussian_filter
from scipy.spatial import cKDTree


def distance(scene, p, d):
    return scene.run(p, np.broadcast_to(d, p.shape).copy(), query="DISTANCE")


def samples(scene, p, lights, tree, normal=None):
    # The manual arcade lamp and the clock-controlled circuit are independent.
    circuits = np.zeros((len(p), 2), "f4")
    for light in lights:
        center = np.asarray(light["at"], "f4")
        ids = np.asarray(tree.query_ball_point(center, light["range"]), int)
        if not len(ids):
            continue
        sites = p[ids]
        delta = center - sites
        dist = np.linalg.norm(delta, axis=1)
        d = delta / np.maximum(0.01, dist[:, None])
        cone = 1
        if normal is not None:
            cone = (d * normal[ids]).sum(1).clip(0, 1)
        hit = distance(scene, sites + d * 0.008, d)
        # Model the finite opening of the lantern, not the bulb's internal cage.
        clear = hit > dist - 0.36
        cutoff = (1 - (dist / light["range"]) ** 4).clip(0, 1) ** 2
        energy = light["cd"] / (dist**2 + 1.25) * cutoff
        circuits[ids, int(light["bank"] < 0)] += (
            (0.046 + 0.954 * clear) * energy * (0.16 + 0.84 * cone)
        )
    return (1 - np.exp(-0.144 * circuits)) ** 0.76


def probes(city, scene, output):
    w, h = 544, 272
    x0, y0 = -100.0, 282.0
    step = 0.33
    j, i = np.mgrid[:h, :w].reshape(2, -1)
    x, y = x0 + step * i, y0 + step * j
    info, heights = grid("paving-height")
    ix = np.rint((x - info["ox"]) * info["scale"]).astype(int)
    iy = np.rint((y - info["oy"]) * info["scale"]).astype(int)
    z = heights[iy, ix] * 0.001 + 70
    z[z == 70] = 86.0
    c = city.survey["court"]
    mask = (x > c["x0"]) & (x < c["x1"]) & (y > c["start"]) & (y < c["end"])
    z[mask] = np.interp(
        y[mask],
        np.arange(len(city.survey["terrain"])) * 0.025 + c["start"],
        city.survey["terrain"],
    )
    p = np.stack([x, y, z + 1.33], 1).astype("f4")
    ambient = np.zeros(len(x), "f4")
    n = 40
    for j in range(n):
        a, up = j * 2.3999632, (j + 0.5) / n
        r = np.sqrt(1 - up * up)
        d = np.array([np.cos(a) * r, np.sin(a) * r, up], "f4")
        hit = distance(scene, p, d)
        ambient += (0.43 * hit / (hit + 3) + 0.57 * (hit > 250)) * (0.5 + up) / n
    suns = [np.asarray(s, "f4") for s in city.survey["suns"]]
    sky = [(distance(scene, p, d) > 200).astype("f4") for d in suns]
    bulb = samples(scene, p, city.survey["lights"], cKDTree(p))
    shelter = (distance(scene, p, np.array([0.0, 0.0, 1.0], "f4")) > 100).astype("f4")
    values = [ambient, *sky, *bulb.T, shelter]
    atlas = np.stack(
        [
            gaussian_filter(
                v.reshape(h, w), sigma=0.94 if k < 5 else 0.4, mode="nearest"
            )
            for k, v in enumerate(values)
        ],
        axis=-1,
    )
    lights = city.survey["lights"]
    data = np.rint(atlas.clip(0, 1) * 255).astype("u1")
    # The extra channel provides a stable height for projecting rain on the
    # actual survey, also in the passage and on the descending staircase.
    with output.open("wb") as f:
        f.write(struct.pack("<4sII3fI", b"ELT1", w, h, x0, y0, step, len(lights)))
        for light in lights:
            f.write(struct.pack("<5f", *light["at"], light["range"], light["cd"]))
        f.write(data.tobytes())
        f.write(np.rint((z - 70) * 1000).astype("<u2").tobytes())
    print("Irradiance field", data.shape, "probes", atlas.mean(axis=(0, 1)), flush=True)


def coefficients(city):
    sig = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()[:12]
    path = CACHE / f"transfer-{sig}.npy"
    field = CACHE / f"direct-{sig}.bin"
    if path.exists() and field.exists():
        return np.load(path), field.read_bytes()
    # Exclude incandescent glass and the translucent curtain planes from
    # blockers, keeping the actual masonry, furnishings and metal frames.
    scene = city.scene(~city.mask("lamp", "fabric"))
    probes(city, scene, field.with_suffix(".tmp"))
    field.with_suffix(".tmp").replace(field)
    result = np.zeros((len(city.pos), 5), "f4")
    suns = [np.asarray(d, "f4") for d in city.survey["suns"]]
    for start in range(0, len(result), 200000):
        sl = slice(start, start + 200000)
        p, n = city.center[sl], city.face[sl]
        for i, d in enumerate(suns):
            # Keep both orientations until the sky solve picks a hemisphere.
            cosine = (n * d).sum(1)
            org = p + d * 0.002 + n * np.copysign(0.0004, cosine)[:, None]
            hit = distance(scene, org.astype("f4"), d)
            result[sl, i] = (hit > 200) * cosine
        if start % 1000000 == 0:
            print("Sun visibility", start, "/", len(result), flush=True)
    ids = np.flatnonzero(
        (city.center[:, 2] < 105)
        & (city.center[:, 2] > 75)
        & (city.center[:, 1] > 285)
        & (city.center[:, 1] < 365)
        & (city.center[:, 0] > -135)
        & (city.center[:, 0] < 65)
    )
    p, normal = city.center[ids], city.face[ids]
    tree = cKDTree(p)
    for k in range(2):
        lights = samples(scene, p, city.survey["lights"], tree, normal * (1 - 2 * k))
        # Negative coefficients address the one manually switched lamp.
        result[ids, 2 + k] = np.where(
            lights[:, 1] > lights[:, 0], -lights[:, 1], lights[:, 0]
        )
    bulbs = city.emission > 0
    for lamp in city.survey["lights"]:
        if lamp["bank"] < 0:
            manual = (
                np.linalg.norm(city.center[bulbs] - np.asarray(lamp["at"]), axis=1)
                < 0.8
            )
            result[bulbs, 4] = np.where(manual, -1, 1)
    np.save(path.with_suffix(".part.npy"), result)
    path.with_suffix(".part.npy").replace(path)
    return result, field.read_bytes()


def transport(city, light, direct):
    front = light[:, 0] >= light[:, 1]
    sunlight = (direct[:, :2] * np.where(front[:, None], 1, -1)).clip(0, 1) ** 0.71
    lamp = np.where(front, direct[:, 2], direct[:, 3]) * 0.66
    glow = direct[:, 4] * (0.18 + 0.82 * np.minimum(1, (city.emission / 4.1) ** 0.64))
    lamp = np.where(city.emission > 0, glow, lamp)
    return np.rint(
        255 * np.column_stack((sunlight, 0.5 + 0.5 * lamp)).clip(0, 1)
    ).astype("u1")


if __name__ == "__main__":
    coefficients(City())
