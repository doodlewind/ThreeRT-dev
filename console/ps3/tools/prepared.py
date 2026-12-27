"""A prepared scene (packages/three/src/prepare) as the still parts of a pack.

The scene has its detail in runs of triangles: what one group of a level made and
another replaces. Here a run becomes a part, or a few when it is a long one, and
the renderer chooses among them as it does everywhere (native/pack.h). It knows
nothing about what the scene shows. How a vertex is written and which programs
draw it is the app's: a `Dress`, asked surface by surface.

Fit the scene to the console first (packages/three/src/prepare/fit-file.ts).
"""
import heapq
import json
import multiprocessing as mp
from pathlib import Path

import meshoptimizer as mo
import numpy as np

import scenepack as sp

PIXEL = 0.00127                     # one at a metre: 49 degrees over 720 lines. A share says itself how small an error it is for
NONE = 0xFFFFFFFF
KINDS = {"f32": "<f4", "u32": "<u4", "i32": "<i4", "u16": "<u2", "i16": "<i2", "u8": "u1"}
UNIT = 2.0 ** -11                   # metres a step of a place where 64 of them suffice, twice as much for twice as far
CELL = 4.0                          # runs this close share their vertices
MOST = 8192                         # vertices the SPUs take for one draw (native/trim.h)
INDICES, CLUSTERS = 15 * 1024, 255  # and the rest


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


def directions(v):
    """Out of the octahedron."""
    x, y = v[:, 0] / 32767, v[:, 1] / 32767
    z = 1 - abs(x) - abs(y)
    low = z < 0
    x, y = (np.where(low, (1 - abs(y)) * np.where(x >= 0, 1, -1), x), np.where(low, (1 - abs(x)) * np.where(y >= 0, 1, -1), y))
    n = np.column_stack([x, y, z])
    return (n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-9)).astype("f4")


class Dress:
    """What the app says of its surfaces. The columns of `v` are those of Scene.vertices, in the app's axes."""

    stride = 28

    def material(self, surface):
        """The number of its material in the pack. None: it is not drawn."""
        raise NotImplementedError

    def corners(self, surface, v, triangles):
        """May give corners vertices of their own: returns the columns and the triangles. As many columns as it likes."""
        return v, triangles

    def lamps(self, surface, v, runs):
        """Which lamps the pixels of each run work out by themselves: a tuple for each. A block has the same for all its
        runs, so one that no lamp reaches never pays for those of its neighbours. runs: triangles of each."""
        return [()] * len(runs)

    def write(self, surface, v, lamps):
        """One block of vertices, that share what a part has: returns its four values, the fourth number of each place,
        and all vertices as bytes [n, stride]. The first six are filled in later."""
        raise NotImplementedError


state = {}


def morton(c):
    key = np.zeros(len(c), "i8")
    for bit in range(12):
        for a in range(3):
            key |= (c[:, a] >> bit & 1) << (3 * bit + a)
    return key


def pieces(triangles, places):
    """A run in pieces that one draw can take."""
    if len(triangles) * 3 <= INDICES and len(triangles) / sp.CLUSTER < CLUSTERS / 4 and len(np.unique(triangles)) <= MOST:
        return [triangles]
    middle = places[triangles].mean(1)
    order = np.argsort(middle[:, np.ptp(middle, axis=0).argmax()], kind="stable")
    half = len(order) // 2
    return pieces(triangles[order[:half]], places) + pieces(triangles[order[half:]], places)


def blocks(runs, places):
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
        fits = lambda r: (have + size[r] - shared[r] <= MOST
                          and (np.maximum(hi, high[r]) - np.minimum(lo, low[r])).max() <= max(60000 * UNIT, wide[r]))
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
    mo.optimize_vertex_cache_fifo(out, np.ascontiguousarray(triangles.ravel(), "u4"), vertex_count=count, cache_size=20)
    return out


