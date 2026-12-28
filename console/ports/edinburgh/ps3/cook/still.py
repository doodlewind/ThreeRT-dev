"""The street from the file that every device shares (tools/prepare.ts of the walk).

ThreeRT's tool turns its runs into parts and lets the renderer choose among them.
Here is what only Edinburgh knows: which programs draw which of its surfaces, and
how their vertices are written.
"""
import meshoptimizer as mo
import numpy as np
from scipy.spatial import KDTree

import bake
import prepared
import scenepack as sp
import shade
import survey

SUN, LAMP, GLOW = 0.5, 6.25, 12.0
STRIDE = 28
# Place, normal, the map's coordinates, colour and glow, light and lamps.
LAYOUT = [(0, 0, 4, "s16"), (2, 8, 1, "cmp"), (8, 12, 2, "s16"), (3, 16, 4, "u8n"), (4, 20, 4, "u8n"), (5, 24, 4, "u8n")]
# The maps are grey detail around a mean the vertex colour already holds.
MEAN = dict(blocks=0.414, flags=0.414, kirk=0.465, paving=0.418, plaster=0.413, road=0.417, roof=0.425, rubble=0.438, stone=0.305)
MASONRY = ("stone", "kirk", "blocks", "rubble", "roof", "plaster")


def root(v, scale):
    return np.rint(np.sqrt((v / scale).clip(0, 1)) * 255).astype("u1")


def straighten(t, place, uv, lies):
    """A corner that came from the side of a stone, by a simplifier's choice or
    ours, brings the way that side's map lies. A triangle's places and its map
    tell which way it really is. Returns the triangles, and the vertices to add:
    of which each is a copy, and its way."""
    p, w = place[t], uv[t]
    e, d = p[:, 1:] - p[:, :1], w[:, 1:] - w[:, :1]
    u = abs(e[:, 0] * d[:, 1, 1:] - e[:, 1] * d[:, 0, 1:])
    v = abs(e[:, 1] * d[:, 0, :1] - e[:, 0] * d[:, 1, :1])
    true = np.where(u[:, 1] > u[:, 0], -1, np.where(v[:, 1] > v[:, 2], 1, 0))
    # Between two axes either will do, and what a corner has saves a vertex.
    has, u, v = lies[t], u[:, None], v[:, None]
    fair = np.where(has < 0, u[..., 1] > 0.6 * u[..., 0],
                    (u[..., 0] > 0.6 * u[..., 1]) & np.where(has > 0, v[..., 1] > 0.6 * v[..., 2], v[..., 2] > 0.6 * v[..., 1]))
    map_ = abs(d[:, 0, 0] * d[:, 1, 1] - d[:, 0, 1] * d[:, 1, 0]) > 1e-9
    face, k = np.nonzero(~fair & map_[:, None])
    key, back = np.unique(t[face, k].astype("i8") * 4 + true[face] + 1, return_inverse=True)
    t = t.copy()
    t[face, k] = len(place) + back.ravel()
    return t, key // 4, (key % 4 - 1).astype(lies.dtype)


