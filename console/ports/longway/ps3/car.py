"""The car's meshes from bake/car.mjs, simplified, with what each vertex sees of the sky and of the sun baked in.

car(BAKED, name) gives {node: {kind: arrays}}; `python car.py BAKED` writes BAKED/car/NAME.npz for cook.py.
"""
import ctypes
import json
import os
import pathlib
import sys

import numpy as np

AZIMUTHS, HEIGHTS = 8, (0.5, 0.15)       # radians; from the car's front, clockwise from above
# Metres that a surface may be off. A Vita's screen is half as fine, and it draws a fifth of the triangles.
VITA = os.environ.get("CONSOLE") == "vita"
ERROR = {"cabin": 0.0024, "car": 0.0062, "other": 0.012, "flock": 0.011, "picture": 0.004} if VITA else {"cabin": 0.0009, "car": 0.0013, "other": 0.004, "flock": 0.003, "picture": 0.001}
rng = np.random.default_rng(5)


def load(path):
    meta, blob, at, parts = json.loads(path.with_suffix(".json").read_text()), path.with_suffix(".bin").read_bytes(), 0, []
    for p in meta["parts"]:
        r = dict(p)
        for k in ("at", "normal", "uv", "color", "finish", "index"):
            r[k] = np.frombuffer(blob, "<u4" if k == "index" else "<f4", p[k], at)
            at += p[k] * 4
        for k, n in (("at", 3), ("normal", 3), ("uv", 2), ("color", 3), ("finish", 3), ("index", 3)):
            r[k] = r[k].reshape(-1, n).copy()
        if r.get("mirrored"):
            r["index"] = r["index"][:, ::-1]
        parts.append(r)
    return meta, parts


def kind(p):
    if "mirror" in p:
        return f"mirror{p['mirror']}"
    if p["transparent"] and not p["path"].startswith("shell"):
        return "nothing"                                # the covers of the gauges, a twentieth of a reflection
    if p["path"] in ("shell_windows",):
        return "glass"
    if p["path"] == "shell_headlamp":
        return "lens"
    if p.get("picture"):
        return "picture:" + p["picture"]
    if "Basic" in p["type"] and p["node"].startswith("hand"):
        return "ink"
    return "solid"


# What metals mirror beside what their colour says: the emissive nodes of the game's finish.js.
SHINE = {"chrome": 0.84, "mirror": 0.9, "grilleSilver": 0.36, "steel": 0.36, "rim": 0.33, "disc": 0.065}


def finished(p):
    name = p["path"].rsplit("_", 1)[-1]
    if name in SHINE:
        p["color"] = p["color"] + SHINE[name]
    elif not p["path"] and p["finish"][:, 1].mean() > 0.9:                       # the rack's rails
        p["color"] = p["color"] + 0.62
    elif not p["path"] and p["finish"][:, 1].mean() > 0.8:                       # its brass
        p["color"] = p["color"] + np.array([0.522, 0.321, 0.117])
    if name == "ivory":
        # The game darkens it at its own, much finer vertices, by what is over them; here `fitted` does that.
        p["color"] = np.percentile(p["color"], 95, axis=0) * np.clip(p["normal"][:, 1:2] * 0.38 + 0.904, 0.51, 1.06) / 1.06
    if name in ("grille", "grilleSilver") and p["path"].startswith("shell"):
        # From where one stands the slats over the engine are one dusty plate (`oxidised` there).
        over = (p["at"][:, 2] > 1.44) & (np.abs(p["at"][:, 0]) < 0.41)
        share = 1.0 if name == "grille" else 0.6
        p["color"][over] = p["color"][over] * (1 - share) + 0.06 * share
        p["finish"][over, 1] *= 1 - share
        p["finish"][over, 0] = 0.8


def unit(v):
    return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-12)


def sphere(n):
    k = np.arange(n) + 0.5
    y, a = 1 - 2 * k / n, k * 2.399963
    r = np.sqrt(1 - y * y)
    return np.stack([np.cos(a) * r, y, np.sin(a) * r], 1)


