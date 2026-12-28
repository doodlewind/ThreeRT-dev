"""The street as parts the PS3 renderer draws: model 0 of the scene.

Vertices are 28 bytes. Light is packed as square roots, which keeps shade
smooth in eight bits:

    position s16 x4   w names the axes the map lies along
    normal            11:11:10
    uv s16 x2         in value.w of the part
    colour u8 x4      albedo; emission over GLOW
    light a u8 x4     sky, first sun, second sun over SUN, street circuit over LAMP
    light b u8 x4     sight of the part's three lamps, manual lamp over LAMP
"""
import ctypes
import multiprocessing as mp

import meshoptimizer as mo
import numpy as np
from scipy.ndimage import gaussian_filter, map_coordinates
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import KDTree

import bake
import scenepack as sp
import shade
import street
import survey

SUN, LAMP, GLOW = 0.5, 6.25, 12.0
WEIGHTS = np.array([0.12] * 3 + [0.1] * 4 + [0.02] * 3)     # metres an error of colour, light or direction counts as
PIXEL = 0.00127           # one pixel at a metre: 49 degrees over 720 lines
STRIDE = 28
WELD = 0.9                # how wide a gap closes, of the error a level may make
JOINT = 2.2               # and the joints of masonry: less than two pixels wide they only flicker
STONES = 4                # up to this level a wall keeps each stone apart: it has a colour of its own
FLOOR = [0, 0, 1.5, 3, 3, 2, 1.5, 1]           # how much coarser the ground is: it is seen edge on
SHARP = 0.85              # pixels of error where a level begins
SPOTS = np.array([[6, 2, 2], [2, 6, 2], [2, 2, 6], [4, 4, 2], [4, 2, 4], [2, 4, 4], [10 / 3] * 3]) / 10
SMOOTH = 4                # from here on a place has one normal a facing; the ground a level earlier
# Metres a repeat of every map: the survey lays them along the world's axes.
REPEAT = dict(paving=2.25, flags=2.31, road=3.72, stone=6.12, kirk=10.8, blocks=3.15, rubble=3.25, roof=2.58, plaster=3.0)
LETTER = 0.25             # metres: painted things this small stay whole up to 16 metres, or a sign loses its S
FLAT, NARROW = 0.94, 0.03  # a face wider than this many metres is no bevel: its corners look its way, within 20 degrees
COMMON = 2                # levels from here on are made for the whole street at once
LAYOUT = [(0, 0, 4, "s16"), (2, 8, 1, "cmp"), (8, 12, 2, "s16"), (3, 16, 4, "u8n"), (4, 20, 4, "u8n"), (5, 24, 4, "u8n")]
# The maps are grey detail around a mean the vertex colour already holds.
MEAN = dict(blocks=0.414, flags=0.414, kirk=0.465, paving=0.418, plaster=0.413, road=0.417, roof=0.425, rubble=0.438, stone=0.305)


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


def root(v, scale):
    return np.rint(np.sqrt((v / scale).clip(0, 1)) * 255).astype("u1")


def tangents(tri):
    p, uv = tri["pos"], tri["uv"]
    e1, e2 = p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]
    d1, d2 = uv[:, 1] - uv[:, 0], uv[:, 2] - uv[:, 0]
    det = d1[:, 0] * d2[:, 1] - d1[:, 1] * d2[:, 0]
    inv = np.where(abs(det) > 1e-12, 1 / np.where(det == 0, 1, det), 0)[:, None]
    t = (e1 * d2[:, 1:] - e2 * d1[:, 1:]) * inv
    b = (e2 * d1[:, :1] - e1 * d2[:, :1]) * inv
    n = tri["normal"]
    t = np.repeat(t[:, None], 3, 1)
    t -= n * (t * n).sum(2, keepdims=True)
    length = np.linalg.norm(t, axis=2, keepdims=True)
    other = np.cross(n, np.where(abs(n[:, :, 2:]) < 0.9, [0, 0, 1], [1, 0, 0]))
    t = np.where(length > 1e-6, t / np.maximum(length, 1e-9), other / np.linalg.norm(other, axis=2, keepdims=True))
    hand = np.where((np.cross(n, t) * b[:, None]).sum(2) < 0, -1, 1)
    return t.astype("f4"), hand.astype("i2")


def axes(normal, along, hand):
    """Which of the world's axes the map lies along: 0 for u on x and v on z,
    -1 for u on y, 1 for v on y. wall.v.cg makes its frame of it."""
    b = np.cross(normal, along)
    return np.where(abs(along[:, 1]) > abs(along[:, 0]), -1, np.where(abs(b[:, 1]) > abs(b[:, 2]), 1, 0)).astype("i4")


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


def height(p):
    """The smallest of every triangle, in metres."""
    twice = np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1)
    return twice / np.maximum(np.linalg.norm(p - p[:, [1, 2, 0]], axis=2).max(1), 1e-9)


def smeared(uv, pos, repeat):
    """Triangles whose map runs at one pace along one edge and at quite another
    along the next: a corner has the texture of another side of its stone."""
    turn = [1, 2, 0]
    pace = np.linalg.norm(uv[:, turn] - uv, axis=2) / np.maximum(np.linalg.norm(pos[:, turn] - pos, axis=2), 1e-6) * repeat
    low, high = pace.min(1), pace.max(1)
    return ((low < 0.5) | (high > 2)) & ((high > 2.2 * low) | (high < 0.3)) & (height(pos) > NARROW)


def boxed(pos, face, normal, repeat):
    """Texture, tangent and its hand as the survey has them: from the place,
    seen along the axis the face looks along most."""
    axis = np.where(face[:, 2] > 0.5, 2, abs(face).argmax(1))
    first, second = np.array([1, 0, 0])[axis], np.array([2, 2, 1])[axis]
    along = np.eye(3)[first]
    hand = np.where(np.take_along_axis(np.cross(normal, along), second[:, None], 1)[:, 0] < 0, -1, 1)
    return np.take_along_axis(pos, np.column_stack([first, second]), 1) / repeat, along, hand


def cells(tri, key):
    """Groups of triangles: one material, one box of 8 m in the street and more beyond."""
    c = tri["pos"].mean(1)
    away = np.linalg.norm(np.maximum(0, np.maximum(street.NEAR[0] - c, c - street.NEAR[1])), axis=1)
    size = np.select([away < 4, away < 40, away < 130], [8, 16, 40], 100)
    box = np.floor(c / size[:, None]).astype("i4")
    rows = np.column_stack([key, size, box]).astype("i4")
    _, index = np.unique(np.ascontiguousarray(rows).view("V20").ravel(), return_inverse=True)
    order = np.argsort(index, kind="stable")
    for ids in np.split(order, np.flatnonzero(np.diff(index[order])) + 1):
        yield from halve(c, ids)