class Street(prepared.Dress):
    stride = STRIDE

    def __init__(self, scene, materials, lights):
        self.materials, self.lights, plan = materials, lights, scene.plan
        self.sky = [i for i, _ in scene.channels("sky")]
        # What the sun sends on at the two hours of the walk, between which look.ts blends.
        _, dry, after, _ = hours = [s["at"] for s in plan["suns"]]
        sent = dict((of, i) for i, of in scene.channels("sun-sent"))
        self.suns = [sent[hours.index(h)] for h in (dry, after)]
        manual = [plan["groups"].index("arcade")]
        self.circuit = [i for i, g in scene.channels("lamps-sent") if g not in manual]
        self.manual = [i for i, g in scene.channels("lamps-sent") if g in manual]
        # The lamps of the file by the numbers they have in the pack: they hang at the same places.
        at = np.array(plan["lamps"])[:, :3] @ np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]]) + [-14, 320, 87]
        away, number = KDTree([l["at"] for l in lights]).query(at)
        assert away.max() < 0.05 and len(set(number)) == len(lights), "the lamps are not where the survey has them"
        self.lamps_at = np.empty(len(lights), int)
        for i, of in scene.channels("lamp"):
            self.lamps_at[number[of]] = i

    def tag(self, surface):
        key, look = surface["key"], surface["look"]
        if not key.startswith(("built ", "extra ")):
            return key.split("/")[0]
        return look.get("map") or ("lamp" if any(look["emissive"]) else "plain")

    def material(self, surface):
        tag = self.tag(surface)
        # The panes of shops and lanterns are as good as clear.
        return None if surface["look"]["opacity"] < 0.5 else self.materials[tag]

    def corners(self, surface, v, t):
        tag, look = self.tag(surface), surface["look"]
        v["uv"] = v["uv"] * ([1, 1] if tag == "fabric" else [1, -1])
        if not (look.get("map") and look["color"][0] > 1):
            v["color"] = v["color"] * np.array(look["color"], "f4")
        if tag not in MASONRY:
            v["lies"] = np.zeros(len(v["uv"]), "i4")
            return v, t
        p, uv, n = v["position"], v["uv"], v["normal"]
        # Which of the world's axes the map lies along, from the triangle that is most at ease with a corner.
        axis = np.where(n[:, 2] > 0.5, 2, abs(n).argmax(1))
        lies = np.array([-1, 0, 1])[axis]
        t, old, way = straighten(t, p, uv, lies)
        v = {k: np.concatenate([a, a[old]]) for k, a in v.items()}
        v["lies"] = np.concatenate([lies, way])
        return v, t

    def lamps(self, surface, v, runs):
        """The three it sees best. The others join the bounce."""
        power = np.concatenate([self.near({k: a[i: i + 65536] for k, a in v.items() if k in ("position", "normal", "light")})
                                for i in range(0, len(v["normal"]), 65536)])
        most = np.maximum.reduceat(power[np.concatenate([t.ravel() for t in runs])], np.cumsum([0] + [t.size for t in runs[:-1]]))
        return [tuple(sorted(int(i) for i in np.argsort(-m)[:3] if m[i] > 0.05)) for m in most]

    def write(self, surface, v, best):
        tag, look = self.tag(surface), surface["look"]
        light, normal = v["light"], v["normal"]
        emission = float(surface["key"].split("/")[3]) if tag == "lamp" and "/" in surface["key"] else look["intensity"] if any(look["emissive"]) else 0
        direct = self.near(v)
        rest = [i for i in range(len(self.lights)) if i not in best]
        by_hand = [i for i in rest if self.lights[i]["bank"] < 0]
        others = [i for i in rest if self.lights[i]["bank"] >= 0]
        sun = [light[:, i] for i in self.suns]
        raw = np.zeros(len(normal), [("p", ">i2", 4), ("n", ">u4"), ("uv", ">i2", 2), ("rgb", "u1", 3), ("glow", "u1"), ("a", "u1", 4), ("b", "u1", 4)])
        raw["n"] = sp.cmp_normals(normal)
        shift = np.rint((v["uv"].min(0) + v["uv"].max(0)) / 2)
        uv = v["uv"] - shift
        unit = max(float(abs(uv).max()), 1e-6) / 32000
        raw["uv"] = np.rint(uv / unit)
        raw["rgb"] = root(v["color"], 1)
        raw["glow"] = root(np.float64(emission), GLOW)
        raw["a"] = np.column_stack([root(light[:, self.sky].sum(1), 1), root(sun[0], SUN), root(sun[1], SUN),
                                    root(light[:, self.circuit].sum(1) + direct[:, others].sum(1), LAMP)])
        for k, i in enumerate(best):
            raw["b"][:, k] = np.rint(light[:, self.lamps_at[i]] * 255)
        raw["b"][:, 3] = root(light[:, self.manual].sum(1) + direct[:, by_hand].sum(1), LAMP)
        # Lamp glass belongs to the lamp it surrounds: the first is worked by hand.
        by = tag == "lamp" and np.linalg.norm(v["position"].mean(0) - self.lights[0]["at"]) < 0.8
        value = (0 if by else GLOW, GLOW if by else 0, 0.5 / MEAN.get(tag, 1) ** 0.5, unit)
        return value, v["lies"], raw.view("u1").reshape(-1, self.stride)

    def near(self, v):
        """What each lamp gives each corner."""
        d = np.array([l["at"] for l in self.lights], "f4")[None] - v["position"][:, None].astype("f4")
        d2 = (d * d).sum(2)
        c = np.einsum("akj,aj->ak", d, v["normal"]) / np.sqrt(np.maximum(d2, 1e-4))
        reach = np.stack([bake.fall(l, d2[:, i]) for i, l in enumerate(self.lights)], 1)
        return reach * c.clip(0, 1) * v["light"][:, self.lamps_at] / np.pi