class Scene:
    def __init__(self, triangles):
        import embreex.rtcore_scene as rtcs
        from embreex.mesh_construction import TriangleMesh
        self.scene = rtcs.EmbreeScene()
        self.mesh = TriangleMesh(self.scene, triangles.astype("f4"))

    def hit(self, origin, way, far=1e30):
        return self.scene.run(origin.astype("f4"), way.astype("f4"), np.full(len(origin), far, "f4"), query="INTERSECT")

    def open(self, origin, way, far=1e30):
        out = np.empty(len(origin), bool)
        for i in range(0, len(origin), 4_000_000):
            out[i:i + 4_000_000] = self.hit(origin[i:i + 4_000_000], way[i:i + 4_000_000], far) < 0
        return out


def simplify(p, error):
    import meshoptimizer as mo
    from meshoptimizer._loader import lib
    # The package leaves the types out, and past eight arguments that matters on ARM.
    size_t, pointer = ctypes.c_size_t, ctypes.c_void_p
    lib.meshopt_simplifyWithAttributes.argtypes = [pointer, pointer, size_t, pointer, size_t, size_t, pointer, size_t, pointer, size_t, pointer, size_t,
                                                   ctypes.c_float, ctypes.c_uint, pointer]
    lib.meshopt_simplifyWithAttributes.restype = size_t
    at, idx = np.ascontiguousarray(p["at"], "f4"), np.ascontiguousarray(p["index"].ravel(), "u4")
    extra = np.concatenate([p["normal"], np.sqrt(np.clip(p["color"], 0, 1)) * 0.6, p["finish"][:, :1] * 0.4], 1).astype("f4")
    size = float((at.max(0) - at.min(0)).max()) or 1
    out = np.empty_like(idx)
    count = mo.simplify_with_attributes(out, idx, at, extra, np.array([0.02 / 1] * 3 + [0.03] * 4, "f4") * 0.5, target_index_count=0,
                                        target_error=ctypes.c_float(error / size), options=8)
    return out[:count].reshape(-1, 3)


def seen(parts, matrices, eyes, count):
    """Which triangles any of the rays from the eyes hit; glass lets them through."""
    solid = [(i, p) for i, p in enumerate(parts) if kind(p) not in ("glass", "lens", "nothing")]
    tri, owner = [], []
    for i, p in solid:
        m = matrices[p["node"]]
        at = p["at"] @ m[:3, :3].T + m[:3, 3]
        tri.append(at[p["index"]])
        owner.append(np.stack([np.full(len(p["index"]), i), np.arange(len(p["index"]))], 1))
    scene, owner = Scene(np.concatenate(tri)), np.concatenate(owner)
    keep = np.zeros(len(owner), bool)
    for origin, way in eyes(count):
        h = scene.hit(origin, way)
        keep[h[h >= 0]] = True
    out = {}
    for i, p in solid:
        out[i] = keep[owner[:, 0] == i]
    return out


def outside(count):
    # From all around at the height of the lens and above, towards points in the car.
    for y in (0.5, 1.0, 1.8, 3.0, 6.0):
        for a in np.arange(0, 2 * np.pi, np.pi / 12):
            o = np.array([np.sin(a) * 8, y, np.cos(a) * 8])
            to = rng.uniform([-0.95, 0.0, -2.2], [0.95, 1.75, 2.2], (count, 3))
            yield np.broadcast_to(o, to.shape), unit(to - o)


def inside(count):
    # Where the driver's head goes, looking everywhere but far behind.
    for _ in range(40):
        o = np.array([-0.322, 1.126, 0.257]) + rng.uniform(-1, 1, 3) * [0.09, 0.05, 0.08]
        way = unit(rng.normal(size=(count, 3)))
        yield np.broadcast_to(o, way.shape), way


