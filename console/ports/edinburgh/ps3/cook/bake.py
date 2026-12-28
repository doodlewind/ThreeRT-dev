"""Light that does not move, for every vertex of the visible street.

Six quantities per vertex, each a plain ratio the shader multiplies by the
colour of its source: sky seen directly or off a first surface, two sun
positions, the street circuit and the one manual lamp after a bounce, and how
much of each lamp's opening the vertex sees. Direct sun is left to the shadow
maps, direct lamps to the pixel shader.
"""
import hashlib
import inspect
import multiprocessing as mp
import sys
import time
from pathlib import Path

import numpy as np
from scipy.spatial import KDTree

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "vita/cook"))
from city import CACHE, City  # noqa: E402

GOLDEN = np.pi * (3 - np.sqrt(5))
WORK = CACHE / "ps3"
RAYS = 128
TOUCH = 0.05


def sphere(n):
    """Directions of one hemisphere. Folded onto a normal they cover it evenly."""
    k = np.arange(n)
    z = (k + 0.5) / n
    r = np.sqrt(1 - z * z)
    return np.column_stack([r * np.cos(k * GOLDEN), r * np.sin(k * GOLDEN), z]).astype("f4")


def run(scene, origin, direction, query=None):
    direction = np.ascontiguousarray(np.broadcast_to(direction, origin.shape), dtype="f4")
    origin = np.ascontiguousarray(origin, dtype="f4")
    return scene.run(origin, direction, query=query) if query else scene.run(origin, direction)


def clear(scene, p, target, slack):
    """1 where nothing stands between p and target, short of `slack` metres."""
    d = target - p
    length = np.linalg.norm(d, axis=1)
    d /= np.maximum(length, 1e-3)[:, None]
    return run(scene, p + d * 0.01, d, "DISTANCE") > length - slack - 0.01


def sides(where, city):
    """How many survey rays saw the front and the back of each triangle, and
    the shortest distance it was seen from. A few of the places are inside a
    bollard or a trunk: a back that close does not count."""
    path = where / "sides2.npz"
    if not path.exists():
        rays = np.zeros((2, len(city.pos)), "i8")
        nearest = np.full(len(city.pos), 1e4, "f4")
        for i, eye in enumerate(np.load(where / "sites.npy")[:, :3].astype("f4")):
            ids, many, front = np.load(where / f"{i}.npy")
            # To its closest corner: a slab under the feet is not half a slab away.
            away = np.linalg.norm(city.pos[ids] - eye, axis=2).min(1)
            keep = (front > 0) | (away > 0.7)
            ids, many, front, away = ids[keep], many[keep], front[keep], away[keep]
            rays[1 - front, ids] += many
            nearest[ids] = np.minimum(nearest[ids], away)
        np.savez(path, front=rays[0], back=rays[1], nearest=nearest)
    with np.load(path) as f:
        return f["front"], f["back"], f["nearest"]


def slips(where, city, front, back, nearest, reach=14.0, looks=20):
    """Adds what fell between the survey's rays: the letters of a sign are cut
    into triangles of a millimetre. Each small one nobody hit looks for the
    places around it itself."""
    p = city.pos
    area = np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1) / 2
    eyes = np.load(where / "sites.npy")[:, :3].astype("f4")
    ids = np.flatnonzero((front + back == 0) & (area < 0.0025) & (area > 1e-8))
    away, near = KDTree(eyes).query(city.center[ids], k=160, distance_upper_bound=reach, workers=-1)
    ids, near, many = ids[away[:, 0] < reach], near[away[:, 0] < reach], (away < reach).sum(1)[away[:, 0] < reach]
    rng, scene = np.random.default_rng(7), city.scene()
    front, back, nearest, before = front.copy(), back.copy(), nearest.copy(), len(ids)
    hits, least = np.zeros((2, len(ids)), "i8"), np.full(len(ids), 1e4, "f4")
    for _ in range(looks):
        eye = eyes[near[np.arange(len(ids)), rng.integers(0, many)]]
        way = eye - city.center[ids]
        far = np.linalg.norm(way, axis=1)
        side = np.where(np.einsum("ij,ij->i", way, city.face[ids]) > 0, 1, -1)
        slant = abs(np.einsum("ij,ij->i", way, city.face[ids])) / far
        start = (city.center[ids] + city.face[ids] * side[:, None] * 0.0007).astype("f4")
        way = ((eye - start) / far[:, None]).astype("f4")
        clear = (scene.run(start, way, query="DISTANCE") > far - 0.01) & (slant > 0.1)
        hits[0] += clear & (side > 0)
        hits[1] += clear & (side < 0)
        least = np.where(clear, np.minimum(least, far), least)
    hits[hits < 2] = 0
    front[ids], back[ids] = hits
    some = hits.any(0)
    nearest[ids[some]] = least[some]
    print("small ones the survey missed", int(some.sum()), "of", before, flush=True)
    return front, back, nearest


