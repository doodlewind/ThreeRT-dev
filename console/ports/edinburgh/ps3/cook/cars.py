"""The two cars: fewer triangles, and what their own bodies hide from them.

A reflection follows the normal, so the shape is reduced to where normals stay
within a degree or two of the original's. Occlusion comes from rays: each vertex
learns how much of the light around it the car leaves, and a patch of ground
learns the same about the street below.
"""
import ctypes
import json

import meshoptimizer as mo
import numpy as np

import scenepack as sp
from bake import run, sphere
from city import OUT

STRIDE = 28
LAYOUT = [(0, 0, 4, "s16"), (2, 8, 1, "cmp"), (5, 12, 4, "s16"), (4, 20, 4, "u8n"), (3, 24, 4, "u8n")]
UNIT = 8192
MIDDLE = (0, 0, 0.78)          # of a car: what it mirrors is seen from there
# Lists for a car nearer than 8, 16 and 32 metres and for all beyond. A finish
# may move this far, in metres; a normal that turns by 1 counts as WEIGHT of them.
ERRORS = (0.0032, 0.012, 0.035, 0.09)
SLACK = dict(trim=3.5, gloss=2.5, stop=3, caliper=8, rotor=8, insert=6, rim=4, rubber=5, driver=10, reflector=2, window=2, roof=1.5, ruby=3, lens=3)
WEIGHT = dict(rubber=0.12, driver=0.2)
EXACT = {"plates", "ink", "badge", "projector", "tail"}
SPAN = (3.1, 1.75)                       # half of the patch of ground, metres
GRID = (48, 28)


def reduce(idx, pos, extra, weight, error):
    out, n = np.zeros(len(idx), "u4"), ctypes.c_size_t
    scale = max(float(mo.simplify_scale(pos)), 1e-6)
    weights = np.array([weight] * 3 + [weight * 0.3], "f4") / scale
    count = mo.simplify_with_attributes(out, idx, pos, extra, weights.astype("f4"), n(len(idx)), n(len(pos)), n(12), n(16), n(4), None, n(0),
                                        ctypes.c_float(error), ctypes.c_uint(mo.SIMPLIFY_ERROR_ABSOLUTE | mo.SIMPLIFY_PRUNE))
    return out[:count].copy()


def welded(pos, normal, extra, idx):
    """The same mesh with one normal at every place. Creased metal keeps a
    vertex for each face, and those hold each other in place."""
    _, first, same = np.unique(np.rint(pos * 20000).astype("i4"), axis=0, return_index=True, return_inverse=True)
    n = np.zeros((len(first), 3))
    np.add.at(n, same.ravel(), normal)
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-6)
    return pos[first], n.astype("f4"), np.column_stack([n, extra[first, 3]]).astype("f4"), first, same.ravel()[idx].astype("u4")


def shown(scene, p, idx, slack):
    """Triangles that some place around or above the car can see."""
    t = p[idx.reshape(-1, 3)]
    face = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    face /= np.maximum(np.linalg.norm(face, axis=1, keepdims=True), 1e-12)
    seen = np.zeros(len(t), bool)
    ways = ball(150)
    ways = ways[ways[:, 2] > -0.12]
    for a, b in ((1 / 3, 1 / 3), (0.08, 0.08), (0.84, 0.08), (0.08, 0.84)):
        at = t[:, 0] * (1 - a - b) + t[:, 1] * a + t[:, 2] * b + face * slack
        for d in ways:
            left = np.flatnonzero(~seen & (face @ d > 0.02))
            if len(left):
                seen[left] = run(scene, at[left], d[None]) < 0
    return idx.reshape(-1, 3)[seen].ravel()


def folded(n, directions):
    """`directions` of one hemisphere turned to each normal, evenly by cosine."""
    d = directions + n
    return d / np.maximum(np.linalg.norm(d, axis=1, keepdims=True), 1e-6)


def ball(count):
    k = np.arange(count) + 0.5
    z = 1 - 2 * k / count
    r = np.sqrt(1 - z * z)
    a = k * np.pi * (3 - np.sqrt(5))
    return np.column_stack([r * np.cos(a), r * np.sin(a), z]).astype("f4")


