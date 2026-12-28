"""What can be seen from every place a player can stand.

    python ps3/cook/survey.py [--workers 10]

Dumps the street through the Vita cook, then shoots a cube of rays from two
points in every reachable cell. The result decides which triangles ship, which
of their sides, and which parts are drawn from where.
"""
import argparse
import hashlib
import multiprocessing as mp
import struct
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
from scipy.ndimage import label

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "vita/cook"))
STEP = 2.0
EDGE = 448
state = {}


def reachable():
    """The walkable mask, reduced to the piece the route runs through."""
    from city import OUT

    raw = (OUT / "edrt-district.bin").read_bytes()
    magic, w, h, ox, oy, scale = struct.unpack_from("<4sIIfff", raw)
    assert magic == b"EWK1"
    clear = np.unpackbits(np.frombuffer(raw, "u1", offset=24), bitorder="little")[: w * h].reshape(h, w)
    names, _ = label(clear)
    size = np.bincount(names.ravel())
    size[0] = 0
    return names == size.argmax(), ox, oy, scale


def floor(x, y):
    from city import grid, street

    info, heights = grid("paving-height")
    ground, z = grid("ground")
    court = street()["court"]
    terrain = np.asarray(street()["terrain"])
    j = np.rint((y - info["oy"]) * info["scale"]).astype(int).clip(0, info["height"] - 1)
    i = np.rint((x - info["ox"]) * info["scale"]).astype(int).clip(0, info["width"] - 1)
    out = 70 + heights[j, i] * 0.001
    j = np.rint((y - ground["oy"]) * ground["scale"]).astype(int).clip(0, ground["height"] - 1)
    i = np.rint((x - ground["ox"]) * ground["scale"]).astype(int).clip(0, ground["width"] - 1)
    out = np.where(z[j, i] > 0, z[j, i], out)
    steps = (x > court["x0"]) & (x < court["x1"]) & (y > court["start"]) & (y < court["end"])
    return np.where(steps, np.interp(y, court["start"] + 0.025 * np.arange(len(terrain)), terrain), out)


def sites():
    mask, ox, oy, scale = reachable()
    rows, cols = np.nonzero(mask)
    x, y = ox + cols / scale, oy + rows / scale
    cx, cy = np.floor(x / STEP).astype(int), np.floor(y / STEP).astype(int)
    key = cy * 4096 + cx + 2048
    rng = np.random.default_rng(3)
    out = []
    for k in np.unique(key):
        ids = np.flatnonzero(key == k)
        a, b = cx[ids[0]], cy[ids[0]]
        centre = ids[np.argmin((x[ids] - (a + 0.5) * STEP) ** 2 + (y[ids] - (b + 0.5) * STEP) ** 2)]
        other = rng.choice(ids)
        out += [(x[centre], y[centre], 1.62, a, b), (x[other], y[other], 2.35, a, b)]
    out = np.array(out)
    out[:, 2] += floor(out[:, 0], out[:, 1])
    return out


def cube(size):
    """Directions through the middles of the squares of a cube's sides."""
    x, y = np.mgrid[:size, :size].astype("f4") * (2 / size) + (1 / size - 1)
    a = np.stack([x, y, np.ones_like(x)], -1).reshape(-1, 3)
    return np.concatenate([s * a[:, k] for k in ([0, 1, 2], [2, 0, 1], [1, 2, 0]) for s in (1, -1)])


def begin(path):
    from city import City

    city = City()
    state.update(city=city, scene=city.scene(), sites=np.load(path / "sites.npy"), dirs=cube(EDGE), path=path)


def look(i):
    target = state["path"] / f"{i}.npy"
    if target.exists():
        return
    eye = state["sites"][i, :3].astype("f4")
    dirs = state["dirs"]
    hit = state["scene"].run(np.broadcast_to(eye, dirs.shape).copy(), dirs)
    ids, rays = np.unique(hit[hit >= 0], return_counts=True)
    front = np.einsum("ij,ij->i", state["city"].face[ids], eye - state["city"].center[ids]) > 0
    part = target.with_suffix(".part.npy")
    np.save(part, np.stack([ids, rays, front]).astype("i4"))
    part.replace(target)


def survey(workers=10):
    """The folder with sites.npy and one hit list per site."""
    from city import CACHE

    points = sites()
    path = CACHE / ("ps3-sites-" + hashlib.sha256(points.tobytes() + bytes([EDGE & 255])).hexdigest()[:12])
    path.mkdir(exist_ok=True)
    np.save(path / "sites.npy", points)
    if any(not (path / f"{i}.npy").exists() for i in range(len(points))):
        began = time.monotonic()
        with mp.get_context("spawn").Pool(workers, begin, (path,)) as pool:
            for done, _ in enumerate(pool.imap_unordered(look, range(len(points)), chunksize=4)):
                if done % 400 == 0:
                    print("site", done, "of", len(points), round(time.monotonic() - began), "s", flush=True)
    return path


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--workers", type=int, default=10)
    a = p.parse_args()
    for name in ("streets", "survey"):
        subprocess.run(["node", f"vita/cook/{name}.mjs"], cwd=ROOT, check=True)
    print(survey(a.workers))