def halve(c, ids, most=2600):
    if len(ids) <= most:
        yield ids
        return
    axis = np.ptp(c[ids], axis=0).argmax()
    for part in np.array_split(ids[np.argsort(c[ids, axis], kind="stable")], 2):
        yield from halve(c, part, most)


def simplify(idx, pos, extra, weights, locked, error):
    """Fewer triangles over the same vertices, within `error` metres."""
    if not len(idx):
        return idx
    scale = max(float(mo.simplify_scale(pos)), 1e-6)
    target = np.zeros(len(idx), "u4")
    # The binding declares no argument types, so they are given here.
    n = ctypes.c_size_t
    count = mo.simplify_with_attributes(
        target, idx, pos, extra, (weights / scale).astype("f4"), n(len(idx)), n(len(pos)), n(12), n(extra.shape[1] * 4),
        n(len(weights)), locked, n(0), ctypes.c_float(error),
        ctypes.c_uint(mo.SIMPLIFY_ERROR_ABSOLUTE | mo.SIMPLIFY_PRUNE | mo.SIMPLIFY_SPARSE))
    return target[:count].copy()


def leaders(job):
    """Which place each of `ids` moves to: the brightest one within `reach`."""
    ids, reach = job
    pos, look, side, loose, give = (shared_state[k] for k in ("pos", "look", "side", "loose", "give"))
    order = ids[np.argsort(-look[ids, 3], kind="stable")]
    # Paint of another colour stays where it is, but the joints of ground and
    # masonry close. Neither side of a sheet closes on the other.
    spot = np.column_stack([pos[order] * give[order, None], look[order, :3] * (reach / 0.2 * loose[order, None]), side[order] * (4 * reach)])
    near = KDTree(spot).query_ball_point(spot, reach)
    to = order.copy()
    done = np.zeros(len(order), bool)
    for i, others in enumerate(near):
        if not done[i]:
            rest = [j for j in others if not done[j]]
            to[rest] = order[i]
            done[rest] = True
    return order, to


def weld(pool, tri, stone, pos, reach):
    """Closes gaps under `reach` metres. Stones of a wall are separate boxes,
    and no simplifier merges what does not touch. Every place moves to the one
    near it that is most in the open."""
    used = np.unique(tri)
    tile = np.floor(pos[used] / 5).astype("i8")
    tile = tile[:, 0] * 1000003 + tile[:, 1] * 1009 + tile[:, 2]
    order = np.argsort(tile, kind="stable")
    parts = np.split(used[order], np.flatnonzero(np.diff(tile[order])) + 1)
    to = np.arange(len(pos))
    for ids, target in pool.imap_unordered(leaders, [(p, reach) for p in parts], chunksize=64):
        to[ids] = target
    t = to[tri]
    good = (t[:, 0] != t[:, 1]) & (t[:, 1] != t[:, 2]) & (t[:, 0] != t[:, 2])
    t, p, stone = t[good], pos[tri[good]], stone[good]
    low = t.argmin(1)
    t = t[np.arange(len(t))[:, None], (low[:, None] + [0, 1, 2]) % 3]
    front = t[:, 1] < t[:, 2]
    key = np.ascontiguousarray(np.sort(t, 1).astype("i4")).view("V12").ravel()
    _, which = np.unique(key, return_inverse=True)
    n = which.max() + 1
    facing = np.bincount(which, np.where(front, 1, -1), n)
    # One of each side for every place that has a face.
    one = np.full((2, n), -1)
    one[front.astype(int), which] = np.arange(len(t))
    keep = [one[1][facing > 0], one[0][facing < 0]]
    # Back to back: the two walls of a closed joint look at each other and go,
    # the two sides of a thin board look away and stay.
    a, b = one[1][facing == 0], one[0][facing == 0]
    across = np.einsum("ij,ij->i", np.cross(p[a, 1] - p[a, 0], p[a, 2] - p[a, 0]), p[b].mean(1) - p[a].mean(1))
    stay = across <= 1e-9
    keep = np.concatenate(keep + [a[stay], b[stay]])
    return t[keep], stone[keep]


def tiles(job):
    """Some tiles of a level. What one shares with the next stays."""
    cuts, error, weights = job
    now, pos, look, held = (shared_state[k] for k in ("now", "pos", "look", "held"))
    out, of = [], []
    for begin, end in cuts:
        if end - begin > 1:
            ids, idx = np.unique(now[begin:end], return_inverse=True)
            p = np.ascontiguousarray(pos[ids] - pos[ids].mean(0), "f4")
            less = simplify(np.ascontiguousarray(idx.reshape(-1), "u4"), p, np.ascontiguousarray(look[ids]), weights, held[ids], error)
            out.append(ids[less.reshape(-1, 3)])
        else:
            out.append(now[begin:end])
        of.append(np.full(len(out[-1]), begin))
    return np.concatenate(out), np.concatenate(of)