def ground(scene):
    """How much of the sky's light reaches the street around and under a car."""
    x, y = (np.linspace(-s, s, n + 1) for s, n in zip(SPAN, GRID))
    p = np.stack([*np.meshgrid(x, y), np.full((GRID[1] + 1, GRID[0] + 1), 0.004)], -1).reshape(-1, 3).astype("f4")
    up, open_ = np.array([[0, 0, 1]], "f4"), np.zeros(len(p))
    ways = ball(256)
    for d in ways:
        open_ += run(scene, p, folded(up, d[None])) < 0
    return (open_ / len(ways)).reshape(GRID[1] + 1, GRID[0] + 1)


def around(scene, floor, p, n, rays=160):
    """Share of the light around a point that its car lets through."""
    seen = np.zeros(len(p))
    for d in ball(rays):
        way = folded(n, d[None])
        start = p + n * 0.006 + way * 0.004
        free = (run(scene, start, way) < 0).astype("f8")
        down = way[:, 2] < -1e-3
        at = start[:, :2] - way[:, :2] * (start[:, 2] / np.where(down, way[:, 2], -1))[:, None]
        cell = np.rint((at / SPAN + 1) / 2 * GRID).astype(int)
        on = down & ((cell >= 0) & (cell <= GRID)).all(1)
        free[on] *= floor[cell[on, 1], cell[on, 0]]
        seen += free
    return seen / rays


