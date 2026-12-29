"""The meshes of the bodies (surfaces.mjs), simplified for one console, with what each vertex sees of the sky and of the sun
baked in: bodies.py DATA NAME writes DATA/bodies/NAME.npz for scene.py.
"""
import ctypes
import json
import pathlib
import sys

import numpy as np

AZIMUTHS = 8                             # from the body's front, clockwise from above
rng = np.random.default_rng(5)
FACTS = json.loads((pathlib.Path(sys.argv[1]) / "facts.json").read_text())
HEIGHTS = FACTS["sun"]                   # of the sun, in radians


def load(path):
    meta, blob, at, parts = json.loads(path.with_suffix(".json").read_text()), path.with_suffix(".bin").read_bytes(), 0, []
    for p in meta["parts"]:
        r = dict(p)
        for k in ("at", "normal", "uv", "color", "finish", "index"):
            r[k] = np.frombuffer(blob, "<u4" if k == "index" else "<f4", p[k], at)
            at += p[k] * 4
        for k, n in (("at", 3), ("normal", 3), ("uv", 2), ("color", 3), ("finish", 3), ("index", 3)):
            r[k] = r[k].reshape(-1, n).copy()
        parts.append(r)
    return meta, parts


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


CLEAR = "glass", "lens"


def seen(parts, matrices, eyes, count):
    """Which triangles any of the rays from the eyes hit; glass lets them through."""
    solid = [(i, p) for i, p in enumerate(parts) if p["kind"] not in CLEAR]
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


def outside(low, high):
    """From all around at the height of the lens and above, towards points in the body."""
    def eyes(count):
        for y in (0.5, 1.0, 1.8, 3.0, 6.0):
            for a in np.arange(0, 2 * np.pi, np.pi / 12):
                o = np.array([np.sin(a) * 8, y, np.cos(a) * 8])
                to = rng.uniform(low, high, (count, 3))
                yield np.broadcast_to(o, to.shape), unit(to - o)
    return eyes


def inside(at, room):
    """Where a head goes, looking everywhere."""
    def eyes(count):
        for _ in range(40):
            o = np.array(at) + rng.uniform(-1, 1, 3) * room
            way = unit(rng.normal(size=(count, 3)))
            yield np.broadcast_to(o, way.shape), way
    return eyes


def light(scene, at, n, ways, off=0.004):
    """How much of the sky, by the cosine, and of the sun from sixteen sides gets to these points."""
    o = at + n * off
    dots = n @ ways.T
    pick = dots > 0.05
    i, k = np.nonzero(pick)
    free = scene.open(o[i], ways[k], 4.0)
    weight = np.bincount(i, dots[i, k] * free, len(at))
    ao = weight / np.maximum((dots * pick).sum(1), 1e-6)
    sun = np.zeros((len(at), 2 * AZIMUTHS))
    for h, height in enumerate(HEIGHTS):
        for a in range(AZIMUTHS):
            for da in (-0.13, 0, 0.13):
                b = (a / AZIMUTHS) * 2 * np.pi + da
                way = np.array([np.sin(b) * np.cos(height), np.sin(height), -np.cos(b) * np.cos(height)])
                sun[:, h * AZIMUTHS + a] += scene.open(o, np.broadcast_to(way, o.shape), 6.0) / 3
    return ao, sun


def fitted(scene, at, n, tri, ways, least, off):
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
    value = np.concatenate([np.column_stack(light(scene, p[i:i + 100000], q[i:i + 100000], ways[::3], off)) for i in range(0, len(p), 100000)])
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