def light(car, at, n, ways, off=0.004):
    """How much of the sky, by the cosine, and of the sun from sixteen sides gets to these points."""
    o = at + n * off
    dots = n @ ways.T
    pick = dots > 0.05
    i, k = np.nonzero(pick)
    free = car.open(o[i], ways[k], 4.0)
    weight = np.bincount(i, dots[i, k] * free, len(at))
    ao = weight / np.maximum((dots * pick).sum(1), 1e-6)
    sun = np.zeros((len(at), 2 * AZIMUTHS))
    for h, height in enumerate(HEIGHTS):
        for a in range(AZIMUTHS):
            for da in (-0.13, 0, 0.13):
                b = (a / AZIMUTHS) * 2 * np.pi + da
                way = np.array([np.sin(b) * np.cos(height), np.sin(height), -np.cos(b) * np.cos(height)])
                sun[:, h * AZIMUTHS + a] += car.open(o, np.broadcast_to(way, o.shape), 6.0) / 3
    return ao, sun


def fitted(car, at, n, tri, ways, least, off):
    """The values at the corners whose blend over the triangles is nearest to the light there. What a corner itself
    gets says little: under a letter on the lid it is dark, and all the paint around would be."""
    import scipy.sparse as ss
    from scipy.sparse.linalg import splu
    # Corners at one place with one normal are one.
    _, one, same = np.unique(np.concatenate([np.rint(at * 5e3), np.rint(n * 20)], 1), axis=0, return_index=True, return_inverse=True)
    same = same.ravel()
    t, m = same[tri], len(one)
    area = np.linalg.norm(np.cross(at[tri[:, 1]] - at[tri[:, 0]], at[tri[:, 2]] - at[tri[:, 0]]), axis=1) / 2
    count = np.clip(np.ceil(area / 0.00004), least, 200).astype(int)
    which = np.repeat(np.arange(len(tri)), count)
    r = rng.uniform(size=(len(which), 2))
    r[r.sum(1) > 1] = 1 - r[r.sum(1) > 1]
    w = np.concatenate([1 - r.sum(1, keepdims=True), r], 1)
    p, q = (at[tri[which]] * w[..., None]).sum(1), unit((n[tri[which]] * w[..., None]).sum(1))
    value = np.concatenate([np.column_stack(light(car, p[i:i + 100000], q[i:i + 100000], ways[::3], off)) for i in range(0, len(p), 100000)])
    each = np.maximum(area[which] / count[which], 1e-10)
    A = ss.csr_matrix((w.ravel(), (np.repeat(np.arange(len(p)), 3), t[which].ravel())), (len(p), m))
    W = ss.diags(each)
    N = (A.T @ W @ A).tocsc()
    # Neighbours pull a little on each other, for corners that few points speak for.
    e = np.concatenate([t[:, [0, 1]], t[:, [1, 2]], t[:, [2, 0]]])
    pull = np.tile(area, 3) * 0.03 + 1e-9
    G = ss.csr_matrix((np.concatenate([pull, pull]), (np.concatenate([e[:, 0], e[:, 1]]), np.concatenate([e[:, 1], e[:, 0]]))), (m, m))
    L = ss.diags(np.asarray(G.sum(1)).ravel()) - G
    x = splu((N + L + ss.eye(m) * 1e-10).tocsc()).solve(np.asarray(A.T @ W @ value))
    x = np.clip(x, 0, 1)[same]
    return x[:, 0], x[:, 1:]