def shape(job):
    """One block: its vertices, and the parts that draw from them."""
    surface, lamps, members = job
    g = state["surfaces"][surface]
    v, record, dress = g["v"], g["record"], state["dress"]
    parts = [(r, piece) for r in members for piece in pieces(g["runs"][r], v["position"])]
    # Both sides of a sheet are drawn as two: backs are left out.
    ids, back = np.unique(np.concatenate([t.ravel() for _, t in parts]), return_inverse=True)
    lo, hi = v["position"][ids].min(0), v["position"][ids].max(0)
    # Neighbours round to the same places, so no gap opens between them.
    unit = UNIT * 2.0 ** max(0, np.ceil(np.log2(max((hi - lo).max(), 1e-3) / (65000 * UNIT))))
    origin = np.rint((lo + hi) / 2 / (64 * unit)) * 64 * unit
    q = np.rint((v["position"][ids] - origin) / unit).astype("i4")
    own = {k: a[ids] for k, a in v.items()}
    value, w, raw = dress.write(record, own, lamps)
    lists, at = [], 0
    for r, t in parts:
        t, at = back.reshape(-1, 3)[at: at + len(t)], at + len(t)
        t = t[(np.diff(np.sort(q[t] @ [1, 1 << 17, 1 << 34], 1), axis=1) != 0).all(1)]
        if not len(t):
            lists.append((r, np.zeros(0, "u4"), b"", np.zeros(3), np.zeros(3)))
            continue
        rows, sizes, records = sp.clusters(q, t)
        assert len(sizes) <= CLUSTERS, len(sizes)
        idx = []
        for one in np.split(rows, np.cumsum(sizes)[:-1]):
            some, new = np.unique(one, return_inverse=True)
            idx.append(some[order(len(some), new.reshape(-1, 3))])
        p = q[t] * unit + origin
        lists.append((r, np.concatenate(idx), records, p.min((0, 1)), p.max((0, 1))))
    # In the order they are used, the coarsest first: what a run needs lies together.
    used, seen = np.unique(np.concatenate([l[1] for l in lists]), return_index=True)
    place = np.zeros(len(ids), "i8")
    place[used[np.argsort(seen)]] = np.arange(len(used))
    keep = used[np.argsort(seen)]
    raw = raw[keep].copy()
    raw[:, :8] = np.column_stack([q, w])[keep].astype(">i2").view("u1").reshape(-1, 8)
    return surface, [(r, place[i], c, a, b) for r, i, c, a, b in lists], raw.tobytes(), unit, origin, value, lamps


