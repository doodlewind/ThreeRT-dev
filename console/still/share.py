"""What every packer of a prepared scene needs (packages/three/src/prepare): its arrays, what the app says of its
surfaces, and its runs in blocks that share their vertices.

A packer writes these blocks as its renderer wants them: `pack.py` here for GPUs that draw ranges of an index buffer,
`console/ps3/tools/prepared.py` for the RSX. None of them knows what the scene shows. Fit the scene to the device first
(packages/three/src/prepare/fit-file.ts).
"""
import heapq
import json
from pathlib import Path
from typing import NamedTuple

import meshoptimizer as mo
import numpy as np

PIXEL = 0.00127                     # one at a metre: 49 degrees over 720 lines. A share says itself how small an error it is for
NONE = 0xFFFFFFFF
KINDS = {"f32": "<f4", "u32": "<u4", "i32": "<i4", "u16": "<u2", "i16": "<i2", "u8": "u1"}
UNIT = 2.0 ** -11                   # metres a step of a place where 64 of them suffice, twice as much for twice as far
CELL = 4.0                          # runs this close share their vertices
REACH = 60000                       # steps from one side of a block to the other
ROUND = 16                          # an error is at least so many of them


class Limits(NamedTuple):
    """What one draw and one block can have on a device."""

    vertices: int = 65535           # of a block
    triangles: int = 1 << 30        # of a draw
    levels: bool = False            # whether a block is of one level or so: what is far then needs nothing of what is near


class Scene:
    """The two files, as arrays. `name` is without their ending."""

    def __init__(self, name):
        self.plan = json.loads(Path(f"{name}.json").read_text())
        self.data = np.memmap(f"{name}.bin", "u1", "r")

    def array(self, ref, columns=None):
        kind = np.dtype(KINDS[ref["type"]])
        a = self.data[ref["at"]: ref["at"] + ref["count"] * kind.itemsize].view(kind)
        return np.asarray(a if columns is None else a.reshape(-1, columns))

    def vertices(self, s):
        """Columns of a surface in floats. Light comes as shares, a column for each channel of the plan."""
        channels = self.plan["channels"]
        light = self.array(s["light"], len(channels))
        return dict(position=self.array(s["position"], 3).astype("f8"), normal=directions(self.array(s["normal"], 2)),
                    color=(self.array(s["color"], 4)[:, :3] / 65535).astype("f4"), uv=self.array(s["uv"], 2).copy(),
                    light=(light / 255.0) ** 2 * np.array([c["full"] for c in channels]))

    def channels(self, kind):
        """The columns of a kind of light, with what each is a share of."""
        return [(i, c["of"]) for i, c in enumerate(self.plan["channels"]) if c["kind"] == kind]


