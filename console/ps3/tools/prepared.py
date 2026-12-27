"""A prepared scene (packages/three/src/prepare) as the still parts of a pack.

The scene has its detail in runs of triangles: what one group of a level made and
another replaces. Here a run becomes a part, or a few when it is a long one, and
the renderer chooses among them as it does everywhere (native/pack.h). What all
packers share is in console/still/share.py. How a vertex is written and which
programs draw it is the app's: a `Dress`, asked surface by surface.
"""
import multiprocessing as mp
import sys
from pathlib import Path

import numpy as np

import scenepack as sp

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "still"))
import share  # noqa: E402
from share import NONE, PIXEL, Scene  # noqa: E402, F401

CLUSTERS = 255
# The indices the SPUs take for one draw, a quarter of the clusters, and the vertices (native/trim.h).
LIMITS = share.Limits(vertices=8192, triangles=min(5 * 1024, sp.CLUSTER * CLUSTERS // 4))


class Dress(share.Dress):
    """With vertices as the RSX programs of the app read them."""

    stride = 28

    def write(self, surface, v, lamps):
        """One block of vertices, that share what a part has: returns its four values, the fourth number of each place,
        and all vertices as bytes [n, stride]. The first six are filled in later."""
        raise NotImplementedError


state = {}


def shape(job):
    """One block: its vertices, and the parts that draw from them."""
    surface, lamps, members = job
    g = state["surfaces"][surface]
    v, dress = g["v"], state["dress"]
    parts = [(r, piece) for r in members for piece in share.pieces(g["runs"][r], v["position"], LIMITS)]
    # Both sides of a sheet are drawn as two: backs are left out.
    ids, back = np.unique(np.concatenate([t.ravel() for _, t in parts]), return_inverse=True)
    q, unit, origin = share.places(v["position"][ids])
    own = {k: a[ids] for k, a in v.items()}
    value, w, raw = dress.write(g["record"], own, lamps)
    lists, at = [], 0
    for r, t in parts:
        t, at = share.whole(q, back.reshape(-1, 3)[at: at + len(t)]), at + len(t)
        if not len(t):
            lists.append((r, np.zeros(0, "u4"), b"", np.zeros(3), np.zeros(3)))
            continue
        rows, sizes, records = sp.clusters(q, t)
        assert len(sizes) <= CLUSTERS, len(sizes)
        idx = []
        for one in np.split(rows, np.cumsum(sizes)[:-1]):
            some, new = np.unique(one, return_inverse=True)
            idx.append(some[share.order(len(some), new.reshape(-1, 3))])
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
    surfaces, jobs, groups, links = share.gather(scene, dress, LIMITS)
    state.update(surfaces=surfaces, dress=dress)
    of, made, into, counts = [], [], [], np.zeros(3, "i8")
    with mp.get_context("fork").Pool(workers) as pool:
        for n, lists, raw, unit, origin, value, lamps in pool.imap(shape, jobs, chunksize=4):
            g = surfaces[n]
            at = pack.add_vertices(raw)
            counts += [len(raw) // dress.stride, 0, 0]
            for r, idx, records, lo, hi in lists:
                if not len(idx):
                    continue
                # An even number: the SPUs' copy of the places stays in one piece.
                low = int(idx.min()) & ~1
                levels = [(pack.add_indices(idx - low), len(idx), pack.add_clusters(records))]
                pack.part((lo + hi) / 2, unit, np.maximum((hi - lo) / 2, 1e-3), g["material"], at + low * dress.stride, levels,
                          lights=lamps, value=value, origin=origin, under=int(g["under"][r]))
                of.append(g["first"] + r)
                made.append(g["made"][r])
                into.append(g["into"][r])
                counts += [0, len(idx) // 3, int(idx.max()) + 1 - low]
    pack.detail(groups[:, :6], groups[:, 6] / scene.plan.get("radians", PIXEL), made, into, links)
    print(f"runs: {len(of)} parts in {len(jobs)} blocks, {counts[0]} vertices for {sum(len(g['v']['position']) for g in surfaces)},",
          f"{counts[1]} triangles on all levels, {counts[2] // max(1, len(of))} places for one part, {len(groups)} groups;",
          "parts by lamps", np.bincount([len(lamps) for _, lamps, some in jobs for _ in some]).tolist(), flush=True)
    return np.array(of)


def visibility(pack, scene, runs, axes, always=()):
    """What can be seen from each square of the ground: the parts that build() returned, and of the others in the pack
    those in `always`. axes: [2, 3], from the ground of the world, x and z, to that of the app: x and y of
    `x * a + z * b + c`, where one of a and b is 0."""
    sight = scene.plan["sight"]
    wide, deep = sight["size"]
    step = sight["square"]
    seen, known = share.squares(scene)
    near = np.zeros((deep, wide, len(pack.parts)), bool)
    near[..., : len(runs)] = seen[..., runs]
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