def bake(data, name):
    meta, parts = load(data / "bodies" / name)
    matrices = {k: np.array(v, "f8").reshape(4, 4).T for k, v in meta["nodes"].items()}
    body = FACTS["bodies"][name]
    placed = lambda p: p["at"] @ matrices[p["node"]][:3, :3].T + matrices[p["node"]][:3, 3]
    if "stands" in body:
        # They stand somewhere: here each around the first one's feet.
        low, middle = min(placed(p)[:, 1].min() for p in parts), matrices[body["stands"]][:3, 3].copy()
        for m in matrices.values():
            m[:3, 3] -= [middle[0], low, middle[2]]
    vis = {}
    if not body.get("whole"):
        every = np.concatenate([placed(p) for p in parts])
        vis = seen(parts, matrices, inside(**body["inside"]) if "inside" in body else outside(every.min(0), every.max(0)), 400_000)
    before, after = 0, 0
    for i, p in enumerate(parts):
        before += len(p["index"])
        if i in vis:
            # Whole neighbourhoods stay: a triangle goes only if nothing at its corners was seen.
            touched = np.zeros(len(p["at"]), bool)
            touched[p["index"][vis[i]].ravel()] = True
            p["index"] = p["index"][touched[p["index"]].any(1)]
        if len(p["index"]):
            p["index"] = simplify(p, FACTS["off"] * (FACTS["pictures"] if p.get("picture") else body["apart"]))
        after += len(p["index"])
    print(name, before, "triangles,", after, "left")
    # The world the light is measured in: the simplified body.
    tri = [(p["at"] @ matrices[p["node"]][:3, :3].T + matrices[p["node"]][:3, 3])[p["index"]] for p in parts if p["kind"] not in CLEAR and len(p["index"])]
    scene = Scene(np.concatenate(tri))
    ways = sphere(192)
    out = {}
    for p in parts:
        if not len(p["index"]):
            continue
        used, idx = np.unique(p["index"], return_inverse=True)
        m = matrices[p["node"]]
        at = p["at"][used] @ m[:3, :3].T + m[:3, 3]
        n = unit(p["normal"][used] @ np.linalg.inv(m[:3, :3]))
        ao, sun = fitted(scene, at, n, idx.reshape(-1, 3), ways, 6 if len(idx) > 3000 else 24,
                         0.016 if p["finish"][:, 2].mean() > 0.5 else 0.004)        # over the letters on the paint
        group = out.setdefault((p["node"], p["kind"]), [])
        group.append(dict(at=p["at"][used], normal=unit(p["normal"][used]), uv=p["uv"][used], color=p["color"][used], finish=p["finish"][used],
                          ao=ao, sun=sun, index=idx.reshape(-1, 3), shift=np.array(p.get("shift", [1, 1, 0, 0]))))
    result = {"nodes": json.dumps(meta["nodes"])}
    for (node, k), group in out.items():
        base, idx = 0, []
        for g in group:
            idx.append(g["index"] + base)
            base += len(g["at"])
            g["uv"] = g["uv"] * g["shift"][:2] + g["shift"][2:]
        key = f"{node}|{k}|"
        for f in ("at", "normal", "uv", "color", "finish", "ao", "sun"):
            result[key + f] = np.concatenate([g[f] for g in group]).astype("f4")
        result[key + "index"] = np.concatenate(idx).astype("u4")
        print("  ", key, base, "vertices", sum(map(len, idx)), "triangles")
    if body.get("shadow"):
        result["shadow"] = shadow(scene)
    np.savez_compressed(data / "bodies" / f"{name}.npz", **result)


def shadow(scene, n=256, slices=64, size=5.0):
    """What a body keeps from the ground around it: from the high sun by azimuth, and in one more slice from the sky."""
    x = (np.arange(n) + 0.5) / n * 2 * size - size
    at = np.stack(np.meshgrid(x, [0.004], x, indexing="ij"), -1)[:, 0].transpose(1, 0, 2).reshape(-1, 3)     # rows are z
    out = np.zeros((slices + 1, n, n), "f4")
    for s in range(slices):
        for j in range(8):
            a, h = (s + rng.uniform(-0.15, 0.15)) / slices * 2 * np.pi, FACTS["sun"][0] + rng.uniform(-0.012, 0.012)
            o = at + rng.uniform(-size / n, size / n, at.shape) * [1, 0, 1]
            way = np.array([np.sin(a) * np.cos(h), np.sin(h), -np.cos(a) * np.cos(h)])
            out[s] += scene.open(o, np.broadcast_to(way, o.shape)).reshape(n, n) / 8
    ways = sphere(400)
    ways = ways[ways[:, 1] > 0.03]
    for w in ways:
        out[slices] += scene.open(at, np.broadcast_to(w, at.shape)).reshape(n, n) * w[1]
    out[slices] /= ways[:, 1].sum()
    return out


bake(pathlib.Path(sys.argv[1]), sys.argv[2])