class Shown(Scene):
    """What look/ found out about a share: which triangles show from each place, in each of its views. A run has its triangles
    in the order of the share, and then again those that are seen from behind too, as `both` has them."""

    def __init__(self, name, scene):
        super().__init__(name)
        assert self.plan["source"] == scene.plan["source"], "somebody looked at another share"
        count = np.concatenate([self.items(scene, s) for s in scene.plan["surfaces"]])
        self.count, self.bytes = count, (count + 7) // 8
        # Where the bits of each run are, if those of all are in a row, each from a whole byte on.
        self.first = np.concatenate([[0], np.cumsum(self.bytes)]) * 8
        self.views = [v["name"] for v in self.plan["views"]]
        self.starts, self.runs, self.bits = (self.array(self.plan[k]) for k in ("starts", "runs", "bits"))
        self.at = np.concatenate([[0], np.cumsum(self.bytes[self.runs])])
        # Of the triangles that show, those of which most is behind others. And for each run how much of what one sees that is.
        self.behind, self.saves = (self.array(self.plan[k]) if k in self.plan else None for k in ("behind", "saves"))

    @staticmethod
    def items(scene, s):
        twice = np.concatenate([[0], np.cumsum(scene.array(s["sides"]) == 3)])
        first, many = scene.array(s["runs"], 6)[:, :2].astype("i8").T // 3
        return many + twice[first + many] - twice[first]

    def __len__(self):
        return len(self.starts) - 1

    def list(self, n):
        """The runs of one place and view, the bytes of all of them in a row, and where those go among the bytes of all runs."""
        a, b = self.starts[n], self.starts[n + 1]
        runs, bits = self.runs[a:b], self.bits[self.at[a]: self.at[b]]
        size = self.bytes[runs]
        into = np.repeat(self.first[runs] // 8 - (np.cumsum(size) - size), size) + np.arange(len(bits))
        return runs, bits, into

    def hidden(self, n):
        """Of the bytes of a list, those that say what is behind others, and what each run saves."""
        a, b = self.starts[n], self.starts[n + 1]
        return self.behind[self.at[a]: self.at[b]], self.saves[a:b]

    def used(self):
        """Whether each triangle shows from anywhere."""
        all = np.zeros(self.first[-1] // 8, "u1")
        for n in range(len(self)):
            _, bits, into = self.list(n)
            all[into] |= bits
        return np.unpackbits(all, bitorder="little").astype(bool)


def directions(v):
    """Out of the octahedron."""
    x, y = v[:, 0] / 32767, v[:, 1] / 32767
    z = 1 - abs(x) - abs(y)
    low = z < 0
    x, y = (np.where(low, (1 - abs(y)) * np.where(x >= 0, 1, -1), x), np.where(low, (1 - abs(x)) * np.where(y >= 0, 1, -1), y))
    n = np.column_stack([x, y, z])
    return (n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-9)).astype("f4")




class Dress:
    """What the app says of its surfaces. The columns of `v` are those of Scene.vertices, in the coordinates of the group
    that was prepared."""

    def material(self, surface):
        """What draws it: a name, or a number where materials have one. None: it is not drawn."""
        raise NotImplementedError

    def corners(self, surface, v, triangles):
        """May give corners vertices of their own: returns the columns and the triangles. As many columns as it likes."""
        return v, triangles

    def lamps(self, surface, v, runs):
        """Which lamps the pixels of each run work out by themselves: a tuple for each. A block has the same for all its
        runs, so one that no lamp reaches never pays for those of its neighbours. runs: triangles of each."""
        return [()] * len(runs)

    def columns(self, surface, v, lamps):
        """The attributes that the material reads, by name, in the numbers it reads them in. `position` is the packer's."""
        raise NotImplementedError


def morton(c):
    key = np.zeros(len(c), "i8")
    for bit in range(12):
        for a in range(3):
            key |= (c[:, a] >> bit & 1) << (3 * bit + a)
    return key


def split(triangles, places, limits):
    """A run in pieces that one draw can take: the rows of each."""
    if len(triangles) <= limits.triangles and len(np.unique(triangles)) <= limits.vertices:
        return [np.arange(len(triangles))]
    middle = places[triangles].mean(1)
    order = np.argsort(middle[:, np.ptp(middle, axis=0).argmax()], kind="stable")
    half = len(order) // 2
    return [part[rows] for part in (order[:half], order[half:]) for rows in split(triangles[part], places, limits)]


def pieces(triangles, places, limits):
    return [triangles[rows] for rows in split(triangles, places, limits)]


def blocks(runs, places, limits):
    """Lists of runs that share vertices: neighbours, of all levels. runs: triangles of each. A block grows by the run
    that has the most of its vertices in there already, and by what is next to it once nothing touches it."""
    count = len(runs)
    own = [np.unique(t) for t in runs]
    size = np.array([len(o) for o in own])
    low = np.array([places[t].min((0, 1)) for t in runs])
    high = np.array([places[t].max((0, 1)) for t in runs])
    middle, wide = (low + high) / 2, (high - low).max(1)
    around = np.lexsort((np.arange(count), morton(np.floor((middle - low.min(0)) / CELL).astype("i8").clip(0, 4095))))
    # The runs of each vertex.
    points, of = np.concatenate(own), np.repeat(np.arange(count), size)
    rank = np.argsort(points, kind="stable")
    of, first = of[rank], np.searchsorted(points[rank], np.arange(len(places) + 1))
    left, mark, shared, out, at = np.ones(count, bool), np.full(len(places), -1), np.zeros(count, "i8"), [], 0
    while True:
        while at < count and not left[around[at]]:
            at += 1
        if at == count:
            return out
        now, have, heap, touched, one = [], 0, [], [], around[at]
        lo, hi = low[one], high[one]
        fits = lambda r: (have + size[r] - shared[r] <= limits.vertices
                          and (np.maximum(hi, high[r]) - np.minimum(lo, low[r])).max() <= max(REACH * UNIT, wide[r]))
        while one is not None:
            left[one] = False
            now.append(one)
            lo, hi = np.minimum(lo, low[one]), np.maximum(hi, high[one])
            new = own[one][mark[own[one]] != len(out)]
            mark[new] = len(out)
            have += len(new)
            met = np.concatenate([of[first[v]: first[v + 1]] for v in new] or [np.zeros(0, "i8")])
            met, times = np.unique(met[left[met]], return_counts=True)
            shared[met] += times
            touched.append(met)
            for r in met:
                heapq.heappush(heap, (-shared[r] / size[r], int(size[r]), int(r)))
            one = None
            while heap and one is None:
                worth, _, r = heapq.heappop(heap)
                if left[r] and -worth == shared[r] / size[r] and fits(r):
                    one = r
            if one is None:
                near = [r for r in around[at: at + 64] if left[r] and abs(middle[r] - (lo + hi) / 2).max() < 2 * CELL and fits(r)]
                one = near[0] if near else None
        for met in touched:
            shared[met] = 0
        out.append(now)


def order(count, triangles):
    out = np.zeros(triangles.size, "u4")
    if not triangles.size:
        return out
    mo.optimize_vertex_cache_fifo(out, np.ascontiguousarray(triangles.ravel(), "u4"), vertex_count=count, cache_size=20)
    return out


def ordered(count, triangles):
    """The rows in that order."""
    out = order(count, triangles).reshape(-1, 3)
    rows = np.zeros(len(out), "i8")
    rows[np.lexsort(out.T)] = np.lexsort(triangles.T)
    assert (triangles[rows] == out).all()
    return rows


def both(v, t, sheet, runs, dress, record):
    """The triangles of each run. What is seen from both sides is there twice, with a normal for each."""
    of = np.repeat(np.arange(len(runs)), runs[:, 1] // 3)
    rows = np.concatenate([np.arange(a // 3, (a + n) // 3) for a, n in runs[:, :2]])
    again = rows[sheet[rows]]
    which = np.concatenate([of, of[sheet[rows]]])
    ids, new = np.unique(t[again], return_inverse=True)
    count = len(v["position"])
    t = np.concatenate([t[rows], new.reshape(-1, 3)[:, ::-1] + count])
    v = {k: np.concatenate([a, -a[ids] if k == "normal" else a[ids]]) for k, a in v.items()}
    v, t = dress.corners(record, v, t)
    by = np.argsort(which, kind="stable")
    return v, np.split(t[by], np.cumsum(np.bincount(which, minlength=len(runs)))[:-1])


def upward(made, into, count):
    """Which group stands on which, each pair after those that say whether its first is good enough."""
    pairs = np.unique(np.column_stack([made, into])[(made != NONE) & (into != NONE)], axis=0)
    depth = np.zeros(count, "i8")
    while len(pairs):
        now = depth.copy()
        np.maximum.at(now, pairs[:, 1], depth[pairs[:, 0]] + 1)
        if (now == depth).all():
            break
        depth = now
        assert depth.max() <= count, "a group stands for itself"
    return pairs[np.argsort(depth[pairs[:, 0]], kind="stable")].reshape(-1, 2)


def gather(scene, dress, limits):
    """The surfaces that are drawn, and the blocks to write: (surface, lamps, runs) for each. Also the groups of all of them
    in one row, their boxes and errors in metres, and which stands on which."""
    surfaces, jobs, groups, links, base = [], [], [], [], 0
    for record in scene.plan["surfaces"]:
        own = scene.array(record["groups"], 7)
        runs = scene.array(record["runs"], 6).astype("i8")
        material = dress.material(record)
        if material is None or not len(runs):
            continue
        v = scene.vertices(record)
        t = scene.array(record["index"], 3).astype("i8")
        # Each triangle's number goes along with it, so that corners may change but not their order.
        v, t = both(v, t, scene.array(record["sides"]) == 3, runs, dress, record)
        n = len(surfaces)
        number = lambda g: np.where(g == NONE, -1, g + base)
        under = scene.array(record["under"]) if "under" in record else np.zeros(len(runs), "u1")
        surfaces.append(dict(record=record, v=v, runs=t, material=material, first=record["first"], made=number(runs[:, 2]), into=number(runs[:, 3]), under=under))
        alike, level = {}, np.zeros(len(runs), int)
        if limits.levels:
            # Until it is replaced, each is good for some distance: twice as far, another level.
            # A row more for those that nothing replaces.
            until = np.append(own[:, 6], np.inf)[np.where(runs[:, 3] == NONE, len(own), runs[:, 3])]
            level = np.floor(np.log2(until.clip(1e-3, 1e6))).astype(int)
        for r, lamps in enumerate(dress.lamps(record, v, t)):
            alike.setdefault((lamps, level[r]), []).append(r)
        for (lamps, _), some in alike.items():
            jobs += [(n, lamps, [some[r] for r in b]) for b in blocks([t[r] for r in some], v["position"], limits)]
        groups.append(own)
        links.append(upward(runs[:, 2], runs[:, 3], len(own)) + base)
        base += len(own)
    return surfaces, jobs, np.concatenate(groups), np.concatenate(links)


def places(p, error=0):
    """Positions of a block as whole numbers, their step and where they count from. Neighbouring blocks round to the same
    places, so no gap opens between them. What is off by `error` metres at least, and so only seen from afar, may have larger
    steps, and a block of it reaches farther."""
    lo, hi = p.min(0), p.max(0)
    unit = UNIT * 2.0 ** max(0, np.floor(np.log2(max(error, 1e-6) / (ROUND * UNIT))), np.ceil(np.log2(max((hi - lo).max(), 1e-3) / (65000 * UNIT))))
    origin = middle(lo, hi, unit)
    return np.rint((p - origin) / unit).astype("i4"), unit, origin


def middle(lo, hi, unit):
    return np.rint((lo + hi) / 2 / (64 * unit)) * 64 * unit


def solid(q, t):
    """Which triangles are more than a line once their corners are rounded."""
    return (np.diff(np.sort(q[t] @ [1, 1 << 17, 1 << 34], 1), axis=1) != 0).all(1)


def whole(q, t):
    return t[solid(q, t)]


def squares(scene):
    """Which runs can be seen from each square of the ground [deep, wide, runs], with those of the squares around it for the
    way between. And where that is known."""
    sight = scene.plan["sight"]
    wide, deep = sight["size"]
    table = scene.array(sight["table"], wide)
    codes = scene.array(sight["codes"], scene.plan["runs"])
    seen = np.zeros((deep, wide, scene.plan["runs"]), bool)
    known = table > 0
    seen[known] = (codes[table[known] - 1] & 15) > 0
    padded, near = np.pad(seen, ((1, 1), (1, 1), (0, 0))), np.zeros_like(seen)
    for a in range(3):
        for b in range(3):
            near |= padded[a: a + deep, b: b + wide]
    near[~known] = False
    return near, known