# Everything below runs in worker processes that share arrays through files.
state = {}


def begin():
    city = City()
    state.update(city=city, all=city.scene(), solid=city.scene(~city.mask("lamp", "fabric")),
                 solid_ids=np.flatnonzero(~city.mask("lamp", "fabric")))


def fall(lamp, d2):
    return (1 - (d2 / lamp["range"] ** 2) ** 2).clip(0, 1) ** 2 * lamp["cd"] / np.maximum(d2, 0.02)


def face_light(span):
    """Light leaving both sides of each surface: sky, two suns, two circuits."""
    city = state["city"]
    sl = slice(*span)
    p, n = city.center[sl], city.face[sl]
    out = np.zeros((len(p), 2, 5), "f4")
    dirs = sphere(24)
    for d in dirs:
        for sign in (1, -1):
            c = (n @ d) * sign
            miss = run(state["all"], p + d * sign * 0.003, d * sign) < 0
            out[np.arange(len(p)), (c < 0).astype(int), 0] += 2 * abs(c) * miss / len(dirs)
    # Both signs of a direction land on opposite sides, so each side has had one full hemisphere.
    for k, sun in enumerate(np.asarray(city.survey["suns"], "f4")):
        c = n @ sun
        lit = abs(c) * (run(state["all"], p + sun * 0.003, sun) < 0)
        out[np.arange(len(p)), (c < 0).astype(int), 1 + k] = lit
    for lamp in city.survey["lights"]:
        at = np.asarray(lamp["at"], "f4")
        d = at - p
        d2 = (d * d).sum(1)
        ids = np.flatnonzero(d2 < lamp["range"] ** 2)
        if not len(ids):
            continue
        c = (n[ids] * d[ids]).sum(1) / np.sqrt(d2[ids])
        e = fall(lamp, d2[ids]) * abs(c) * clear(state["solid"], p[ids], at - [0, 0, 0.1], 0.4) / np.pi
        out[ids, (c < 0).astype(int), 4 if lamp["bank"] < 0 else 3] += e
    albedo = city.rgb[sl].mean(1) @ np.array([0.27, 0.6, 0.13], "f4")
    out *= albedo.clip(0, 0.9)[:, None, None]
    # Lit windows and shop fronts belong to the street circuit.
    out[:, :, 3] += (city.emission[sl] * albedo.clip(0, 1))[:, None] * 0.9
    return out


def gather(job):
    """Sum what a vertex sees over its hemisphere, and its view of every lamp.
    The last column is how much of the hemisphere ends within TOUCH."""
    start, stop = job
    p = np.load(WORK / "points.npy", mmap_mode="r")[start:stop]
    n = np.load(WORK / "normals.npy", mmap_mode="r")[start:stop]
    leaving = np.load(WORK / "leaving.npy", mmap_mode="r")
    city = state["city"]
    out = np.zeros((len(p), 6), "f4")
    dirs = sphere(RAYS)
    for d in dirs:
        c = n @ d
        way = np.where(c < 0, -1, 1).astype("f4")[:, None] * d
        found = state["all"].run(np.ascontiguousarray(p + way * 0.004, "f4"), np.ascontiguousarray(way, "f4"), output=1)
        hit = found["primID"].astype("i4")
        weight = 2 * abs(c) / RAYS
        sky = hit < 0
        out[sky, 0] += weight[sky]
        ids = np.flatnonzero(~sky)
        k = hit[ids]
        back = np.einsum("ij,ij->i", city.face[k], way[ids]) > 0
        out[ids, :5] += leaving[k, back.astype(int)] * weight[ids, None]
        out[ids, 5] += weight[ids] * (found["tfar"][ids] < TOUCH)
    lamps = np.zeros((len(p), len(city.survey["lights"])), "u1")
    for i, lamp in enumerate(city.survey["lights"]):
        at = np.asarray(lamp["at"], "f4")
        d = at - p
        ids = np.flatnonzero(((d * d).sum(1) < lamp["range"] ** 2) & ((d * n).sum(1) > 0))
        seen = np.zeros(len(ids), "f4")
        for off in ((0, 0, -0.08), (0.13, 0.08, -0.23), (-0.14, 0.07, -0.24), (0, -0.16, -0.22)):
            seen += 0.25 * clear(state["solid"], p[ids] + n[ids] * 0.006, at + np.asarray(off, "f4"), 0.42)
        lamps[ids, i] = np.rint(seen * 255)
    return out, lamps