def halve(c, ids, most=2600):
    if len(ids) <= most:
        yield ids
        return
    axis = np.ptp(c[ids], axis=0).argmax()
    for part in np.array_split(ids[np.argsort(c[ids, axis], kind="stable")], 2):
        yield from halve(c, part, most)


def casting(pack, city, ids, material):
    """What throws the shadows: positions alone, seen by the sun only."""
    pos = city.pos[ids]
    # Few and large: the renderer takes out what a map does not hold.
    for part in halve(pos.mean(1), np.arange(len(ids))):
        caster(pack, pos[part], material)
    print("shadow casters", len(ids), "triangles", flush=True)


def caster(pack, pos, material):
    """A part of positions alone, the same at every distance."""
    lo, hi = pos.min((0, 1)), pos.max((0, 1))
    center, half = (lo + hi) / 2, np.maximum((hi - lo) / 2, 1e-3)
    unit = float(half.max()) / 32000
    q = np.rint((pos - center) / unit).astype("i4").reshape(-1, 3)
    _, first, idx = np.unique(np.ascontiguousarray(q).view("V12").ravel(), return_index=True, return_inverse=True)
    raw = np.zeros((len(first), 4), ">i2")
    raw[:, :3] = q[first]
    rows, sizes, records = sp.clusters(raw[:, :3], idx.astype("u4").reshape(-1, 3), cones=False)
    assert len(sizes) < 256
    # Each cluster in an order the vertex cache likes.
    runs = []
    for run in np.split(rows, np.cumsum(sizes)[:-1]):
        own, new = np.unique(run, return_inverse=True)
        out = np.zeros(new.size, "u4")
        mo.optimize_vertex_cache_fifo(out, np.ascontiguousarray(new.ravel(), "u4"), vertex_count=len(own), cache_size=20)
        runs.append(own[out])
    idx = np.concatenate(runs).astype("u4")
    # In the order they are used: far apart in memory costs more than the triangles do.
    used, seen = np.unique(idx, return_index=True)
    order = used[np.argsort(seen)]
    raw, idx = raw[order], np.argsort(order)[idx]
    ranges = [(pack.add_indices(idx), len(idx), pack.add_clusters(records))] * 8
    return pack.part(center, unit, half, material, pack.add_vertices(raw.tobytes()), ranges)


def build(pack, materials, name, workers=10):
    """What throws the shadows is the choice of shade.py."""
    city = bake.City()
    bake.WORK.mkdir(exist_ok=True)
    scene = prepared.Scene(name)
    street = Street(scene, materials, city.survey["lights"])
    runs = prepared.build(pack, scene, street, workers)
    where = survey.survey(workers)
    front, back, _ = bake.slips(where, city, *bake.sides(where, city))
    casting(pack, city, shade.casters(front + back > 0, shade.solar_hours(), workers)[0], materials["cast"])
    # The ground of the world to that of the survey.
    prepared.visibility(pack, scene, runs, [[1, 0, -14], [0, -1, 320]])
    pack.model("world", 0, len(pack.parts), 1000)