def coarser(now, stone, apart, error, weights, size, shift, workers, fine):
    """In tiles, for the simplifier counts in floats: a street in one piece
    is too long for a centimetre. With `apart` every stone is one."""
    pos = shared_state["pos"]
    box = np.floor((pos[now].mean(1) + shift) / size).astype("i8")
    box = box[:, 0] * 1000003 + box[:, 1] * 1009 + box[:, 2]
    if apart:
        box = box * 4000037 + stone
    order = np.argsort(box, kind="stable")
    now, box, stone = now[order], box[order], stone[order]
    low, high = np.full(len(pos), 1 << 62), np.full(len(pos), -(1 << 62))
    for k in range(3):
        np.minimum.at(low, now[:, k], box)
        np.maximum.at(high, now[:, k], box)
    shared_state.update(now=now, held=((low != high) | fine).astype("u1"))
    cut = np.r_[0, np.flatnonzero(np.diff(box)) + 1, len(now)]
    cuts = np.column_stack([cut[:-1], cut[1:]])
    # Jobs of a like amount of work.
    jobs = np.split(cuts, np.flatnonzero(np.diff(cuts[:, 0] // 20000)) + 1)
    with mp.get_context("fork").Pool(workers) as pool:
        rows = pool.map(tiles, [(j, error, weights) for j in jobs], chunksize=1)
    return np.concatenate([r[0] for r in rows]), stone[np.concatenate([r[1] for r in rows])]


def distant(tri, ids, index, pos, look, stone, owner, floor, workers):
    """Triangles over places for the levels from COMMON on, made of all of
    `ids` at once: neighbours that show the same level share their borders,
    and none has to be held for the other's sake. With each triangle comes
    the original one it stands for."""
    shared_state.update(pos=pos, look=look)
    weights = WEIGHTS * (0.2 if floor else 1)
    c, n = tri["pos"][ids].mean(1), np.cross(tri["pos"][ids, 1] - tri["pos"][ids, 0], tri["pos"][ids, 2] - tri["pos"][ids, 0])
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    tree = KDTree(np.column_stack([c, n * 0.3]))
    now = index.reshape(-1, 3)[ids]
    good = (now[:, 0] != now[:, 1]) & (now[:, 1] != now[:, 2]) & (now[:, 0] != now[:, 2])
    now, of = now[good], stone[ids][good]
    out, give = [], shared_state["give"]
    for level in range(COMMON, 8):
        error = 2 ** (level + 1) * PIXEL * SHARP * (FLOOR[level] if floor else 1)
        fine = shared_state["fine"] & (level == COMMON)
        shared_state["give"] = np.where(fine, 4, give).astype("f4")
        with mp.get_context("fork").Pool(workers) as pool:
            now, of = weld(pool, now, of, pos, error * WELD)
        apart = not floor and level < STONES
        # Twice, with the tiles elsewhere, so what one held the other may drop.
        for shift in (0,) if apart else (0, 0.5):
            size = 400 * error
            now, of = coarser(now, of, apart, error, weights, size, shift * size, workers, fine)
        p = pos[now]
        face = np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0])
        face /= np.maximum(np.linalg.norm(face, axis=1, keepdims=True), 1e-12)
        _, source = tree.query(np.column_stack([p.mean(1), face * 0.3]), k=8, workers=workers)
        source = ids[source]
        # What it stands for is on its own stone, where that is known.
        own = (stone[source] == of[:, None]) if apart else np.zeros(source.shape, bool)
        source = source[np.arange(len(source)), own.argmax(1)]
        # A large one reaches over other parts, which may be showing another
        # level: each of them brings it too, or a hole would open.
        large = np.flatnonzero(np.linalg.norm(p - p[:, [1, 2, 0]], axis=2).max(1) > 4 * error)
        spots = np.einsum("sk,akj->asj", SPOTS, p[large])
        _, other = tree.query(np.concatenate([spots, np.repeat(face[large][:, None] * 0.3, len(SPOTS), 1)], 2).reshape(-1, 6), k=3, workers=workers)
        other = ids[other]
        which = np.repeat(large, len(SPOTS))
        away = (owner[other] != owner[source[which]][:, None]).all(1)
        which, other = which[away], other[away, 0]
        key = which * (1 << 20) + owner[other]
        _, one, many = np.unique(key, return_index=True, return_counts=True)
        area = np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1) / 2
        one = one[area[which[one]] * many / len(SPOTS) > 16 * error ** 2]
        print("  level", level, "triangles", len(now), "and", len(one), "brought twice", flush=True)
        out.append((np.concatenate([now, now[which[one]]]), np.concatenate([source, other[one]]), np.concatenate([face, face[which[one]]])))
    shared_state["give"] = give
    return out


def blurred(tri, light, corner, ids, step=0.25):
    """Colour and light of the ground as a passer-by far off sees them, joints
    and all: means over half a metre, looked up by place."""
    p = tri["pos"][ids]
    area = np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1)
    c = p.mean(1)
    lo = c[:, :2].min(0) - 2
    cell = np.floor((c[:, :2] - lo) / step).astype(int)
    h, w = cell.max(0)[::-1] + 8
    at = cell[:, 1] * w + cell[:, 0]
    rows = np.concatenate([tri["color"][ids].mean(1), light[corner[ids]].mean(1), np.ones((len(ids), 1))], 1) * area[:, None]
    grid = np.stack([np.bincount(at, rows[:, k], h * w).reshape(h, w) for k in range(rows.shape[1])], 2)
    grid = gaussian_filter(grid, (2, 2, 0))
    grid = (grid[..., :-1] / np.maximum(grid[..., -1:], 1e-9)).astype("f4")

    def at_places(q):
        u = (q[:, :2] - lo) / step - 0.5
        return np.stack([map_coordinates(grid[..., k], u[:, ::-1].T, order=1, mode="nearest") for k in range(grid.shape[2])], 1)
    return at_places


def levels(place, normal, extra, weights, locked, idx, nearest):
    """Index lists of one part for the levels nearer than COMMON.

    A crease splits a place into several vertices, which would pin it. So the
    places are simplified, and every corner then picks the vertex whose normal
    suits its new triangle best.
    """
    where, at = np.unique(place, axis=0, return_inverse=True)
    at = at.reshape(-1)
    many = np.bincount(at)
    mean = np.stack([np.bincount(at, extra[:, i]) for i in range(extra.shape[1])], 1) / many[:, None]
    fixed = np.zeros(len(where), "u1")
    np.maximum.at(fixed, at, locked)
    order = np.argsort(at, kind="stable")
    start = np.r_[0, np.cumsum(many)[:-1]]
    choices = np.full((len(where), many.max()), -1, "i4")
    choices[at[order], np.arange(len(at)) - start[at[order]]] = order
    pos, mean = np.ascontiguousarray(where, "f4"), np.ascontiguousarray(mean, "f4")

    def corners_of(tri):
        if not len(tri):
            return tri
        p = pos[tri.reshape(-1, 3)]
        face = np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0])
        face /= np.maximum(np.linalg.norm(face, axis=1, keepdims=True), 1e-12)
        c = choices[tri]
        suits = np.einsum("aki,ai->ak", normal[c], np.repeat(face, 3, 0))
        return c[np.arange(len(c)), np.where(c < 0, -9, suits).argmax(1)].astype("u4")

    tri = at[idx].astype("u4").reshape(-1, 3)
    good = (tri[:, 0] != tri[:, 1]) & (tri[:, 1] != tri[:, 2]) & (tri[:, 0] != tri[:, 2])
    last = tri[good].ravel()
    finest = max(nearest * 0.7, 2.6) * PIXEL * 1.2
    last = simplify(last, pos, mean, weights, fixed, finest)
    out = [corners_of(last)]
    for i in range(1, COMMON):
        less = simplify(last, pos, mean, weights, fixed, max(finest, 2 ** (i + 1) * PIXEL))
        if len(less) > len(last) * 0.65:
            out.append(out[-1])
        else:
            last = less
            out.append(corners_of(last))
    return out


def facing(p):
    n = np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0])
    return n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)


def mend(t, pos, normal, twin, used, tree):
    """Corners of a simplified list that look another way than their face."""
    p = pos[t]
    face, wide = facing(p), (height(p) > NARROW)[:, None]
    leans = lambda v: np.einsum("akj,aj->ak", normal[v], face)
    # Where a bevel went, the face that took its place is flat.
    t = np.where((twin[t] >= 0) & (leans(t) < FLAT) & (leans(twin[t]) > FLAT) & wide, twin[t], t)
    # Where a corner went to the side of its stone, it returns to the top.
    a, k = np.nonzero((leans(t) < 0.6) & wide)
    if len(a):
        away, one = tree.query(p[a, k], k=12, distance_upper_bound=0.02)
        one = np.append(used, 0)[one]
        good = np.isfinite(away) & (np.einsum("akj,aj->ak", normal[one], face[a]) > FLAT) & (one[..., None] != t[a][:, None]).all(2)
        some = good.any(1)
        t[a[some], k[some]] = one[np.arange(len(one)), good.argmax(1)][some]
    return t