def bake(baked, name):
    meta, parts = load(baked / "car" / name)
    matrices = {k: np.array(v, "f8").reshape(4, 4).T for k, v in meta["nodes"].items()}
    cabin = name == "cabin"
    if name == "flock":
        # They stand at the side of a road somewhere: here each around the first one's feet.
        low = min((p["at"] @ matrices[p["node"]][:3, :3].T + matrices[p["node"]][:3, 3])[:, 1].min() for p in parts)
        middle = matrices["torso0"][:3, 3].copy()
        for m in matrices.values():
            m[:3, 3] -= [middle[0], low, middle[2]]
    parts = [p for p in parts if kind(p) != "nothing"]
    for p in parts:
        finished(p)
    vis = {} if name == "flock" else seen(parts, matrices, inside if cabin else outside, 400_000)
    before, after = 0, 0
    for i, p in enumerate(parts):
        before += len(p["index"])
        if i in vis:
            # Whole neighbourhoods stay: a triangle goes only if nothing at its corners was seen.
            touched = np.zeros(len(p["at"]), bool)
            touched[p["index"][vis[i]].ravel()] = True
            p["index"] = p["index"][touched[p["index"]].any(1)]
        if len(p["index"]):
            p["index"] = simplify(p, ERROR[name] if not p.get("picture") else ERROR["picture"])
        after += len(p["index"])
    print(name, before, "triangles,", after, "left")
    # The world the light is measured in: the simplified car on the ground.
    tri = [(p["at"] @ matrices[p["node"]][:3, :3].T + matrices[p["node"]][:3, 3])[p["index"]] for p in parts if kind(p) not in ("glass", "lens", "nothing") and len(p["index"])]
    ground = np.array([[[-9, 0, -9], [9, 0, 9], [9, 0, -9]], [[-9, 0, -9], [-9, 0, 9], [9, 0, 9]]], "f4")
    ground[..., 1] = -0.0
    car = Scene(np.concatenate(tri))
    ways = sphere(192)
    out = {}
    for p in parts:
        if not len(p["index"]):
            continue
        used, idx = np.unique(p["index"], return_inverse=True)
        m = matrices[p["node"]]
        at = p["at"][used] @ m[:3, :3].T + m[:3, 3]
        n = unit(p["normal"][used] @ np.linalg.inv(m[:3, :3]))
        ao, sun = fitted(car, at, n, idx.reshape(-1, 3), ways, 6 if len(idx) > 3000 else 24,
                         0.016 if p["finish"][:, 2].mean() > 0.5 else 0.004)        # over the letters on the paint
        group = out.setdefault((p["node"], kind(p)), [])
        group.append(dict(at=p["at"][used], normal=unit(p["normal"][used]), uv=p["uv"][used], color=p["color"][used], finish=p["finish"][used],
                          ao=ao, sun=sun, index=idx.reshape(-1, 3), shift=np.array(p.get("shift", [1, 1, 0, 0]))))
    result = {"nodes": json.dumps(meta["nodes"])}
    for (node, k), group in out.items():
        base, idx = 0, []
        for g in group:
            idx.append(g["index"] + base)
            base += len(g["at"])
            g["uv"] = g["uv"] * g["shift"][:2] + g["shift"][2:]
        key = f"{node}/{k}/"
        for f in ("at", "normal", "uv", "color", "finish", "ao", "sun"):
            result[key + f] = np.concatenate([g[f] for g in group]).astype("f4")
        result[key + "index"] = np.concatenate(idx).astype("u4")
        print("  ", key, base, "vertices", sum(map(len, idx)), "triangles")
    if name == "car":
        result["shadow"] = shadow(car)
    np.savez_compressed(baked / "car" / f"{name}{'.vita' if VITA else ''}.npz", **result)


def shadow(car, n=256, slices=64, size=5.0):
    """What the car keeps from the ground around it: from the sun at 0.5 radians by azimuth, and in one more slice from the sky."""
    x = (np.arange(n) + 0.5) / n * 2 * size - size
    at = np.stack(np.meshgrid(x, [0.004], x, indexing="ij"), -1)[:, 0].transpose(1, 0, 2).reshape(-1, 3)     # rows are z
    out = np.zeros((slices + 1, n, n), "f4")
    for s in range(slices):
        for j in range(8):
            a, h = (s + rng.uniform(-0.15, 0.15)) / slices * 2 * np.pi, 0.5 + rng.uniform(-0.012, 0.012)
            o = at + rng.uniform(-size / n, size / n, at.shape) * [1, 0, 1]
            way = np.array([np.sin(a) * np.cos(h), np.sin(h), -np.cos(a) * np.cos(h)])
            out[s] += car.open(o, np.broadcast_to(way, o.shape)).reshape(n, n) / 8
    ways = sphere(400)
    ways = ways[ways[:, 1] > 0.03]
    for w in ways:
        out[slices] += car.open(at, np.broadcast_to(w, at.shape)).reshape(n, n) * w[1]
    out[slices] /= ways[:, 1].sum()
    return out


if __name__ == "__main__":
    for which in sys.argv[2:] or ("car", "cabin"):
        bake(pathlib.Path(sys.argv[1]), which)
