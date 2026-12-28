"""The few triangles that cast the street's shadows.

A wall of the survey is hundreds of stones, and most hide from the sun behind
one another. Rays run from the visible street to the sun at every hour. Each
blocked one needs a single blocker, so the triangles that block most are kept
until every ray has one. Nothing else is needed for the same shadows, and none
appears where the survey has light.
"""
import hashlib
import inspect
import multiprocessing as mp

import numpy as np

from bake import WORK, City, begin, run, state

RAYS = 420000                       # a sun position
DEPTH = 14                          # surfaces a ray passes at most
TOUCH = 0.07                        # nearer blockers are the surface's own relief


def solar(hour):
    """walk/daylight.ts, in the survey's axes."""
    a, p, d, h = np.radians([(hour - 12) * 15, 55.95, 2.65, 14.65])
    south = np.cos(a) * np.cos(d)
    west = np.sin(a) * np.cos(d)
    north = np.cos(p) * np.sin(d) - np.sin(p) * south
    return np.array([np.cos(h) * west - np.sin(h) * north, -(np.sin(h) * west + np.cos(h) * north),
                     np.sin(p) * np.sin(d) + np.cos(p) * south], "f4")


def solar_hours():
    """The sun over the hours a player can reach, while it is up."""
    all = np.stack([solar(h) for h in np.linspace(7, 18.4, 26)])
    return all[all[:, 2] > 0.01]


def receivers(job):
    """Points on what is seen, and in the air where people walk."""
    seed, sun, seen = job
    city = state["city"]
    rng = np.random.default_rng(seed)
    ids = np.flatnonzero(seen)
    c, up = city.center[ids], city.face[ids][:, 2]
    near = (abs(c[:, 0]) < 105) & (abs(c[:, 1] - 328) < 60)
    ids, up, low = ids[near], up[near], c[near][:, 2] < 92
    weight = city.area[ids] * np.where((up > 0.6) & low, 5, 1)
    pick = ids[np.searchsorted(np.cumsum(weight) / weight.sum(), rng.uniform(size=RAYS)).clip(0, len(ids) - 1)]
    u, v = rng.uniform(size=(2, RAYS))
    flip = u + v > 1
    u[flip], v[flip] = 1 - u[flip], 1 - v[flip]
    p = city.pos[pick]
    at = p[:, 0] + (p[:, 1] - p[:, 0]) * u[:, None] + (p[:, 2] - p[:, 0]) * v[:, None]
    n = city.face[pick]
    n = n * np.where(n @ sun < 0, -1, 1)[:, None]
    air = (n[:, 2] > 0.6) & (at[:, 2] < 92) & (rng.uniform(size=RAYS) < 0.35)
    at = at + n * 0.012
    at[air, 2] += rng.uniform(0, 1.95, air.sum())
    return at.astype("f4")


def hits(job):
    """Pairs of ray and blocking triangle."""
    sun = job[1]
    city = state["city"]
    p = receivers(job)
    ray = np.arange(len(p))
    start = np.zeros(len(p))
    pairs = []
    for _ in range(DEPTH):
        found = state["all"].run(np.ascontiguousarray(p, "f4"), np.repeat(sun[None], len(p), 0), output=1)
        ok = found["primID"] >= 0
        ray, start, tri, t = ray[ok], start[ok], found["primID"][ok], found["tfar"][ok]
        p, start = p[ok] + sun * (t + 0.002)[:, None], start + t + 0.002
        far = start > TOUCH
        # A blade seen edge on throws nothing a map could hold.
        far &= abs(city.face[tri] @ sun) > 0.02
        pairs.append(np.stack([ray[far], tri[far]]))
        if not len(ray):
            break
    pairs = np.concatenate(pairs, 1).astype("i4")
    np.save(WORK / f"pairs-{job[0]}.npy", pairs)
    return np.bincount(pairs[1], minlength=len(city.pos)), len(np.unique(pairs[0]))


def pick(job):
    """Every ray keeps its busiest blocker. Returns the rays each one holds."""
    i, busy = job
    ray, tri = np.load(WORK / f"pairs-{i}.npy")
    order = np.lexsort((busy[tri], ray))
    last = np.r_[ray[order][1:] != ray[order][:-1], True]
    return np.bincount(tri[order[last]], minlength=len(busy))


def casters(seen, suns, workers=8):
    """Triangle ids and how many rays each stops."""
    source = "".join(inspect.getsource(f) for f in (receivers, hits, pick)).encode() + bytes([DEPTH]) + str((RAYS, TOUCH)).encode()
    key = hashlib.sha256(source + np.packbits(seen).tobytes() + suns.tobytes()).hexdigest()[:16]
    path = WORK / f"casters-{key}.npz"
    if not path.exists():
        with mp.get_context("spawn").Pool(workers, begin) as pool:
            rows = pool.map(hits, [(i, sun, seen) for i, sun in enumerate(suns)], chunksize=1)
            held, blocked = sum(r[0] for r in rows), sum(r[1] for r in rows)
            # Crowding rays onto fewer blockers makes those busier still.
            for _ in range(3):
                held = sum(pool.map(pick, [(i, held) for i in range(len(suns))], chunksize=1))
                print("  blockers", int((held > 0).sum()), flush=True)
        for i in range(len(suns)):
            (WORK / f"pairs-{i}.npy").unlink()
        ids = np.flatnonzero(held > 1)
        print(f"rays {len(suns) * RAYS} blocked {blocked} by {len(ids)} triangles, lost {held[held == 1].sum() / blocked:.4f}", flush=True)
        np.savez(path, ids=ids, held=held[ids])
    with np.load(path) as f:
        return f["ids"], f["held"]