def remap(t, pos, normal, quv, unit, fine, shift, repeat):
    """Corners with the texture of another side get vertices of their own.
    Returns the triangles and what is new: the vertices they come from, their
    texture, its axes and their normals."""
    ill = np.flatnonzero(smeared(quv[t] * unit, pos[t], repeat))
    if not len(ill):
        return t, None
    v, face = t[ill].ravel(), np.repeat(facing(pos[t[ill]]), 3, 0)
    n = np.where(np.einsum("ij,ij->i", normal[v], face)[:, None] < 0.6, face, normal[v])
    uv, along, hand = boxed(pos[v], face, n, repeat)
    uv, way = np.rint((uv * [1, -1] - shift) / unit).clip(-32767, 32767).astype("i4"), axes(n, along, hand)
    wrong = np.flatnonzero((abs(uv - quv[v]) > fine).any(1))
    if not len(wrong):
        return t, None
    key = np.column_stack([v, uv // fine, way, np.rint(n * 6)])[wrong].astype("i4")
    _, first, new = np.unique(key, axis=0, return_index=True, return_inverse=True)
    first, old = wrong[first], v.copy()
    v[wrong] = len(quv) + new.ravel()
    t = t.copy()
    t[ill] = v.reshape(-1, 3)
    return t, (old[first], uv[first], way[first], n[first])


def strip_order(idx, count):
    if not len(idx):
        return idx
    out = np.zeros(len(idx), "u4")
    mo.optimize_vertex_cache_fifo(out, np.ascontiguousarray(idx, "u4"), vertex_count=count, cache_size=20)
    return out


def cluster_order(points, idx, **how):
    """Indices in clusters, each in an order the vertex cache likes, and the clusters' records."""
    rows, sizes, records = sp.clusters(points, idx.reshape(-1, 3), **how)
    assert len(sizes) < 256
    out = []
    for run in np.split(rows, np.cumsum(sizes)[:-1]):
        own, new = np.unique(run, return_inverse=True)
        out.append(own[strip_order(new.astype("u4").ravel(), len(own))])
    return np.concatenate(out).astype("u4"), records


def pack_levels(pack, lists):
    """lists: indices and their cluster records, None where a level repeats the one before."""
    ranges = []
    for l in lists:
        ranges.append(ranges[-1] if l is None else (pack.add_indices(l[0]), len(l[0]), pack.add_clusters(l[1])))
    return ranges


shared_state = {}


def shape(number):
    """One part: its vertices and index lists, ready to add to the pack."""
    g = shared_state
    tri, corner, light, lamps, lights = g["tri"], g["corner"], g["light"], g["lamps"], g["lights"]
    index, starts, members = g["index"], g["starts"], g["members"]
    ids = g["groups"][number]
    near = float(np.percentile(g["nearest"][ids], 2))
    # Nobody comes closer than this level.
    least = int(np.clip(np.floor(np.log2(max(near * 0.7, 1e-3))) - 1, 0, 7))
    own = (ids[:, None] * 3 + [0, 1, 2]).ravel()
    if least >= COMMON:
        own = own[:0]
    # Corners of the common levels: places, and which original triangle each is on.
    far, at, on, faces, step = [], [], [], [], []
    for level in range(max(least, COMMON), 8):
        now, source, face, begin = g["distant"][level - COMMON]
        a, b = begin[number], begin[number + 1]
        far.append(now[a:b])
        at.append(now[a:b].ravel())
        on.append(np.repeat(source[a:b], 3))
        faces.append(np.repeat(face[a:b], 3, 0))
        step.append(np.full((b - a) * 3, level))
    at, on, faces, step = np.concatenate(at), np.concatenate(on), np.concatenate(faces), np.concatenate(step)
    # Each takes the vertex of its place on the stone it stands for, the one that
    # faces its way, or else one of a neighbour, with paint and texture carried
    # on from its own stone.
    many = starts[at + 1] - starts[at]
    row = np.repeat(np.arange(len(at)), many)
    every = members[np.arange(many.sum()) - np.repeat(np.cumsum(many) - many, many) + np.repeat(starts[at], many)]
    mine = g["stone"][every // 3] == g["stone"][on[row]]
    other = abs(g["paint"][every] - g["paint"][on[row] * 3]).max(1)
    score = np.einsum("ij,ij->i", tri["normal"].reshape(-1, 3)[every], faces[row]) + 4 * mine - 3 * (other > 0.2)
    best = np.lexsort((score, row))
    last = np.r_[np.flatnonzero(np.diff(row[best])), len(row) - 1] if len(row) else np.zeros(0, int)
    chosen = every[best[last]]
    # The same stone in another colour counts as a neighbour's: its light quoins
    # would run into the wall between them.
    # And so does one that faces another way: it is on the side of the stone.
    foreign = ~mine[best[last]] | (other[best[last]] > 0.1) | (np.einsum("ij,ij->i", tri["normal"].reshape(-1, 3)[chosen], faces) < 0.6)
    # Behind those come the flat twins of the soft corners, in case a level needs them.
    soft, flat = tri["soft"].reshape(-1) > 0.5, tri["flat"].reshape(-1, 3)
    bends = np.flatnonzero(soft[own])
    cid = np.concatenate([own, chosen, own[bends]])
    source = np.concatenate([own // 3, on, own[bends] // 3])
    coarse, twins = slice(len(own), len(own) + len(chosen)), slice(len(own) + len(chosen), None)
    if not len(cid):
        return None
    tag = g["tags"][tri["tag"][ids[0]]]
    pos = tri["pos"].reshape(-1, 3)[cid]
    who = corner.reshape(-1)[cid]
    normal, along, hand = tri["normal"].reshape(-1, 3)[cid], g["tangent"].reshape(-1, 3)[cid], g["hand"].reshape(-1)[cid]
    uv, paint = tri["uv"].reshape(-1, 2)[cid].copy(), tri["color"].reshape(-1, 3)[cid].copy()
    normal[twins], who[twins] = flat[own[bends]], g["twin"][own[bends]]
    if foreign.any():
        k = np.flatnonzero(foreign) + len(own)
        t = source[k]
        p, w = tri["pos"][t], tri["uv"][t]
        e1, e2, d = p[:, 1] - p[:, 0], p[:, 2] - p[:, 0], pos[k] - p[:, 0]
        a, b, c = (e1 * e1).sum(1), (e1 * e2).sum(1), (e2 * e2).sum(1)
        x, y = (d * e1).sum(1), (d * e2).sum(1)
        det = a * c - b * b
        ok = det > 1e-3 * a * c
        det = np.where(ok, det, 1)
        u, v = (c * x - b * y) / det * ok, (a * y - b * x) / det * ok
        # Paint is not carried beyond the triangle it is on.
        s, r = u.clip(0, 1), v.clip(0, 1)
        over = np.maximum(s + r, 1)
        s, r = (s / over)[:, None], (r / over)[:, None]
        paint[k] = tri["color"][t, 0] * (1 - s - r) + tri["color"][t, 1] * s + tri["color"][t, 2] * r
        turned = np.einsum("ij,ij->i", normal[k], faces[k - len(own)]) < 0.6
        normal[k[turned]] = faces[k[turned] - len(own)]
        uv[k] = w[:, 0] + (w[:, 1] - w[:, 0]) * u[:, None] + (w[:, 2] - w[:, 0]) * v[:, None]
        # A small triangle carried far may miss by miles, and one such corner
        # would cost all the others their precision.
        kept = tri["uv"][ids].reshape(-1, 2)
        uv[k] = uv[k].clip(kept.min(0) - 0.5, kept.max(0) + 0.5)
        along[k], hand[k] = g["tangent"][t, 0], g["hand"][t, 0]
    if len(at):
        bent = soft[chosen] & (np.einsum("ij,ij->i", normal[coarse], faces) < FLAT) & np.repeat(height(pos[coarse].reshape(-1, 3, 3)) > NARROW, 3)
        k = np.flatnonzero(bent & (np.einsum("ij,ij->i", flat[chosen], faces) > FLAT))
        normal[k + len(own)], who[k + len(own)] = flat[chosen[k]], g["twin"][chosen[k]]
    # What is far has one vertex a place and facing, not one for every stone there.
    k = np.flatnonzero(step >= (SMOOTH - 1 if str(tag) in street.GROUND else SMOOTH))
    if len(k):
        f = faces[k]
        axis = np.where(f[:, 2] > 0.5, 2, abs(f).argmax(1))
        side = axis * 2 + (np.take_along_axis(f, axis[:, None], 1)[:, 0] < 0)
        _, group = np.unique(at[k].astype("i8") * 6 + side, return_inverse=True)
        k = k + len(own)
        p = pos[k].reshape(-1, 3, 3)
        area = np.repeat(np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1), 3)
        total = np.stack([np.bincount(group, area * f[:, i]) for i in range(3)], 1)
        total /= np.maximum(np.linalg.norm(total, axis=1, keepdims=True), 1e-12)
        normal[k] = total[group]
        if str(tag) in REPEAT:
            uv[k], along[k], hand[k] = boxed(pos[k], f, normal[k], REPEAT[str(tag)])
    # A corner may come from a sliver or from another side of its stone.
    repeat = REPEAT.get(str(tag))
    if len(at) and repeat:
        k = np.arange(coarse.start, coarse.stop).reshape(-1, 3)
        k = k[smeared(uv[k], pos[k], repeat)].ravel()
        uv[k], along[k], hand[k] = boxed(pos[k], faces[k - len(own)], normal[k], repeat)
    lies = axes(normal, along, hand)
    lo, hi = pos.min(0), pos.max(0)
    center, half = (lo + hi) / 2, np.maximum((hi - lo) / 2, 1e-3)
    unit = float(half.max()) / 32000
    e = light[who]
    ground = g["ground"].get(str(tag))
    if ground and len(chosen):
        k = np.arange(coarse.start, coarse.stop)
        k = k[tri["normal"].reshape(-1, 3)[cid[k], 2] > 0.7]
        rows = ground(pos[k])
        paint[k], e[k] = rows[:, :3], rows[:, 3:]
    # The three lamps this part sees best. The others join the bounce.
    lamp_at = np.array([l["at"] for l in lights], "f4")
    d = lamp_at[None] - pos[:, None]
    d2 = (d * d).sum(2)
    c = np.einsum("akj,aj->ak", d, normal) / np.sqrt(np.maximum(d2, 1e-4))
    reach = np.stack([bake.fall(l, d2[:, i]) for i, l in enumerate(lights)], 1)
    direct = reach * c.clip(0, 1) * lamps[who] / 255 / np.pi
    power = direct.max(0)
    best = [int(i) for i in np.argsort(-power)[:3] if power[i] > 0.05]
    rest = [i for i in range(len(lights)) if i not in best]
    by_hand = [i for i in rest if lights[i]["bank"] < 0]
    others = [i for i in rest if lights[i]["bank"] >= 0]
    a = np.concatenate([root(e[:, :1], 1), root(e[:, 1:3], SUN), root(e[:, 3:4] + direct[:, others].sum(-1, keepdims=True), LAMP)], -1)
    b = np.zeros((len(cid), 4), "u1")
    for k, i in enumerate(best):
        b[:, k] = lamps[who, i]
    b[:, 3] = root(e[:, 4] + direct[:, by_hand].sum(-1), LAMP)
    uv = uv * ([1, 1] if tag == "fabric" else [1, -1])
    shift = np.rint((uv.min(0) + uv.max(0)) / 2)
    uv = uv - shift
    uv_unit = max(float(abs(uv).max()), 1e-6) / 32000
    rgb = root(paint, 1)
    glow = root(tri["emission"][source], GLOW)
    q = np.rint((pos - center) / unit).astype("i4")
    quv = np.rint(uv / uv_unit).astype("i4")
    # Corners become one vertex when nothing a pixel could tell separates them.
    fine = max(40, int(0.002 / uv_unit))
    key = np.column_stack([q, np.rint(normal * 6).astype("i4"), np.rint(quv / fine).astype("i4") if tag not in ("plain", "lamp", "pane") else 0 * quv,
                           (rgb >> 3).astype("i4"), lies, glow.astype("i4")]).astype("i4")
    _, first, idx = np.unique(np.ascontiguousarray(key).view(f"V{key.shape[1] * 4}").ravel(), return_index=True, return_inverse=True)
    many = np.bincount(idx)
    mean = lambda v: np.stack([np.bincount(idx, v[:, i].astype("f8")) for i in range(v.shape[1])], 1) / many[:, None]
    normal = mean(normal)
    normal /= np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-9)
    packed = np.concatenate([mean(rgb), glow[first][:, None], mean(a), mean(b)], 1)
    q, quv, lies = q[first], quv[first], lies[first]
    lists = []
    if len(own):
        mesh = idx[: len(own)].astype("u4")
        locked = np.bincount(mesh, g["shared"][ids].reshape(-1), len(first)) > 0
        mesh = mesh.reshape(-1, 3)
        mesh = mesh[(mesh[:, 0] != mesh[:, 1]) & (mesh[:, 1] != mesh[:, 2]) & (mesh[:, 0] != mesh[:, 2])].ravel()
        # Only this part's own vertices take part.
        used, mesh = np.unique(mesh, return_inverse=True)
        if len(used):
            place = (q[used] * unit).astype("f4")
            lists = [used[l].astype("u4") if len(l) else l for l in levels(
                place, normal[used], np.concatenate([packed[used, :3] / 255, packed[used, 4:8] / 255, normal[used]], 1), WEIGHTS,
                locked[used].astype("u1"), mesh.astype("u4").reshape(-1), near)]
            twin = np.full(len(first), -1)
            twin[idx[bends]] = idx[twins]
            tree = KDTree(place)
            for i in range(len(lists)):
                if i and len(lists[i]) == len(lists[i - 1]):
                    lists[i] = lists[i - 1]
                    continue
                t = mend(lists[i].reshape(-1, 3), q * unit, normal, twin, used, tree)
                if repeat:
                    t, new = remap(t, q * unit + center, normal, quv, uv_unit, fine, shift, repeat)
                    if new:
                        old, w, way, n = new
                        q, quv, lies = np.concatenate([q, q[old]]), np.concatenate([quv, w]), np.concatenate([lies, way])
                        normal, packed = np.concatenate([normal, n]), np.concatenate([packed, packed[old]])
                lists[i] = t.astype("u4").ravel()
    offset = len(own)
    for t in far:
        mesh = idx[offset: offset + t.size].astype("u4").reshape(-1, 3)
        offset += t.size
        lists.append(mesh[(mesh[:, 0] != mesh[:, 1]) & (mesh[:, 1] != mesh[:, 2]) & (mesh[:, 0] != mesh[:, 2])].ravel())
    # A level that saves little is not worth its indices. But where stones melt
    # into one it may cover more than the one before: then it lies over a
    # neighbour that counts on it.
    def covered(l):
        p = q[l].reshape(-1, 3, 3) * unit
        return np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1).sum() / 2
    area = [covered(l) for l in lists]
    for i in range(1, len(lists)):
        apart = 8 - len(lists) + i < STONES
        if len(lists[i]) > len(lists[i - 1]) * 0.8 and (apart or area[i] < area[i - 1] * 1.02 + 0.03):
            lists[i], area[i] = lists[i - 1], area[i - 1]
    lists = [lists[0]] * (8 - len(lists)) + lists
    if tag in ("stone", "kirk", "blocks", "rubble", "roof", "plaster"):
        straight = {}
        for l in lists:
            if id(l) not in straight:
                t, old, way = straighten(l.reshape(-1, 3), q * unit, quv * uv_unit, lies)
                q, quv, lies = np.concatenate([q, q[old]]), np.concatenate([quv, quv[old]]), np.concatenate([lies, way])
                normal, packed = np.concatenate([normal, normal[old]]), np.concatenate([packed, packed[old]])
                straight[id(l)] = t.astype("u4").ravel()
        lists = [straight[id(l)] for l in lists]
    ordered = {}
    for l in lists:
        if id(l) not in ordered:
            ordered[id(l)] = cluster_order(q, l, first=2 if tag in street.GROUND else None)
    lists = [ordered[id(l)] for l in lists]
    # The coarsest level first: what it needs lies together, and so on up.
    used, seen = np.unique(np.concatenate([l for l, _ in lists[::-1]]), return_index=True)
    if not len(used):
        return None
    order = np.full(len(q), -1, "i8")
    order[used[np.argsort(seen)]] = np.arange(len(used))
    keep = np.argsort(np.where(order < 0, 1 << 40, order), kind="stable")[: len(used)]
    raw = np.zeros(len(used), [("p", ">i2", 4), ("n", ">u4"), ("uv", ">i2", 2), ("v", "u1", 12)])
    raw["p"][:, :3], raw["p"][:, 3] = q[keep], lies[keep]
    raw["n"] = sp.cmp_normals(normal[keep])
    raw["uv"], raw["v"] = quv[keep], np.rint(packed[keep])
    by = g["manual"][ids[0]]
    value = (0 if by else GLOW, GLOW if by else 0, 0.5 / MEAN.get(str(tag), 1) ** 0.5, uv_unit)
    # A level that repeats the one before travels as None.
    lists = [None if i and l is lists[i - 1] else (order[l[0]].astype("u4"), l[1]) for i, l in enumerate(lists)]
    return str(tag), center, unit, half, best, value, raw.tobytes(), lists


def build(pack, materials, workers=10):
    """materials: tag to material id. Returns nothing; model 0 is `world`."""
    city = bake.City()
    bake.WORK.mkdir(exist_ok=True)
    where = survey.survey(workers)
    front, back, nearest = bake.slips(where, city, *bake.sides(where, city))
    tri = street.visible(city, front, back, np.load(where / "sites.npy")[:, :3])
    points, normals, corner = street.corners(tri)
    light, lamps = bake.surfaces(tri, points, normals, corner, workers)
    # A flat twin has the light of the nearest place that looks its way.
    bends = np.flatnonzero(tri["soft"].reshape(-1) > 0.5)
    twin = np.arange(tri["soft"].size)
    twin[bends] = KDTree(np.column_stack([points, normals * 0.5])).query(
        np.column_stack([tri["pos"].reshape(-1, 3)[bends], tri["flat"].reshape(-1, 3)[bends] * 0.5]), workers=workers)[1]
    print("soft corners", len(bends), flush=True)
    tags = np.array(city.tags)
    lights = city.survey["lights"]
    tangent, hand = tangents(tri)
    # Lamp glass belongs to the lamp it surrounds: the first is worked by hand.
    manual = (tags[tri["tag"]] == "lamp") & (np.linalg.norm(tri["pos"].mean(1) - np.array(lights[0]["at"], "f4"), axis=1) < 0.8)
    group = np.array([materials[t] for t in city.tags])[tri["tag"]] * 2 + manual
    groups = list(cells(tri, group))
    owner = np.zeros(len(tri["pos"]), "i4")
    for i, ids in enumerate(groups):
        owner[ids] = i
    print("parts", len(groups), "largest", max(map(len, groups)), flush=True)
    # Vertices another part shares must not move when either is simplified. The
    # two sides of a sheet are places of their own: joined, they would be a
    # closed body without a thickness, which shrinks to nothing at no cost. So
    # are the patches of a flag, whose colours a shared place would mix.
    paint = np.sqrt(tri["color"].reshape(-1, 3).clip(0, 1)).astype("f4")
    place = np.rint(tri["pos"].reshape(-1, 3) * 2000).astype("i4")
    side = np.repeat(tri["sheet"], 3).astype("i4")
    _, index = np.unique(np.ascontiguousarray(place).view("V12").ravel(), return_inverse=True)
    count = index.max() + 1
    range_ = np.stack([[np.full(count, 9.0), np.full(count, -9.0)] for _ in range(3)])
    for c in range(3):
        np.minimum.at(range_[c, 0], index, paint[:, c])
        np.maximum.at(range_[c, 1], index, paint[:, c])
    painted = np.bincount(index, np.repeat(tags[tri["tag"]] == "plain", 3), count) > 0
    motley = (painted & ((range_[:, 1] - range_[:, 0]).max(0) > 0.25))[index]
    patch = np.where(motley[:, None], np.rint(paint * 6), 0).astype("i4") @ [1, 16, 256]
    place = np.column_stack([place, np.where(side < 0, 1, 0) + 2 * patch]).astype("i4")
    _, index = np.unique(np.ascontiguousarray(place).view("V16").ravel(), return_inverse=True)
    print("sheets", int((tri["sheet"] != 0).sum()), "motley corners", int(motley.sum()), flush=True)
    who = np.repeat(owner, 3)
    low = np.full(index.max() + 1, 1 << 30)
    high = np.zeros(index.max() + 1, "i4")
    np.minimum.at(low, index, who)
    np.maximum.at(high, index, who)
    shared = (low != high)[index].reshape(-1, 3)
    # Places, their corners, and the coarse levels over all of them.
    members = np.argsort(index, kind="stable")
    starts = np.r_[0, np.cumsum(np.bincount(index))]
    flat = corner.reshape(-1)[members]
    look = np.concatenate([root(tri["color"].reshape(-1, 3)[members], 1), root(light[flat, :1], 1), root(light[flat, 1:3], SUN),
                           root(light[flat, 3:4], LAMP), tri["normal"].reshape(-1, 3)[members] * 255], 1).astype("f4") / 255
    look = np.ascontiguousarray(np.add.reduceat(look, starts[:-1]) / np.diff(starts)[:, None], "f4")
    spots = np.ascontiguousarray(tri["pos"].reshape(-1, 3)[members[starts[:-1]]], "f4")
    masonry = np.isin(tags[tri["tag"]], street.GROUND + ("stone", "kirk", "blocks", "rubble", "roof", "plaster"))
    shared_state.update(side=place[members[starts[:-1]], 3].astype("f4") % 2, loose=1 - masonry[members[starts[:-1]] // 3].astype("f4"),
                        give=np.where(masonry & ~np.isin(tags[tri["tag"]], street.GROUND), WELD / JOINT, 1)[members[starts[:-1]] // 3].astype("f4"))
    # Stones: what hangs together at common places.
    one = index.reshape(-1, 3)
    joined = coo_matrix((np.ones(2 * len(one), "u1"), (one[:, [0, 0]].ravel(), one[:, [1, 2]].ravel())), shape=(len(spots), len(spots)))
    count, stone = connected_components(joined, False)
    stone = stone[one[:, 0]]
    print("stones", count, "largest", np.sort(np.bincount(stone))[-5:].tolist(), flush=True)
    low, high = np.full((count, 3), 1e9, "f4"), np.full((count, 3), -1e9, "f4")
    np.minimum.at(low, stone, tri["pos"].min(1))
    np.maximum.at(high, stone, tri["pos"].max(1))
    letter = ((high - low).max(1) < LETTER)[stone] & (tags[tri["tag"]] == "plain") & (nearest[tri["source"]] < 8)
    fine = np.zeros(len(spots), bool)
    fine[one[letter]] = True
    shared |= letter[:, None]
    shared_state.update(fine=fine)
    print("triangles of letters and the like", int(letter.sum()), flush=True)
    flat = np.isin(tags[tri["tag"]], street.GROUND)
    ground = {t: blurred(tri, light, corner, np.flatnonzero((tags[tri["tag"]] == t) & (tri["normal"][:, 0, 2] > 0.7))) for t in street.GROUND}
    sets = [distant(tri, np.flatnonzero(m), index, spots, look, stone, owner, f, workers) for m, f in ((~flat, False), (flat, True))]
    far = []
    for pair in zip(*sets):
        now, source, face = (np.concatenate(v) for v in zip(*pair))
        order = np.argsort(owner[source], kind="stable")
        begin = np.searchsorted(owner[source][order], np.arange(len(groups) + 1))
        far.append((now[order], source[order], face[order], begin))
    shared_state.update(tri=tri, corner=corner, light=light, lamps=lamps, lights=lights, tags=tags, tangent=tangent, hand=hand,
                        shared=shared, manual=manual, nearest=nearest[tri["source"]], index=index, members=members, starts=starts,
                        owner=owner, groups=groups, distant=far, stone=stone, ground=ground, paint=paint, twin=twin)
    totals = np.zeros(8, "i8")
    count = 0
    with mp.get_context("fork").Pool(workers) as pool:
        for row in pool.imap(shape, range(len(groups)), chunksize=16):
            if row is None:                         # keeps its number: visibility counts parts
                row = "plain", np.zeros(3), 1, np.zeros(3), [], (0, 0, 0, 0), bytes(STRIDE), [(np.zeros(0, "u4"), b"")] + [None] * 7
            tag, center, unit, half, best, value, raw, lists = row
            ranges = pack_levels(pack, lists)
            pack.part(center, unit, half, materials[tag], pack.add_vertices(raw), ranges, lights=best, value=value)
            totals += [r[1] // 3 for r in ranges]
            count += len(raw) // STRIDE
    print("vertices", count, "triangles by level", totals.tolist(), flush=True)
    casting(pack, city, shade.casters(front + back > 0, solar_hours(), workers)[0], materials["cast"])
    under = bedding(pack, street.bed(tri, tags, street.solid(tri["pos"])), materials["bed"], tri["pos"][flat], owner[flat])
    sight(pack, where, tri["source"], owner, len(pack.parts), under, covers(tri, far, spots, owner), workers)
    pack.model("world", 0, len(pack.parts), 1000)


def bare(pack, pos, material, levels=8):
    """A part of positions alone. Shown up to its first `levels` levels."""
    lo, hi = pos.min((0, 1)), pos.max((0, 1))
    center, half = (lo + hi) / 2, np.maximum((hi - lo) / 2, 1e-3)
    unit = float(half.max()) / 32000
    q = np.rint((pos - center) / unit).astype("i4").reshape(-1, 3)
    _, first, idx = np.unique(np.ascontiguousarray(q).view("V12").ravel(), return_index=True, return_inverse=True)
    raw = np.zeros((len(first), 4), ">i2")
    raw[:, :3] = q[first]
    idx, records = cluster_order(raw[:, :3], idx.astype("u4"), cones=False)
    # In the order they are used: far apart in memory costs more than the triangles do.
    used, seen = np.unique(idx, return_index=True)
    order = used[np.argsort(seen)]
    raw, idx = raw[order], np.argsort(order)[idx]
    ranges = [(pack.add_indices(idx), len(idx), pack.add_clusters(records))] * levels + [(0, 0)] * (8 - levels)
    return pack.part(center, unit, half, material, pack.add_vertices(raw.tobytes()), ranges)


def casting(pack, city, ids, material):
    """What throws the shadows: positions alone, seen by the sun only."""
    pos = city.pos[ids]
    # Few and large: the renderer takes out what a map does not hold.
    for part in halve(pos.mean(1), np.arange(len(ids))):
        bare(pack, pos[part], material)
    print("shadow casters", len(ids), "triangles", flush=True)


def bedding(pack, pos, material, ground, owner, box=16):
    """The sheet under the paving. Beyond 32 metres the joints are closed.
    Returns each part with those of the ground over it."""
    lo = pos.min((0, 1))[:2]
    number = lambda p: np.floor((p.mean(1)[:, :2] - lo) / box).astype("i8") @ [1, 100003]
    of, over = number(pos), number(ground)
    place, idx = np.unique(np.rint(pos.reshape(-1, 3) * 2000).astype("i4"), axis=0, return_inverse=True)
    idx = idx.reshape(-1, 3).astype("u4")
    low, high = np.full(len(place), 1 << 62), np.full(len(place), -(1 << 62))
    np.minimum.at(low, idx.ravel(), np.repeat(of, 3))
    np.maximum.at(high, idx.ravel(), np.repeat(of, 3))
    out, total = [], 0
    for b in np.unique(of):
        ids, mesh = np.unique(idx[of == b], return_inverse=True)
        p = (place[ids] / 2000).astype("f4")
        q = np.ascontiguousarray(p - p.mean(0), "f4")
        less = simplify(mesh.astype("u4").ravel(), q, np.zeros((len(q), 1), "f4"), np.zeros(1), (low != high)[ids].astype("u1"), 0.03)
        if len(less):
            out.append((bare(pack, p[less.reshape(-1, 3)], material, 4), np.unique(owner[over == b])))
            total += len(less) // 3
    print("bed", len(out), "parts", total, "triangles", flush=True)
    return out


def covers(tri, far, spots, owner):
    """A large triangle of a coarse level lies over original ones of other parts
    than its own. Per level: which of the survey's triangles are under one, and
    the part that brings it."""
    pos, out = tri["pos"], []
    face = np.cross(pos[:, 1] - pos[:, 0], pos[:, 2] - pos[:, 0])
    face /= np.maximum(np.linalg.norm(face, axis=1, keepdims=True), 1e-12)
    share = np.array([[1, 1, 1], [8, 1, 1], [1, 8, 1], [1, 1, 8]], "f4")
    share /= share.sum(1, keepdims=True)
    from_ = np.einsum("sk,akj->asj", share, pos).reshape(-1, 3).astype("f4")
    way = np.repeat(face, len(share), 0).astype("f4")
    for i, (now, source, _, _) in enumerate(far):
        reach = max(0.2, 2 ** (COMMON + i + 3) * PIXEL * SHARP)
        # The same one may come with several parts, and any of them may be at this level.
        t = np.sort(now, 1).astype("i8")
        _, first, same = np.unique(np.ascontiguousarray(t).view("V24").ravel(), return_index=True, return_inverse=True)
        bring = np.unique(same.ravel().astype("i8") << 20 | owner[source])
        begin = np.searchsorted(bring >> 20, np.arange(len(first) + 1))
        hit = street.solid(spots[now[first]]).run(from_ + way * reach, -way, np.full(len(way), 2 * reach, "f4"))
        k = np.flatnonzero(hit >= 0)
        hit = hit[k]
        count = begin[hit + 1] - begin[hit]
        who = np.repeat(k // len(share), count)
        part = bring[np.repeat(begin[hit] - (np.cumsum(count) - count), count) + np.arange(count.sum())] & 0xfffff
        other = part != owner[who]
        pairs = np.unique(tri["source"][who[other]].astype("i8") << 20 | part[other])
        out.append((COMMON + i, pairs >> 20, pairs & 0xfffff))
    print("under another part's, by level", [len(part) for _, _, part in out], flush=True)
    return out


def looks(i):
    """The parts one site shows."""
    g = shared_state
    ids = np.load(g["where"] / f"{i}.npy")[0]
    ids = ids[ids < len(g["mark"])]
    mark = g["mark"].copy()
    mark[ids] = True
    out = [np.unique(g["owner"][mark[g["source"]]])]
    away = np.linalg.norm(np.maximum(abs(g["middle"] - g["sites"][i, :3]) - g["half"], 0), axis=1)
    for level, begin, part in g["covers"]:
        # Where this level can be in use, from a narrow view to a wide one.
        use = (away > 2 ** (level + 1) * 0.6 - survey.STEP * 2) & ((away < 2 ** (level + 2) * 1.6 + survey.STEP * 2) | (level == 7))
        count = begin[ids + 1] - begin[ids]
        at = np.repeat(begin[ids] - (np.cumsum(count) - count), count) + np.arange(count.sum())
        shown = np.unique(part[at])
        out.append(shown[use[shown]])
    return np.unique(np.concatenate(out))


def sight(pack, where, source, owner, parts, under, covers, workers):
    """Which parts show from each cell, with its neighbours' for the way between."""
    sites = np.load(where / "sites.npy")
    cell = sites[:, 3:5].astype(int)
    lo = cell.min(0) - 1
    w, h = cell.max(0) - lo + 2
    bits = np.zeros((h, w, parts), bool)
    count = source.max() + 1
    box = np.array([np.frombuffer(p[:28], ">f4") for p in pack.parts], "f4")
    shared_state.update(where=where, sites=sites, source=source, owner=owner, mark=np.zeros(count, bool), middle=box[:, :3], half=box[:, 4:],
                        covers=[(level, np.searchsorted(id, np.arange(count + 1)), part) for level, id, part in covers])
    with mp.get_context("fork").Pool(workers) as pool:
        for (a, b), shown in zip(cell - lo, pool.imap(looks, range(len(sites)), chunksize=16)):
            bits[b, a, shown] = True
    for part, over in under:
        bits[:, :, part] = bits[:, :, over].any(-1)
    known = bits.any(-1)
    wide = np.zeros_like(bits)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            wide |= np.roll(bits, (dy, dx), (0, 1))
    wide[~known] = False
    drawn = wide.sum(-1)[known]
    print("cells", int(known.sum()), "parts seen from one", int(drawn.mean()), "most", int(drawn.max()), flush=True)
    # One layer: the walk is never above or below the ground it was surveyed from.
    pack.visibility((*((lo + 0.5) * survey.STEP), 0), (survey.STEP, survey.STEP, 1e6), wide[None])