def build(pack, scene, dress, workers=10):
    """Adds the parts, from the first of the pack on, and what the renderer chooses them by. Returns which run each shows."""
    assert not pack.parts, "runs are the first parts"
    state.update(surfaces=[], dress=dress)
    boxes, reach, made, into, links, base = [], [], [], [], [], 0
    jobs, which = [], []
    for record in scene.plan["surfaces"]:
        groups = scene.array(record["groups"], 7)
        runs = scene.array(record["runs"], 6).astype("i8")
        material = dress.material(record)
        if material is None or not len(runs):
            continue
        v = scene.vertices(record)
        t = scene.array(record["index"], 3).astype("i8")
        # Each triangle's number goes along with it, so that corners may change but not their order.
        sheet = scene.array(record["sides"]) == 3
        v, t = both(v, t, sheet, runs, dress, record)
        n = len(state["surfaces"])
        state["surfaces"].append(dict(record=record, v=v, runs=t, material=material))
        alike = {}
        for r, lamps in enumerate(dress.lamps(record, v, t)):
            alike.setdefault(lamps, []).append(r)
        for lamps, some in alike.items():
            jobs += [(n, lamps, [some[r] for r in b]) for b in blocks([t[r] for r in some], v["position"])]
        number = lambda g: np.where(g == NONE, -1, g + base)
        under = scene.array(record["under"]) if "under" in record else np.zeros(len(runs), "u1")
        which.append((n, record["first"], number(runs[:, 2]), number(runs[:, 3]), under))
        boxes.append(groups[:, :6])
        reach.append(groups[:, 6])
        links.append(upward(runs[:, 2], runs[:, 3], len(groups)) + base)
        base += len(groups)
    of, counts = [], np.zeros(3, "i8")
    first = {n: rest for n, *rest in which}
    with mp.get_context("fork").Pool(workers) as pool:
        for n, lists, raw, unit, origin, value, lamps in pool.imap(shape, jobs, chunksize=4):
            g, (run, a, b, under) = state["surfaces"][n], first[n]
            at = pack.add_vertices(raw)
            counts += [len(raw) // dress.stride, 0, 0]
            for r, idx, records, lo, hi in lists:
                if not len(idx):
                    continue
                # An even number: the SPUs' copy of the places stays in one piece.
                low = int(idx.min()) & ~1
                levels = [(pack.add_indices(idx - low), len(idx), pack.add_clusters(records))]
                pack.part((lo + hi) / 2, unit, np.maximum((hi - lo) / 2, 1e-3), g["material"], at + low * dress.stride, levels,
                          lights=lamps, value=value, origin=origin, under=int(under[r]))
                of.append(run + r)
                made.append(a[r])
                into.append(b[r])
                counts += [0, len(idx) // 3, int(idx.max()) + 1 - low]
    pack.detail(np.concatenate(boxes), np.concatenate(reach) / scene.plan.get("radians", PIXEL), made, into, np.concatenate(links))
    print(f"runs: {len(of)} parts in {len(jobs)} blocks, {counts[0]} vertices for {sum(len(g['v']['position']) for g in state['surfaces'])},",
          f"{counts[1]} triangles on all levels, {counts[2] // max(1, len(of))} places for one part, {base} groups;",
          "parts by lamps", np.bincount([len(lamps) for _, lamps, some in jobs for _ in some]).tolist(), flush=True)
    return np.array(of)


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


def visibility(pack, scene, runs, axes, always=()):
    """What can be seen from each square of the ground: the parts that build() returned, and of the others in the pack
    those in `always`. axes: [2, 3], from the ground of the world, x and z, to that of the app: x and y of
    `x * a + z * b + c`, where one of a and b is 0."""
    sight = scene.plan["sight"]
    wide, deep = sight["size"]
    table = scene.array(sight["table"], wide)
    codes = scene.array(sight["codes"], scene.plan["runs"])
    step = sight["square"]
    seen = np.zeros((deep, wide, len(pack.parts)), bool)
    j, i = np.nonzero(table)
    seen[j, i, : len(runs)] = (codes[table[j, i] - 1] & 15)[:, runs] > 0
    known = table > 0
    # With those of the squares around it, for the way between.
    near = np.zeros_like(seen)
    padded = np.pad(seen, ((1, 1), (1, 1), (0, 0)))
    for a in range(3):
        for b in range(3):
            near |= padded[a: a + deep, b: b + wide]
    near[..., list(always)] = True
    near[~known] = False
    first = np.array(sight["from"]) + step / 2
    ax, ay = np.asarray(axes, "f8")
    assert ax[1] == 0 and ay[0] == 0 and abs(ax[0]) == abs(ay[1]) == 1, "the ground may be mirrored, not turned"
    x, y = first[0] * ax[0] + ax[2], first[1] * ay[1] + ay[2]
    if ax[0] < 0:
        near, x = near[:, ::-1], x - (wide - 1) * step
    if ay[1] < 0:
        near, y = near[::-1], y - (deep - 1) * step
    drawn = near[..., : len(runs)].sum(-1)[near.any(-1)]
    print("squares", len(drawn), "parts seen from one", int(drawn.mean()), "most", int(drawn.max()), flush=True)
    pack.visibility((x, y, 0), (step, step, 1e6), near[None])