def build(pack, paint, glass, contact):
    """paint, glass, contact: materials. Makes the models red, white and under."""
    raw = (OUT / "cook/cars.bin").read_bytes()
    cars = json.loads((OUT / "cook/cars.json").read_text())
    get = lambda e, t="<f4": np.frombuffer(raw, t, e[1], e[0])
    floor = None
    for label, meshes in zip(("red", "white"), cars):
        import embreex.rtcore_scene as rs
        from embreex.mesh_construction import TriangleMesh

        solid = np.concatenate([get(m["points"]).reshape(-1, 3)[get(m["index"], "<u4")].reshape(-1, 3, 3) for m in meshes if m["opacity"] == 1])
        scene = rs.EmbreeScene()
        TriangleMesh(scene, solid.astype("f4"))
        if floor is None:
            floor = ground(scene)
        first, total = len(pack.parts), []
        for clear in (False, True):
            verts, lists, base = [], [[] for _ in ERRORS], 0
            for m in meshes:
                if (m["opacity"] < 1) != clear:
                    continue
                pos, normal = (get(m[k]).reshape(-1, 3) for k in ("points", "normals"))
                color, glow, idx = get(m["colors"]).reshape(-1, 3), get(m["glow"]), get(m["index"], "<u4")
                kind = "driver" if m["driver"] else m["name"]
                extra = np.column_stack([normal, color.max(1)]).astype("f4")
                chosen, count = [], len(pos)
                if kind in ("rim", "insert"):
                    p, n, e, first_, i = welded(pos, normal, extra, idx)
                    pos, normal, extra = np.concatenate([pos, p]), np.concatenate([normal, n]), np.concatenate([extra, e])
                    color, glow = np.concatenate([color, color[first_]]), np.concatenate([glow, glow[first_]])
                for error in ERRORS:
                    loose = min(error * SLACK.get(kind, 1), 0.3)
                    if kind in EXACT:
                        some = idx if error < 0.03 or kind not in ("ink", "badge") else idx[:0]
                    elif kind == "driver" and error == ERRORS[-1]:
                        some = idx[:0]
                    elif len(pos) > count and (error > ERRORS[0] or kind == "insert"):
                        some = reduce(i, pos[count:], extra[count:], 0.25, loose) + count
                    else:
                        some = reduce(idx, pos[:count], extra[:count], WEIGHT.get(kind, 1.0), loose)
                    if not m["hub"] and not clear and kind not in EXACT and len(some):
                        some = shown(scene, pos, some, 0.004 + min(loose, 0.03))
                    chosen.append(some)
                used, back = np.unique(np.concatenate(chosen), return_inverse=True)
                for k, some in enumerate(np.split(back, np.cumsum([len(c) for c in chosen])[:-1])):
                    lists[k].append(some + base)
                base += len(used)
                p, n = pos[used], normal[used]
                v = np.zeros(len(used), [("p", ">i2", 4), ("n", ">u4"), ("d", ">i2", 4), ("s", "u1", 4), ("c", "u1", 4)])
                v["p"][:, :3], v["p"][:, 3] = np.rint((p - MIDDLE) * UNIT), np.rint(glow[used] * 1000)
                v["n"] = sp.cmp_normals(n)
                if m["hub"]:
                    # Any side of a wheel comes to the top.
                    hub = np.array(m["hub"], "f4")
                    v["d"][:, :3] = np.rint((p - hub) * UNIT)
                    open_ = 0
                    for a in np.arange(6) * np.pi / 3:
                        c, s = np.cos(a), np.sin(a)
                        turn = np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]], "f4")
                        q = (p - hub) @ turn.T + hub
                        open_ = open_ + around(scene, floor, q.astype("f4"), (n @ turn.T).astype("f4"), 48) / 6
                else:
                    open_ = around(scene, floor, p, n)
                v["s"] = np.rint(np.array([m["rough"], m["lamp"] / 3, m["metal"], m["coat"]]) * 255)
                v["c"][:, :3] = np.rint(np.sqrt(np.clip(color[used], 0, 1)) * 255)
                v["c"][:, 3] = np.rint(255 * (m["opacity"] if clear else open_))
                verts.append(v)
            v = np.concatenate(verts).astype(verts[0].dtype)       # joined, they come in this machine's order
            assert len(v) < 65536
            half = (abs(v["p"][:, :3].astype(int)) + abs(v["d"][:, :3].astype(int))).max(0) / UNIT
            at = pack.add_vertices(v.tobytes())
            runs = []
            for some in lists:
                idx = mo_order(np.concatenate(some), len(v))
                runs.append((pack.add_indices(idx), len(idx)))
            total.append((len(v), [r[1] // 3 for r in runs]))
            serves = [runs[k] for k in (0, 0, 1, 2, 3, 3, 3, 3)]
            pack.part(MIDDLE, 1 / UNIT, half, glass if clear else paint[0], at, serves)
            if not clear:
                shade = (at, half, runs[2])
        pack.part(MIDDLE, 1 / UNIT, shade[1], paint[1], shade[0], [shade[2]])
        pack.model(label, first, 3, 2.95)
        print(label, "car", total, flush=True)

    # The street below, over a square of two by two that the app scales to SPAN.
    x, y = (np.linspace(-1, 1, n + 1) for n in GRID)
    raw = np.zeros((floor.size, 4), ">i2")
    raw[:, 0], raw[:, 1] = (np.rint(a.ravel() * 32000) for a in np.meshgrid(x, y))
    # The shader smooths and the picture is display colour: undo the one, meet the other.
    dark = 1 - np.clip(floor / 0.97, 0, 1) ** 0.45
    dark[[0, -1]] = dark[:, [0, -1]] = 0
    steps = np.linspace(0, 1, 513)
    raw[:, 3] = np.rint(np.interp(dark.ravel(), steps * steps * (3 - 2 * steps), steps) * 32000)
    j, i = np.mgrid[:GRID[1], :GRID[0]].reshape(2, -1)
    a = j * (GRID[0] + 1) + i
    idx = np.stack([a, a + 1, a + GRID[0] + 2, a, a + GRID[0] + 2, a + GRID[0] + 1], 1)
    idx = idx[(raw[idx, 3] > 300).any(1)]
    first = pack.part((0, 0, 0), 1 / 32000, (1, 1, 1), contact, pack.add_vertices(raw.tobytes()), [(pack.add_indices(idx), idx.size)] * 5 + [(0, 0)] * 3)
    pack.model("under", first, 1, 1.5)


def mo_order(idx, count):
    """Triangles in an order the vertex cache likes."""
    idx, out = np.ascontiguousarray(idx, "u4"), np.zeros(len(idx), "u4")
    if len(idx):
        mo.optimize_vertex_cache(out, idx, len(idx), count)
    return out