def spans(n, size):
    return [(i, min(n, i + size)) for i in range(0, n, size)]


def solve(points, normals, workers=8):
    """points, normals: one row a vertex. Returns light [n, 6] and lamps [n, 16]."""
    WORK.mkdir(exist_ok=True)
    # Only what decides the numbers takes part in the names of the caches.
    source = "".join(inspect.getsource(f) for f in (sphere, run, clear, fall, face_light, gather)).encode() + bytes([RAYS])
    key = hashlib.sha256(source + points.tobytes() + normals.tobytes()).hexdigest()[:16]
    path = WORK / f"light-{key}.npz"
    if not path.exists():
        began = time.monotonic()
        np.save(WORK / "points.npy", points.astype("f4"))
        np.save(WORK / "normals.npy", normals.astype("f4"))
        faces = WORK / f"leaving-{hashlib.sha256(source).hexdigest()[:16]}.npy"
        with mp.get_context("spawn").Pool(workers, begin) as pool:
            if not faces.exists():
                count = len(City().pos)
                parts = pool.map(face_light, spans(count, 60000), chunksize=1)
                np.save(faces, np.concatenate(parts))
                print("surfaces", round(time.monotonic() - began), "s", flush=True)
            (WORK / "leaving.npy").unlink(missing_ok=True)
            (WORK / "leaving.npy").symlink_to(faces.name)
            rows = pool.map(gather, spans(len(points), 20000), chunksize=1)
            print("vertices", round(time.monotonic() - began), "s", flush=True)
        np.savez(path, light=np.concatenate([r[0] for r in rows]), lamps=np.concatenate([r[1] for r in rows]))
        print("baked", len(points), "vertices", round(time.monotonic() - began), "s", flush=True)
    with np.load(path) as f:
        return f["light"], f["lamps"]


def surfaces(tri, points, normals, corner, workers=8):
    """Light and lamps of the corners. One that lies inside a neighbouring
    stone would be black and darken its whole face, so it takes the light
    of the nearest places on its triangles that are out in the open."""
    light, lamps = solve(points, normals, workers)
    bad = light[:, 5] > 0.3
    face, k = np.nonzero(bad[corner])
    who = corner[face, k]
    p, n = tri["pos"][face, k], normals[who]
    to = tri["pos"][face].mean(1) - p
    total = np.zeros((len(points), 5 + lamps.shape[1]))
    weight = np.zeros(len(points))
    pulls = (0.15, 0.4, 0.8)
    l, m = solve(np.concatenate([p + to * f for f in pulls]), np.tile(n, (len(pulls), 1)), workers)
    for i, f in enumerate(pulls):
        part = slice(i * len(p), (i + 1) * len(p))
        w = (1 - l[part, 5]).clip(0, 1) ** 4 * (1 - f) + 1e-6
        weight += np.bincount(who, w, len(points))
        for c, v in enumerate(np.column_stack([l[part, :5], m[part]]).T):
            total[:, c] += np.bincount(who, w * v, len(points))
    total[bad] /= weight[bad, None]
    # What is still inside after that copies its neighbours facing the same way.
    lost = bad & (weight < 0.02)
    good = ~bad
    tree = KDTree(np.column_stack([points[good], normals[good] * 0.5]))
    _, near = tree.query(np.column_stack([points[lost], normals[lost] * 0.5]), k=4, workers=workers)
    all = np.column_stack([light[:, :5], lamps]).astype("f8")
    total[lost] = all[good][near].mean(1)
    print("corners inside stones", int(bad.sum()), "of", len(points), "copied", int(lost.sum()), flush=True)
    light[bad, :5], lamps[bad] = total[bad, :5], np.rint(total[bad, 5:]).astype("u1")
    return light[:, :5], lamps
