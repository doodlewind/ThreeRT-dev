"""Bounding volume hierarchies for the rays of native/trace.spu.h.

Nodes are 32 bytes: the boxes of two children in int16, then what the children
are. Triangles are 32 bytes: nine int16 and fourteen bytes of the caller's.
Eight of either make a line of 256 bytes, the unit the SPUs fetch, so what a
ray needs together lies together.
"""
import numpy as np

LINE = 8                            # records
LEAF = 1 << 31                      # a reference to triangles: how many less one in bits 28 to 30, then the first
MOST = 4                            # triangles in a leaf
BINS = 16
NODE = np.dtype([("box", ">i2", (2, 6)), ("child", ">u4", 2)])


def area(lo, hi):
    d = np.maximum(hi - lo, 0)
    return d[..., 0] * d[..., 1] + d[..., 1] * d[..., 2] + d[..., 2] * d[..., 0]


def split(lo, hi):
    """Binned surface area heuristic, all nodes of a depth at once. Returns the
    triangles in leaf order and the nodes: first, count, left, right (or -1)."""
    n = len(lo)
    order, mid = np.arange(n), (lo + hi) / 2
    first, count, left, right = [0], [n], [-1], [-1]
    active = np.array([0])
    while len(active):
        f, c = np.array(first)[active], np.array(count)[active]
        k = len(active)
        who = np.repeat(np.arange(k), c)
        at = np.concatenate([np.arange(a, a + b) for a, b in zip(f, c)])
        t = order[at]
        begin = np.r_[0, np.cumsum(c)[:-1]]
        low, high = np.minimum.reduceat(mid[t], begin), np.maximum.reduceat(mid[t], begin)
        wide = np.maximum(high - low, 1e-9)
        best, where = np.full(k, np.inf), np.zeros((k, 2), int)
        bins = np.minimum((mid[t] - low[who]) / wide[who] * BINS, BINS - 1).astype(int)
        for axis in range(3):
            cell = who * BINS + bins[:, axis]
            lows, highs = np.full((k * BINS, 3), np.inf), np.full((k * BINS, 3), -np.inf)
            for i in range(3):
                np.minimum.at(lows[:, i], cell, lo[t, i])
                np.maximum.at(highs[:, i], cell, hi[t, i])
            lows, highs = lows.reshape(k, BINS, 3), highs.reshape(k, BINS, 3)
            many = np.bincount(cell, minlength=k * BINS).reshape(k, BINS)
            a = area(np.minimum.accumulate(lows, 1), np.maximum.accumulate(highs, 1))[:, :-1]
            b = area(np.minimum.accumulate(lows[:, ::-1], 1), np.maximum.accumulate(highs[:, ::-1], 1))[:, ::-1][:, 1:]
            na = np.cumsum(many, 1)[:, :-1]
            nb = c[:, None] - na
            cost = np.where((na > 0) & (nb > 0), np.nan_to_num(a, posinf=0) * na + np.nan_to_num(b, posinf=0) * nb, np.inf)
            i = cost.argmin(1)
            better = cost[np.arange(k), i] < best
            best = np.where(better, cost[np.arange(k), i], best)
            where[better] = np.stack([np.full(k, axis), i + 1], 1)[better]
        whole = area(np.minimum.reduceat(lo[t], begin), np.maximum.reduceat(hi[t], begin))
        stop = (c <= 1) | ((c <= MOST) & (best + 0.7 * whole >= whole * c))
        rear = bins[np.arange(len(t)), where[who, 0]] >= where[who, 1]
        # All in one place: halves will do.
        flat = ~np.isfinite(best)
        rear = np.where(flat[who], np.arange(len(t)) - begin[who] >= c[who] // 2, rear)
        keep = ~stop[who]
        sorted_ = np.lexsort((rear, who))
        moved = t[sorted_]
        order[at[keep[sorted_]]] = moved[keep[sorted_]]
        ahead = np.bincount(who, ~rear, k).astype(int)
        following = []
        for j in np.flatnonzero(~stop):
            i = len(first)
            left[active[j]], right[active[j]] = i, i + 1
            first += [f[j], f[j] + ahead[j]]
            count += [ahead[j], c[j] - ahead[j]]
            left += [-1, -1]
            right += [-1, -1]
            following += [i, i + 1]
        active = np.array(following, int)
    return order, np.array(first), np.array(count), np.array(left), np.array(right)


def build(points):
    """points: int16 triangles [n, 3, 3]. Returns the nodes, the first of them
    the root, and the order of the triangles."""
    p = np.asarray(points, "i4")
    lo, hi = p.min(1).astype("f8"), p.max(1).astype("f8")
    order, first, count, left, right = split(lo, hi)
    n = len(first)
    low, high = np.zeros((n, 3)), np.zeros((n, 3))
    for i in range(n - 1, -1, -1):
        if left[i] < 0:
            t = order[first[i]: first[i] + count[i]]
            low[i], high[i] = lo[t].min(0), hi[t].max(0)
        else:
            low[i], high[i] = np.minimum(low[left[i]], low[right[i]]), np.maximum(high[left[i]], high[right[i]])
    assert left[0] >= 0, "one leaf is no tree"
    # Lines of eight nodes that a ray tends to visit together: from the top of
    # each such tree the largest boxes first.
    size = area(low, high)
    place, at, roots = np.full(n, -1), 0, [0]
    while roots:
        following = []
        for root in roots:
            open_ = [root]
            room = LINE - at % LINE
            for _ in range(room if room >= 3 else room + LINE):
                if not open_:
                    break
                i = max(open_, key=lambda j: size[j])
                open_.remove(i)
                place[i] = at
                at += 1
                open_ += [j for j in (left[i], right[i]) if left[j] >= 0]
            following += open_
        roots = following
    nodes = np.zeros(at, NODE)
    inner = np.flatnonzero(left >= 0)
    for side, child in enumerate((left[inner], right[inner])):
        nodes["box"][place[inner], side, :3] = low[child]
        nodes["box"][place[inner], side, 3:] = high[child]
        leaf = left[child] < 0
        nodes["child"][place[inner], side] = np.where(leaf, LEAF | (count[child] - 1) << 28 | first[child], place[child])
    return nodes, order
